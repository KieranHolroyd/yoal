import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, emailAddresses, emailDomains, nodes } from '@yoal/db';
import { DEFAULT_FEATURES, EMAIL_INBOUND_LIMITS, type EmailEvent, type MailInbound, type Principal } from '@yoal/contracts';
import type { CloudflareClient, CloudflareRecord, CloudflareRecordInput } from './domains.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

// Receiving email (docs/EMAIL.md §6, D538): the control plane's side.

const DAY = 86_400_000;
const NODE = 'node_mail';
const RAW = Buffer.from(
	[
		'From: Ann <ann@sender.test>',
		'To: sales@acme.test',
		'Subject: Order',
		'MIME-Version: 1.0',
		'Content-Type: multipart/mixed; boundary=b',
		'',
		'--b',
		'Content-Type: text/html',
		'',
		'<p>Hi <script>alert(1)</script></p>',
		'--b',
		'Content-Type: text/plain; name="../../notes.txt"',
		'Content-Disposition: attachment; filename="../../notes.txt"',
		'',
		'top secret notes',
		'--b--',
		'',
	].join('\r\n'),
);

class FakeCloudflare implements CloudflareClient {
	records: Array<CloudflareRecord & { priority?: number }> = [];
	failMxDelete = false;
	private next = 1;
	findRecord = async (name: string) => this.records.find((record) => record.name === name) ?? null;
	listRecords = async (name: string, type: string) => this.records.filter((record) => record.name === name && record.type === type);
	async createRecord(input: CloudflareRecordInput) {
		const record = { ...input, id: `rec_${this.next++}` } as CloudflareRecord;
		this.records.push(record);
		return record;
	}
	async updateRecord(id: string, input: CloudflareRecordInput) {
		const record = { ...input, id } as CloudflareRecord;
		this.records = this.records.map((entry) => (entry.id === id ? record : entry));
		return record;
	}
	async deleteRecord(id: string) {
		if (this.failMxDelete && this.records.find((record) => record.id === id)?.content.includes('google')) throw new Error('read only');
		this.records = this.records.filter((record) => record.id !== id);
	}
}

let dir: string;
let opened: ReturnType<typeof createDb>;
let core: Core;
let clock: number;
let mx: Map<string, string[]>;
let mxError: string | null;
let cloudflare: FakeCloudflare;
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const as = (role: 'viewer' | 'deployer' | 'admin', orgId = 'org_1'): Principal => buildPrincipal({ kind: 'user', userId: `user_${role}`, orgId, role });

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), 'yoal-email-inbound-'));
	opened = createDb({ path: ':memory:' });
	clock = Date.parse('2026-12-01T10:00:00Z');
	mx = new Map();
	mxError = null;
	cloudflare = new FakeCloudflare();
	core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.1.0',
		email: {
			dns: {
				resolveTxt: async () => [],
				resolveMx: async (name) => {
					if (mxError) throw Object.assign(new Error(mxError), { code: mxError });
					return (mx.get(name) ?? []).map((exchange, index) => ({ exchange, priority: index }));
				},
			},
			cloudflare,
			cloudflareZoneName: 'zone.test',
		},
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.1.0',
			now: () => clock,
			features: { ...DEFAULT_FEATURES, EMAIL: true },
		},
	});
	opened.db.insert(nodes).values({ id: NODE, name: 'mail', tokenHash: 'x', capabilitiesJson: '["mail"]' } as typeof nodes.$inferInsert).run();
	await core.email.configure(owner, { nodeId: NODE, ip: '8.8.4.4' });
	for (const name of ['acme.test', 'shop.zone.test']) {
		await core.email.createDomain(owner, { name, autoDns: false });
		opened.sqlite.run("UPDATE email_domains SET status = 'verified', verified_at = ? WHERE name = ?", [clock, name]);
	}
});

