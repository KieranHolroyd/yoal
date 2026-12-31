import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, emailDiagnosisText, type EmailCheck, type EmailDiagnosis, type MailHealth, type Principal } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';
import type { SmtpProbeInput, SmtpProbeResult } from './smtp-probe.ts';

// Email → Troubleshoot (docs/EMAIL.md §9.1, D542): from a broken setup to words that say what to fix.

const IP = '8.8.4.4';
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const as = (role: 'viewer' | 'admin', orgId = 'org_1'): Principal => buildPrincipal({ kind: 'user', userId: `user_${role}`, orgId, role });

let dir: string;
let opened: ReturnType<typeof createDb>;
let core: Core;
let clock: number;
let token: string;
let nodeId: string;
/** What DNS answers; a name that isn't here doesn't exist, and `down` makes every lookup fail. */
let zone: { txt: Record<string, string>; mx: Record<string, string[]>; a: Record<string, string[]>; ptr: string[]; down: boolean };
let asked: SmtpProbeInput[];
let answer: (address: string) => [number, string];
let probed: Partial<SmtpProbeResult>;

const lookup = <T,>(value: T[] | undefined): T[] => {
	if (zone.down) throw Object.assign(new Error('servfail'), { code: 'ESERVFAIL' });
	if (!value) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
	return value;
};

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), 'yoal-email-diagnosis-'));
	opened = createDb({ path: ':memory:' });
	clock = Date.parse('2026-12-31T10:00:00Z');
	asked = [];
	answer = () => [250, 'Accepted'];
	probed = {};
	core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.25.2',
		email: {
			dns: {
				resolveTxt: async (name) => lookup(zone.txt[name] ? [[zone.txt[name]!]] : undefined),
				resolveMx: async (name) => lookup(zone.mx[name]?.map((exchange) => ({ exchange, priority: 10 }))),
				resolve4: async (name) => lookup(zone.a[name]),
				reverse: async () => lookup(zone.ptr),
			},
			probe: async (input) => {
				asked.push(input);
				return {
					error: null,
					greeting: `${input.helo} Yoal mail`,
					starttls: true,
					replies: input.recipients.map((address) => ({ address, code: answer(address)[0], reply: answer(address)[1] })),
					...probed,
				};
			},
		},
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.25.2',
			now: () => clock,
			features: { ...DEFAULT_FEATURES, EMAIL: true },
		},
	});
	const joined = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'mailbox').token, name: 'mailbox' });
	nodeId = joined.nodeId;
	token = joined.token;
	beat(null);
	await core.email.configure(owner, { nodeId, ip: IP });
	const { hostnames } = core.email.settings();
	await core.email.createDomain(owner, { name: 'acme.test', autoDns: false });
	opened.sqlite.run("UPDATE email_domains SET status = 'verified', verified_at = ?", [clock]);
	zone = { txt: {}, mx: { 'acme.test': [hostnames.mx], 'home.test': ['mx.home.test'] }, a: { [hostnames.mx]: [IP], [hostnames.helo]: [IP] }, ptr: [hostnames.helo], down: false };
	await core.email.updateDomain(owner, 'acme.test', { receiving: true });
	await core.email.inbound.createRoute(owner, { address: 'sales@acme.test' });
	for (const record of core.email.getDomain(owner, 'acme.test').records) if (record.type === 'TXT') zone.txt[record.name] = record.value;
	opened.sqlite.run("UPDATE email_orgs SET state = 'active'");
	clock += 5 * 60_000;
	beat(healthy());
});

afterEach(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

const healthy = (patch: Partial<MailHealth> = {}): MailHealth => ({
	ok: true,
	version: '0.25.2',
	generation: core.email.settings().generation,
	queued: 0,
	deferred: 0,
	oldestQueuedAt: null,
	pendingEvents: 0,
	pendingInbound: 0,
	listeners: [{ name: 'inbound', port: 25, ok: true }],
	tls: true,
	spamFilter: 'ok',
	...patch,
});

function beat(health: MailHealth | null | undefined): void {
	core.nodes.heartbeat(token, {
		nodeId,
		agentVersion: '0.25.2',
		actualStateVersion: 0,
		status: 'online',
		caddyOk: true,
		capabilities: ['mail'],
		releases: [],
		...(health === undefined ? {} : { mailStatus: { health } }),
	});
}

const all = (report: EmailDiagnosis) => report.groups.flatMap((group) => group.checks);
const find = (checks: EmailCheck[], id: string) => checks.find((check) => check.id === id);
const run = (principal: Principal = owner) => core.email.diagnosis.run(principal);
const follow = (address: string, principal: Principal = owner) => core.email.diagnosis.address(principal, address);
/** Ids of what is wrong, in order. */
const wrong = (checks: EmailCheck[]) => checks.filter((check) => check.state === 'fail' || check.state === 'warn').map((check) => check.id);

describe('everything at once', () => {
	test('a working setup has nothing to fix, and asked the mail server about the address', async () => {
		const report = await run();
		expect(wrong(all(report))).toEqual([]);
		expect(report.receiving.state).toBe('ok');
		expect(report.sending.state).toBe('ok');
		expect(asked).toEqual([{ host: IP, port: 25, helo: core.email.settings().hostnames.helo, recipients: ['sales@acme.test'] }]);
	});

	test('the incident it was made for: an update left the old mail server running', async () => {
		beat(healthy({ version: null }));
		answer = () => [550, '5.1.1 No such user here'];
		const report = await run();
		expect(wrong(all(report))).toEqual(['version', 'sales@acme.test']);
		expect(find(all(report), 'sales@acme.test')).toMatchObject({ state: 'fail', evidence: '550 5.1.1 No such user here', command: 'systemctl restart yoal-mail' });
		expect(report.receiving).toEqual({ state: 'fail', summary: '1 problem to fix, 1 thing to look at.' });
	});

	test("members see that there is a problem, not the server's internals or commands", async () => {
		beat(healthy({ version: '0.24.0' }));
		zone.ptr = ['host.provider.test'];
		const report = await run(as('admin'));
		for (const id of ['version', 'ptr'])
			expect(find(all(report), id)).toMatchObject({ evidence: null, command: null, record: null, link: null, fix: expect.stringContaining('platform admin') });
		expect(emailDiagnosisText(report)).not.toContain('systemctl');
		expect(emailDiagnosisText(report)).not.toContain('host.provider.test');
		clock += 61_000;
		beat(undefined);
		expect(find(all(await run(as('admin'))), 'node')).toMatchObject({ state: 'unknown', fix: expect.stringContaining('Check again') });
		// Their own DNS stays theirs to fix.
		zone.mx = {};
		expect(find(all(await run(as('admin'))), 'mx')).toMatchObject({ state: 'fail', record: { type: 'MX', name: 'acme.test' } });
	});

	test('a mail server that is silent, unreachable, behind or unknown', async () => {
		beat(null);
		expect(find(all(await run()), 'node')).toMatchObject({ state: 'fail', summary: expect.stringContaining('does not answer') });
		clock += 11_000;
		beat(healthy());
		probed = { error: 'timeout', replies: [], greeting: null };
		const unreachable = all(await run());
		expect(find(unreachable, 'port')).toMatchObject({ state: 'fail', fix: expect.stringContaining('Open port 25') });
		expect(find(unreachable, 'sales@acme.test')?.state).toBe('unknown');
		beat(healthy({ generation: 0 }));
		expect(find(all(await run()), 'settings')?.state).toBe('fail');
		// An older agent keeps beating but never reports the mail server.
		clock += 61_000;
		beat(undefined);
		expect(find(all(await run()), 'node')?.state).toBe('unknown');
	});

	test('a wrong greeting name is pointed out', async () => {
		probed = { greeting: 'localhost Yoal mail' };
		expect(find(all(await run()), 'greeting')?.state).toBe('warn');
	});

	test('DNS that does not answer is unknown, never a missing record', async () => {
		zone.down = true;
		const checks = all(await run());
		expect(wrong(checks)).toEqual([]);
		for (const id of ['mx', 'dkim', 'spf', 'ptr', 'mx-host']) expect(find(checks, id)?.state).toBe('unknown');
	});

	test('a receiving domain without addresses, and one that receives elsewhere too', async () => {
		opened.sqlite.run('DELETE FROM email_routes');
		zone.mx['acme.test']!.push('mx.google.test');
		const checks = all(await run());
		expect(find(checks, 'none:acme.test')?.state).toBe('fail');
		expect(find(checks, 'mx')).toMatchObject({ state: 'warn', fix: expect.stringContaining('mx.google.test') });
	});

	test('recent failures are grouped by cause, newest first, and only the own ones', async () => {
		const add = (id: string, org: string, status: string, bounce: string | null, at: number) => {
			opened.sqlite.run("INSERT INTO email_messages (id, org_id, source, from_address, created_at, updated_at) VALUES (?, ?, 'api', 'a@acme.test', ?, ?)", [id, org, at, at]);
			opened.sqlite.run('INSERT INTO email_recipients (message_id, idx, org_id, address, status, bounce_class, last_response, created_at, updated_at) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?)', [id, org, `${id}@home.test`, status, bounce, `reply ${id}`, at, at]);
		};
		add('em_1', 'org_1', 'bounced', 'mailbox-full', clock - 3000);
		add('em_2', 'org_1', 'bounced', 'mailbox-full', clock - 1000);
		add('em_3', 'org_1', 'complained', null, clock - 2000);
		add('em_4', 'org_1', 'delivered', null, clock);
		add('em_5', 'org_1', 'bounced', 'policy', clock - 8 * 86_400_000);
		add('em_6', 'org_2', 'bounced', 'policy', clock);
		expect((await run()).problems.map((problem) => [problem.status, problem.count, problem.example.messageId])).toEqual([
			['bounced', 2, 'em_2'],
			['complained', 1, 'em_3'],
		]);
	});
});

describe('one address', () => {
	test('follows it the whole way in', async () => {
		const { receiving } = await follow('Sales+x@acme.test');
		expect(receiving!.map((check) => [check.id, check.state])).toEqual([
			['receiving', 'pass'],
			['mx', 'pass'],
			['route', 'pass'],
			['destination', 'pass'],
			['probe', 'pass'],
			['last-arrival', 'info'],
		]);
	});

	test('stops at an address that is not set up, or is turned off', async () => {
		expect((await follow('info@acme.test')).receiving!.at(-1)).toMatchObject({ id: 'route', state: 'fail', summary: expect.stringContaining('not set up') });
		opened.sqlite.run('UPDATE email_routes SET enabled = 0');
		expect((await follow('sales@acme.test')).receiving!.at(-1)).toMatchObject({ id: 'route', state: 'fail', summary: expect.stringContaining('turned off') });
		expect(asked).toEqual([]);
	});

	test('names where senders deliver instead', async () => {
		zone.mx['acme.test'] = ['aspmx.google.test'];
		expect(find((await follow('sales@acme.test')).receiving!, 'mx')).toMatchObject({ state: 'fail', evidence: 'aspmx.google.test', record: { type: 'MX', value: core.email.settings().hostnames.mx } });
	});

	test('mail going out: sandbox, blocked, no such domain, the last reply', async () => {
		expect((await follow('ann@home.test')).receiving).toBeNull();
		expect(wrong((await follow('ann@home.test')).sending)).toEqual([]);
		expect(find((await follow('ann@gmial.test')).sending, 'recipient-domain')?.state).toBe('fail');

		opened.sqlite.run("UPDATE email_orgs SET state = 'sandbox'");
		expect(wrong((await follow('ann@home.test')).sending)).toEqual(['org-state']);
		expect(find((await follow('sales@acme.test')).sending, 'org-state')?.state).toBe('pass');

		opened.sqlite.run("INSERT INTO email_messages (id, org_id, source, from_address, created_at, updated_at) VALUES ('em_1', 'org_1', 'api', 'a@acme.test', ?, ?)", [clock, clock]);
		opened.sqlite.run("INSERT INTO email_recipients (message_id, idx, org_id, address, status, bounce_class, last_response, created_at, updated_at) VALUES ('em_1', 0, 'org_1', 'ann@home.test', 'bounced', 'mailbox-full', '552 full', ?, ?)", [clock, clock]);
		expect(find((await follow('Ann@home.test')).sending, 'last-message')).toMatchObject({ state: 'fail', evidence: '552 full', link: { href: '/email/activity/em_1' } });
	});

	test("another org's domain looks like any outside one", async () => {
		const report = await follow('sales@acme.test', as('admin', 'org_2'));
		expect(report.receiving).toBeNull();
		expect(JSON.stringify(report)).not.toContain('No such user');
		expect(asked).toEqual([]);
	});

	test('refuses what is not an address, before it reaches the wire', async () => {
		for (const bad of ['sales', '', 'a@b', 'a@acme.test\r\nDATA', 'a b@acme.test'])
			await expect(follow(bad)).rejects.toThrow('full email address');
	});
});

test('asking again soon is answered from memory, and one org cannot hammer the server', async () => {
	await run();
	await run();
	expect(asked).toHaveLength(1);
	for (let i = 0; i < 30; i++) {
		clock += 11;
		await follow(`sales+${i}@acme.test`);
	}
	expect(asked).toHaveLength(20);
	expect(find((await follow('sales+last@acme.test')).receiving!, 'probe')).toMatchObject({ state: 'unknown' });
	clock += 61_000;
	beat(healthy());
	expect(find((await follow('sales+last@acme.test')).receiving!, 'probe')).toMatchObject({ state: 'pass' });
});

test('needs email:read, and only the mail node may report', async () => {
	const nobody: Principal = { ...as('viewer'), permissions: [] } as never;
	await expect(run(nobody)).rejects.toThrow();
	await expect(follow('sales@acme.test', nobody)).rejects.toThrow();
	core.email.diagnosis.reportMailStatus('node_other', '9.9.9', { health: null });
	expect(find(all(await run()), 'node')?.state).toBe('pass');
});