afterEach(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

const confirm = (address: string, orgId = 'org_1') =>
	opened.sqlite.run('INSERT INTO email_addresses (id, org_id, address, verified_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(org_id, address) DO UPDATE SET verified_at = excluded.verified_at', [
		`ea_${address}`,
		orgId,
		address,
		clock,
		'user_1',
		clock,
	]);

let counter = 0;
const inbound = (patch: Partial<MailInbound> = {}): MailInbound => ({
	id: `ei_${String(++counter).padStart(12, '0')}`,
	orgId: 'org_1',
	domain: 'acme.test',
	routeId: 'er_none',
	recipient: 'sales@acme.test',
	envelopeFrom: 'ann@sender.test',
	from: 'ann@sender.test',
	fromName: 'Ann',
	subject: 'Order',
	snippet: 'Hi',
	attachments: 1,
	sizeBytes: RAW.byteLength,
	receivedAt: new Date(clock).toISOString(),
	spf: 'pass',
	dkim: 'pass',
	dmarc: 'pass',
	spam: false,
	spamScore: null,
	spamReasons: [],
	keep: true,
	forwardedTo: [],
	...patch,
});
const deliver = (patch: Partial<MailInbound> = {}) => {
	const message = inbound(patch);
	return core.email.inbound.receive(NODE, { message, raw: message.keep ? RAW.toString('base64') : null }).then((result) => ({ ...result, id: message.id }));
};
const objects = (): string[] => {
	try {
		return (readdirSync(join(dir, 'objects'), { recursive: true }) as string[]).filter((name) => name.endsWith('.eml'));
	} catch {
		return [];
	}
};
const domain = (name: string) => opened.db.select().from(emailDomains).all().find((row) => row.name === name)!;

describe('turning receiving on', () => {
	test('needs a verified domain', async () => {
		opened.sqlite.run("UPDATE email_domains SET status = 'pending', verified_at = NULL WHERE name = 'acme.test'");
		await expect(core.email.updateDomain(owner, 'acme.test', { receiving: true })).rejects.toThrow("isn't verified");
	});

	test('outside our zone it shows the MX record to publish', async () => {
		const view = await core.email.updateDomain(owner, 'acme.test', { receiving: true });
		expect(view.receiving).toBe(true);
		expect(view.records.find((record) => record.purpose === 'mx')).toMatchObject({ type: 'MX', name: 'acme.test', value: 'mx.sites.test', priority: 10, ok: false });
		mx.set('acme.test', ['mx.sites.test.']);
		expect((await core.email.checkDomain(owner, 'acme.test')).records.find((record) => record.purpose === 'mx')?.ok).toBe(true);
	});

	test('never takes a domain over from another mail provider without being told to', async () => {
		mx.set('acme.test', ['aspmx.l.google.com']);
		await expect(core.email.updateDomain(owner, 'acme.test', { receiving: true })).rejects.toMatchObject({ code: 'mx_exists', message: expect.stringContaining('in.acme.test') });
		expect(domain('acme.test').receiving).toBe(false);
		expect((await core.email.updateDomain(owner, 'acme.test', { receiving: true, replaceMx: true })).receiving).toBe(true);
	});

	test('does not guess when DNS does not answer', async () => {
		mxError = 'ESERVFAIL';
		await expect(core.email.updateDomain(owner, 'acme.test', { receiving: true })).rejects.toMatchObject({ code: 'dns_unavailable' });
		mxError = 'ENODATA';
		expect((await core.email.updateDomain(owner, 'acme.test', { receiving: true })).receiving).toBe(true);
	});

	test('in our zone it replaces the MX records once confirmed, and removes its own when turned off', async () => {
		const google = { type: 'MX' as const, name: 'shop.zone.test', content: 'aspmx.l.google.com', priority: 1, proxied: false as const, ttl: 1 as const, comment: '' };
		await cloudflare.createRecord(google);
		// Public DNS may still be cached; the zone itself says who has the mail.
		await expect(core.email.updateDomain(owner, 'shop.zone.test', { receiving: true })).rejects.toMatchObject({ code: 'mx_exists' });
		await core.email.updateDomain(owner, 'shop.zone.test', { receiving: true, replaceMx: true });
		expect(cloudflare.records.map((record) => record.content)).toEqual(['mx.sites.test']);
		await core.email.updateDomain(owner, 'shop.zone.test', { receiving: false });
		expect(cloudflare.records).toEqual([]);
		expect(domain('shop.zone.test').receiving).toBe(false);
	});

	test('a DNS change that fails leaves everything as it was', async () => {
		await cloudflare.createRecord({ type: 'MX', name: 'shop.zone.test', content: 'aspmx.l.google.com', priority: 1, proxied: false, ttl: 1, comment: '' });
		cloudflare.failMxDelete = true;
		await expect(core.email.updateDomain(owner, 'shop.zone.test', { receiving: true, replaceMx: true })).rejects.toMatchObject({ code: 'dns_update_failed' });
		expect(cloudflare.records.map((record) => record.content)).toEqual(['aspmx.l.google.com']);
		expect(domain('shop.zone.test').receiving).toBe(false);
	});
});

describe('addresses', () => {
	beforeEach(async () => {
		await core.email.updateDomain(owner, 'acme.test', { receiving: true });
	});

	test('are created, listed with the catch-all last, changed and deleted', async () => {
		const all = await core.email.inbound.createRoute(owner, { address: '*@acme.test' });
		const { route } = await core.email.inbound.createRoute(owner, { address: 'Sales@ACME.test', description: 'Orders' });
		expect(route).toMatchObject({ address: 'sales@acme.test', keep: true, forwardTo: [], enabled: true, catchAll: false, receiving: true });
		expect(core.email.inbound.listRoutes(owner).map((entry) => entry.address)).toEqual(['sales@acme.test', '*@acme.test']);
		await expect(core.email.inbound.createRoute(owner, { address: 'sales@acme.test' })).rejects.toThrow('already set up');
		await expect(core.email.inbound.createRoute(owner, { address: 'a b@acme.test' })).rejects.toThrow('Use letters');
		await expect(core.email.inbound.createRoute(owner, { address: 'x@other.test' })).rejects.toThrow('not found');
		await expect(core.email.inbound.createRoute(owner, { address: 'x@acme.test', keep: false })).rejects.toThrow('keep it in the inbox');
		await expect(core.email.inbound.createRoute(owner, { address: 'x@acme.test', forwardTo: ['x@acme.test'] })).rejects.toThrow('itself');
		expect((await core.email.inbound.updateRoute(owner, route.id, { enabled: false })).route).toMatchObject({ enabled: false, description: 'Orders' });
		core.email.inbound.deleteRoute(owner, all.route.id);
		expect(core.email.inbound.listRoutes(owner)).toHaveLength(1);
	});

	test('a target gets a confirmation link and is only pushed to the mail node once confirmed', async () => {
		const { route, warning } = await core.email.inbound.createRoute(owner, { address: 'sales@acme.test', keep: false, forwardTo: ['Me@Home.test'] });
		expect(warning).toBeNull();
		expect(route.forwardTo).toEqual([{ address: 'me@home.test', status: 'pending' }]);
		expect(opened.db.select().from(emailAddresses).all().map((row) => row.address)).toEqual(['me@home.test']);
		expect(core.email.stateForNode(NODE).routes).toEqual([{ id: route.id, orgId: 'org_1', domain: 'acme.test', localPart: 'sales', enabled: true, keep: false, forwardTo: [] }]);
		confirm('me@home.test');
		expect(core.email.stateForNode(NODE).routes[0]!.forwardTo).toEqual(['me@home.test']);
		expect(core.email.inbound.getRoute(owner, route.id).forwardTo[0]!.status).toBe('verified');
		// Confirmed for another org is not confirmed for this one.
		expect(() => core.email.removeSandboxAddress(owner, 'me@home.test')).toThrow('sales@acme.test forwards to me@home.test');
		await core.email.inbound.updateRoute(owner, route.id, { keep: true, forwardTo: [] });
		core.email.removeSandboxAddress(owner, 'me@home.test');
	});

	test('every change moves the mail state, and only receiving domains are in it', async () => {
		const before = core.email.settings().generation;
		await core.email.inbound.createRoute(owner, { address: 'sales@acme.test' });
		await core.email.inbound.createRoute(owner, { address: 'hi@shop.zone.test' });
		expect(core.email.settings().generation).toBeGreaterThan(before);
		expect(core.email.stateForNode(NODE).routes.map((route) => route.domain)).toEqual(['acme.test']);
	});

	test('the spam filter runs while a domain receives, unless a platform admin turned it off', async () => {
		const wanted = () => [core.email.desiredForNode(NODE)!.spamFilter, core.email.stateForNode(NODE).spamFilter];
		expect(wanted()).toEqual([true, true]);
		const before = core.email.settings().generation;
		await core.email.configure(owner, { spamFilter: false });
		expect(wanted()).toEqual([false, false]);
		expect(core.email.settings().generation).toBeGreaterThan(before);
		await expect(core.email.configure(as('admin'), { spamFilter: true })).rejects.toThrow(/platform admin/);
		await core.email.configure(owner, { spamFilter: true });
		expect(wanted()).toEqual([true, true]);
		await core.email.updateDomain(owner, 'acme.test', { receiving: false });
		expect(wanted()).toEqual([false, false]);
	});

	test('a domain that loses its DKIM record stops sending but keeps receiving', () => {
		opened.sqlite.run("UPDATE email_domains SET status = 'failed'");
		const state = core.email.stateForNode(NODE);
		expect(state.domains.filter((entry) => entry.orgId === 'org_1').map((entry) => [entry.name, entry.sending, entry.receiving])).toEqual([['acme.test', false, true]]);
	});

	test('forwarding is a way to read mail, so it takes the inbox permission too', async () => {
		const deployer = as('deployer');
		const { route } = await core.email.inbound.createRoute(deployer, { address: 'sales@acme.test' });
		await expect(core.email.inbound.updateRoute(deployer, route.id, { forwardTo: ['me@home.test'] })).rejects.toMatchObject({ status: 403 });
		await expect(core.email.inbound.createRoute(as('viewer'), { address: 'x@acme.test' })).rejects.toMatchObject({ status: 403 });
	});

	test("another org can't see or change them", async () => {
		const { route } = await core.email.inbound.createRoute(owner, { address: 'sales@acme.test' });
		const other = as('admin', 'org_2');
		expect(core.email.inbound.listRoutes(other)).toEqual([]);
		expect(() => core.email.inbound.getRoute(other, route.id)).toThrow('not found');
		await expect(core.email.inbound.createRoute(other, { address: 'evil@acme.test' })).rejects.toThrow('not found');
	});
});

describe('the inbox', () => {
	test('stores a message sealed, shows it, and is idempotent', async () => {
		const message = inbound();
		const input = { message, raw: RAW.toString('base64') };
		expect(await core.email.inbound.receive(NODE, input)).toEqual({ stored: true });
		expect(await core.email.inbound.receive(NODE, input)).toEqual({ stored: true });
		expect(objects()).toHaveLength(1);
		expect(readFileSync(join(dir, 'objects', objects()[0]!)).includes('top secret notes')).toBe(false);

		const list = core.email.inbound.list(owner);
		expect(list).toMatchObject({ unread: 1, usedBytes: RAW.byteLength, nextBefore: null });
		expect(list.messages[0]).toMatchObject({ id: message.id, subject: 'Order', read: false, stored: true });

		const detail = await core.email.inbound.get(owner, message.id);
		expect(detail.to).toEqual(['sales@acme.test']);
		expect(detail.html).toContain('<p>Hi');
		expect(detail.attachmentList).toEqual([{ index: 0, filename: '.._.._notes.txt', contentType: 'text/plain', sizeBytes: 16 }]);
		expect((await core.email.inbound.attachment(owner, message.id, 0)).content.toString()).toBe('top secret notes');
		expect((await core.email.inbound.raw(owner, message.id)).equals(RAW)).toBe(true);
		// Opening is a read; only an explicit update marks it.
		expect(core.email.inbound.list(owner).unread).toBe(1);
		core.email.inbound.update(owner, message.id, { read: true });
		expect(core.email.inbound.list(owner, { unread: true }).messages).toEqual([]);

		await core.email.inbound.delete(owner, message.id);
		expect(core.email.inbound.list(owner).messages).toEqual([]);
		expect(objects()).toEqual([]);
	});

	test('says how the spam filter judged a message, and counts what it checked', async () => {
		await deliver({ spam: true, spamScore: 8.13, spamReasons: ['On a blocklist'] });
		await deliver({ spamScore: -0.4 });
		await deliver();
		expect(core.email.inbound.list(owner).messages.map((row) => [row.spam, row.spamScore, row.spamReasons])).toEqual(
			expect.arrayContaining([[false, -0.4, []], [false, null, []], [true, 8.13, ['On a blocklist']]]),
		);
		expect(core.email.inbound.filterDay()).toEqual({ received: 3, checked: 2, marked: 1 });
		clock += 2 * DAY;
		expect(core.email.inbound.filterDay()).toEqual({ received: 0, checked: 0, marked: 0 });
	});

	test('forward-only mail is a log line without a body or preview', async () => {
		const { id } = await deliver({ keep: false, snippet: 'your code is 123', forwardedTo: ['me@home.test'] });
		expect(await core.email.inbound.get(owner, id)).toMatchObject({ stored: false, snippet: '', text: null, html: null, forwardedTo: ['me@home.test'] });
		await expect(core.email.inbound.raw(owner, id)).rejects.toMatchObject({ status: 404 });
		expect(objects()).toEqual([]);
	});

	test('pages, searches and filters', async () => {
		// Same millisecond on purpose: the cursor has to break ties.
		for (let i = 0; i < 5; i++) await deliver({ subject: i === 2 ? '100% done' : `Mail ${i}`, recipient: i < 2 ? 'a@acme.test' : 'b@acme.test' });
		const seen: string[] = [];
		let before: string | undefined;
		do {
			const page = core.email.inbound.list(owner, { limit: 2, ...(before ? { before } : {}) });
			seen.push(...page.messages.map((entry) => entry.subject));
			before = page.nextBefore ?? undefined;
		} while (before);
		expect(seen).toEqual(['Mail 4', 'Mail 3', '100% done', 'Mail 1', 'Mail 0']);
		expect(core.email.inbound.list(owner, { search: '0%' }).messages.map((entry) => entry.subject)).toEqual(['100% done']);
		expect(core.email.inbound.list(owner, { recipient: 'A@acme.test' }).messages).toHaveLength(2);
		expect(() => core.email.inbound.list(owner, { before: 'nonsense' })).toThrow('nextBefore');
	});

	test('gives an automation what is new since its last look, once and in order', async () => {
		await core.email.inbound.createRoute(owner, { address: 'sales@acme.test' });
		const start = core.email.inbound.list(owner).nextAfter;
		expect(core.email.inbound.list(owner, { after: start })).toMatchObject({ messages: [], nextAfter: start, nextBefore: null });

		clock += 1000;
		const { id: first } = await deliver({ receivedAt: new Date(clock).toISOString() });
		clock += 1000;
		// Handed over late by the node: older by arrival, but new to the inbox.
		const { id: late } = await deliver({ receivedAt: new Date(clock - DAY).toISOString() });
		// A message stored in this very millisecond waits for the next look, in case another follows it.
		expect(core.email.inbound.list(owner, { after: start }).messages.map((entry) => entry.id)).toEqual([first]);
		clock += 1;
		core.email.inbound.update(owner, first, { read: true });
		const one = core.email.inbound.list(owner, { after: start, limit: 1 });
		const two = core.email.inbound.list(owner, { after: one.nextAfter, limit: 1 });
		expect([one, two].map((page) => page.messages.map((entry) => entry.id))).toEqual([[first], [late]]);
		expect(core.email.inbound.list(owner, { after: two.nextAfter }).messages).toEqual([]);
		// A first call without a cursor starts from here.
		expect(core.email.inbound.list(owner).nextAfter).toBe(two.nextAfter);
		expect(() => core.email.inbound.list(owner, { after: 'nonsense' })).toThrow('nextAfter');
		expect(() => core.email.inbound.list(owner, { after: start, before: start })).toThrow('not both');
	});

	test('needs its own permission, in its own org', async () => {
		const { id } = await deliver();
		for (const role of ['viewer', 'deployer'] as const) {
			expect(() => core.email.inbound.list(as(role))).toThrow();
			await expect(core.email.inbound.get(as(role), id)).rejects.toMatchObject({ status: 403 });
		}
		await expect(core.email.inbound.get(as('admin', 'org_2'), id)).rejects.toMatchObject({ status: 404 });
		expect(core.email.inbound.list(as('admin')).messages).toHaveLength(1);
	});

	test('only the mail node may deliver, and mail for a removed domain is let go', async () => {
		await expect(core.email.inbound.receive('node_other', { message: inbound(), raw: RAW.toString('base64') })).rejects.toMatchObject({ status: 403 });
		expect(await deliver({ domain: 'gone.test' })).toMatchObject({ stored: false });
		expect(await deliver({ orgId: 'org_2' })).toMatchObject({ stored: false });
		expect(objects()).toEqual([]);
	});

	test('messages expire after 30 days, objects included', async () => {
		await deliver();
		clock += (EMAIL_INBOUND_LIMITS.retentionDays - 1) * DAY;
		await deliver();
		await core.email.sweep();
		expect(core.email.inbound.list(owner).messages).toHaveLength(2);
		clock += DAY + 1;
		await core.email.sweep();
		expect(core.email.inbound.list(owner).messages).toHaveLength(1);
		expect(objects()).toHaveLength(1);
	});

	test('a full inbox reaches the mail node, and so does making room', async () => {
		const full = () => core.email.stateForNode(NODE).orgs.find((org) => org.orgId === 'org_1')!.inboxFull;
		const generation = () => core.email.settings().generation;
		const start = generation();
		await deliver();
		expect(generation()).toBe(start);
		const { id } = await deliver({ sizeBytes: EMAIL_INBOUND_LIMITS.inboxBytes });
		expect(full()).toBe(true);
		expect(generation()).toBe(start + 1);
		await core.email.inbound.delete(owner, id);
		expect(full()).toBe(false);
		expect(generation()).toBe(start + 2);
	});

	test('deleting the domain deletes its addresses, its messages and its MX record', async () => {
		await core.email.updateDomain(owner, 'shop.zone.test', { receiving: true });
		await core.email.inbound.createRoute(owner, { address: '*@shop.zone.test' });
		await deliver({ domain: 'shop.zone.test' });
		await deliver();
		await core.email.deleteDomain(owner, 'shop.zone.test');
		expect(core.email.inbound.listRoutes(owner)).toEqual([]);
		expect(core.email.inbound.list(owner).messages).toHaveLength(1);
		expect(objects()).toHaveLength(1);
		expect(cloudflare.records).toEqual([]);
	});
});

describe('forwards in the message log', () => {
	const event = (seq: number, kind: EmailEvent['kind'], patch: Partial<EmailEvent> = {}): EmailEvent => ({
		seq,
		kind,
		messageId: 'em_00000000000000000001',
		orgId: 'org_1',
		projectId: null,
		recipient: 'me@home.test',
		recipientIndex: 0,
		at: new Date(clock).toISOString(),
		attempt: 0,
		severity: null,
		bounceClass: null,
		remoteHost: null,
		response: null,
		tls: null,
		source: 'inbound',
		feedbackType: null,
		tags: { yoal: 'forward' },
		from: 'sales@acme.test',
		subject: 'Forwarded from sales@acme.test',
		...patch,
	});

	test('show up, but never count towards the daily limit or the bounce rate', async () => {
		await core.email.inbound.createRoute(owner, { address: 'sales@acme.test', forwardTo: ['me@home.test'] });
		confirm('me@home.test');
		const before = core.email.orgView(owner);
		await core.email.ingestEvents(NODE, [event(1, 'accepted'), event(2, 'bounced', { severity: 'hard', bounceClass: 'invalid-recipient' })]);
		expect(core.email.getMessage(owner, 'em_00000000000000000001')).toMatchObject({ source: 'forward', status: 'bounced', from: 'sales@acme.test' });
		expect(core.email.orgView(owner)).toMatchObject({ sentToday: before.sentToday, windowMessages: before.windowMessages, bounceRate: before.bounceRate });
		// A target that does not exist still stops getting mail, and the address says so.
		expect(core.email.inbound.listRoutes(owner)[0]!.forwardTo).toEqual([{ address: 'me@home.test', status: 'suppressed' }]);
	});
});
