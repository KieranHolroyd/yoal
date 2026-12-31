import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dkimSign, dkimVerify } from 'mailauth';
import nodemailer from 'nodemailer';
import { SMTPServer } from 'smtp-server';
import { judgeRecipientReply, mailHostnames, type MailInbound, type MailState } from '@yoal/contracts';
import { MailServer } from './server.ts';

// Receiving (EMAIL.md §6, D538): addresses, sender checks, storage and forwarding on port 25.

const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PUBLIC_B64 = key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const HOSTS = mailHostnames('yoal.test');

type Route = MailState['routes'][number];
const route = (localPart: string, patch: Partial<Route> = {}): Route => ({
	id: `er_${localPart}`,
	orgId: 'org_a',
	domain: 'example.com',
	localPart,
	enabled: true,
	keep: true,
	forwardTo: [],
	...patch,
});

function state(routes: Route[], org: Partial<MailState['orgs'][number]> = {}, domain: Partial<MailState['domains'][number]> = {}): MailState {
	return {
		generation: 1,
		hostnames: HOSTS,
		paused: false,
		spamFilter: false,
		domains: [
			{ id: 'ed_1', orgId: 'org_a', name: 'example.com', sending: true, receiving: true, dkim: [{ selector: 'skf1', algorithm: 'rsa-sha256', privateKey: PRIVATE_PEM }], ...domain },
		],
		routes,
		credentials: [],
		orgs: [{ orgId: 'org_a', state: 'sandbox', perSecond: 1, perDay: 1, sentToday: 1, verifiedAddresses: [], suppressed: [], inboxFull: false, ...org }],
		platformSuppressed: [],
	};
}

const notFound = () => Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
/** Public DNS as the checks see it: `strict` rejects, `cautious` quarantines, `open` has no policy. */
const TXT: Record<string, string> = {
	'strict.test': 'v=spf1 ip4:127.0.0.1 -all',
	'_dmarc.strict.test': 'v=DMARC1; p=reject',
	'cautious.test': 'v=spf1 -all',
	'_dmarc.cautious.test': 'v=DMARC1; p=quarantine',
	'refusing.test': 'v=spf1 -all',
	'_dmarc.refusing.test': 'v=DMARC1; p=reject',
	's1._domainkey.strict.test': `v=DKIM1; k=rsa; p=${PUBLIC_B64}`,
	'skf1._domainkey.example.com': `v=DKIM1; k=rsa; p=${PUBLIC_B64}`,
};
let brokenDns = false;
const authResolver = async (name: string, type: string): Promise<string[][]> => {
	if (brokenDns) throw Object.assign(new Error('servfail'), { code: 'ESERVFAIL' });
	const value = type === 'TXT' ? TXT[name] : undefined;
	if (!value) throw notFound();
	return [[value]];
};

const delivered: Array<{ from: string; to: string[]; raw: Buffer }> = [];
let mx: SMTPServer;
let mxPort = 0;
beforeAll(async () => {
	mx = new SMTPServer({
		authOptional: true,
		disabledCommands: ['AUTH'],
		logger: false,
		onData(stream, session, callback) {
			const chunks: Buffer[] = [];
			stream.on('data', (chunk: Buffer) => chunks.push(chunk));
			stream.on('end', () => {
				delivered.push({
					from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
					to: session.envelope.rcptTo.map((entry) => entry.address),
					raw: Buffer.concat(chunks),
				});
				callback();
			});
		},
	});
	await new Promise<void>((resolve) => mx.listen(0, '127.0.0.1', resolve));
	mxPort = (mx.server.address() as { port: number }).port;
});
afterAll(() => new Promise<void>((resolve) => mx.close(() => resolve())));

let dir: string;
let server: MailServer;

async function start(maxPendingInboundBytes?: number): Promise<void> {
	server = new MailServer({
		dataDir: dir,
		controlSocket: null,
		listen: { host: '127.0.0.1', inbound: 0, submission: null, submissions: null },
		deliveryPort: mxPort,
		resolver: {
			resolveMx: async (domain) => [{ exchange: `mx.${domain}`, priority: 10 }],
			resolve4: async () => ['127.0.0.1'],
			resolve6: async () => [],
		},
		authResolver,
		log: () => {},
		tickMs: 0,
		...(maxPendingInboundBytes !== undefined ? { maxPendingInboundBytes } : {}),
	});
	await server.start();
}

beforeEach(async () => {
	delivered.length = 0;
	brokenDns = false;
	dir = mkdtempSync(join(tmpdir(), 'yoal-inbound-'));
	await start();
});
afterEach(async () => {
	await server.stop();
	rmSync(dir, { recursive: true, force: true });
});

const message = (from: string, extra = '') =>
	`From: ${from}\r\nTo: sales@example.com\r\nSubject: =?UTF-8?Q?Caf=C3=A9_order?=\r\nMessage-ID: <1@x.test>\r\nDate: Mon, 01 Dec 2026 10:00:00 +0000\r\n${extra}\r\nHello,\r\nplease send ten.\r\n`;

function send(from: string, to: string | string[], raw: string | Buffer) {
	const transport = nodemailer.createTransport({ host: '127.0.0.1', port: server.port('inbound')!, secure: false, ignoreTLS: true });
	return transport.sendMail({ envelope: { from, to: Array.isArray(to) ? to : [to] }, raw });
}

const inbox = (): MailInbound[] => server.spool.receivedMessages();

async function drain(): Promise<void> {
	for (let i = 0; i < 20; i++) {
		await server.queue.tick();
		while (server.queue.busy) await Bun.sleep(5);
		if (server.spool.due(Date.now()).length === 0) return;
	}
}

describe('addresses', () => {
	test('exact beats +tag beats catch-all, and local parts ignore case', async () => {
		server.loadState(state([route('sales'), route('*', { id: 'er_all' })]));
		await send('a@open.test', 'Sales@Example.com', message('Ann <a@open.test>'));
		await send('a@open.test', 'sales+q4@example.com', message('a@open.test'));
		await send('a@open.test', 'whoever@example.com', message('a@open.test'));
		expect(inbox().map((entry) => [entry.recipient, entry.routeId])).toEqual([
			['Sales@example.com', 'er_sales'],
			['sales+q4@example.com', 'er_sales'],
			['whoever@example.com', 'er_all'],
		]);
		expect(inbox()[0]).toMatchObject({ from: 'a@open.test', fromName: 'Ann', subject: 'Café order', snippet: 'Hello, please send ten.', keep: true, spam: false });
	});

	test('no address, a disabled address and other domains are refused for good', async () => {
		server.loadState(state([route('sales'), route('old', { enabled: false }), route('*', { enabled: false })]));
		await expect(send('a@open.test', 'old@example.com', message('a@open.test'))).rejects.toThrow(/550/);
		await expect(send('a@open.test', 'nobody@example.com', message('a@open.test'))).rejects.toThrow(/550/);
		await expect(send('a@open.test', 'a@elsewhere.test', message('a@open.test'))).rejects.toThrow(/550/);
		server.loadState(state([route('sales')], {}, { receiving: false }));
		await expect(send('a@open.test', 'sales@example.com', message('a@open.test'))).rejects.toThrow(/550/);
		expect(inbox()).toEqual([]);
	});

	test("a route on another org's domain never counts", async () => {
		server.loadState(state([route('sales', { orgId: 'org_b' })]));
		await expect(send('a@open.test', 'sales@example.com', message('a@open.test'))).rejects.toThrow(/451/);
	});

	test('what is only wrong for now is deferred, not bounced', async () => {
		const attempt = () => send('a@open.test', 'sales@example.com', message('a@open.test'));
		server.loadState(state([]));
		await expect(attempt()).rejects.toThrow(/451/);
		server.loadState(state([route('sales')], { inboxFull: true }));
		await expect(attempt()).rejects.toThrow(/452/);
		server.loadState(state([route('sales', { keep: false })]));
		await expect(attempt()).rejects.toThrow(/450/);
		server.loadState(state([route('sales', { keep: false, forwardTo: ['me@home.test'] })], { suppressed: ['me@home.test'] }));
		await expect(attempt()).rejects.toThrow(/450/);
		server.loadState(state([route('sales', { keep: false, forwardTo: ['me@home.test'] })], { state: 'paused' }));
		await expect(attempt()).rejects.toThrow(/450/);
	});

	test('mail the control plane has not taken is bounded', async () => {
		await server.stop();
		await start(100);
		server.loadState(state([route('sales')]));
		await send('a@open.test', 'sales@example.com', message('a@open.test'));
		await expect(send('a@open.test', 'sales@example.com', message('a@open.test'))).rejects.toThrow(/452/);
	});
});

describe('what others see of the server', () => {
	test('greets with the name reverse DNS gives, also when the state came after the start', async () => {
		const greeting = () =>
			new Promise<string>((resolve, reject) => {
				const socket = connect(server.port('inbound')!, '127.0.0.1');
				socket.once('data', (chunk) => {
					socket.destroy();
					resolve(chunk.toString());
				});
				socket.once('error', reject);
			});
		expect(await greeting()).toStartWith('220 localhost ');
		server.loadState(state([route('sales')]));
		expect(await greeting()).toStartWith(`220 ${HOSTS.helo} `);
	});

	test('health names the running build', async () => {
		expect(server.health().version).toBeNull();
		const named = new MailServer({ version: '1.2.3', dataDir: join(dir, 'named'), controlSocket: null, listen: { host: '127.0.0.1', inbound: null, submission: null, submissions: null }, log: () => {}, tickMs: 0 });
		await named.start();
		expect(named.health().version).toBe('1.2.3');
		await named.stop();
	});

	test('Email → Troubleshoot understands every refusal', async () => {
		const judged = async () => {
			const error = (await send('a@open.test', 'sales@example.com', message('a@open.test')).then(
				() => null,
				(caught: unknown) => caught,
			)) as { responseCode: number; response: string };
			const judgement = judgeRecipientReply('sales@example.com', error.responseCode, error.response.replace(/^\d{3} /, ''));
			return [judgement.state, judgement.summary];
		};
		server.loadState(state([route('info')]));
		expect(await judged()).toEqual(['fail', expect.stringContaining('no such address')]);
		server.loadState(state([route('sales', { enabled: false })]));
		expect(await judged()).toEqual(['fail', expect.stringContaining('turned off')]);
		server.loadState(state([]));
		expect(await judged()).toEqual(['warn', expect.stringContaining('no addresses for this domain')]);
		server.loadState(state([route('sales')], { inboxFull: true }));
		expect(await judged()).toEqual(['fail', expect.stringContaining('inbox is full')]);
		server.loadState(state([route('sales', { keep: false })]));
		expect(await judged()).toEqual(['fail', expect.stringContaining('only forwards')]);
	});
});

describe('storage', () => {
	test('a kept message waits over a restart until it is acknowledged', async () => {
		server.loadState(state([route('sales')]));
		await send('a@open.test', 'sales@example.com', message('a@open.test'));
		await server.stop();
		await start();
		const list = (await (await server.handle(new Request('http://mail/inbound'))).json()) as { messages: MailInbound[] };
		expect(list.messages).toHaveLength(1);
		const id = list.messages[0]!.id;
		expect(server.health().pendingInbound).toBe(1);
		const raw = Buffer.from(await (await server.handle(new Request(`http://mail/inbound/${id}/raw`))).arrayBuffer()).toString('latin1');
		expect(raw).toStartWith('Return-Path: <a@open.test>\r\nDelivered-To: sales@example.com\r\n');
		expect(raw).toContain('please send ten.');
		expect(raw).toMatch(/^Authentication-Results: mx\.yoal\.test;/m);
		await server.handle(new Request('http://mail/inbound/ack', { method: 'POST', body: JSON.stringify({ ids: [id] }) }));
		expect(inbox()).toEqual([]);
		expect(existsSync(server.spool.bodyPath(id))).toBe(false);
	});

	test("headers claiming to be ours are dropped from what the sender wrote", async () => {
		server.loadState(state([route('sales')]));
		await send('a@open.test', 'sales@example.com', message('a@open.test', 'X-Yoal-Id: em_fake\r\nAuthentication-Results: mx.yoal.test; dmarc=pass\r\nAuthentication-Results: other.test; spf=pass\r\n'));
		const raw = server.spool.receivedBody(inbox()[0]!.id)!.toString('latin1');
		expect(raw).not.toContain('em_fake');
		expect(raw).not.toContain('mx.yoal.test; dmarc=pass');
		expect(raw).toContain('other.test; spf=pass');
	});
});

describe('sender checks', () => {
	test("a DMARC reject policy refuses mail that fails it", async () => {
		server.loadState(state([route('sales')]));
		await expect(send('a@refusing.test', 'sales@example.com', message('a@refusing.test'))).rejects.toThrow(/550/);
		expect(inbox()).toEqual([]);
	});

	test('a quarantine failure is kept as spam and never forwarded, even on a forward-only address', async () => {
		server.loadState(state([route('sales', { keep: false, forwardTo: ['me@home.test'] })]));
		await send('a@cautious.test', 'sales@example.com', message('a@cautious.test'));
		await drain();
		expect(delivered).toEqual([]);
		expect(inbox()[0]).toMatchObject({ spam: true, keep: true, dmarc: 'fail', forwardedTo: [] });
		expect(server.spool.receivedBody(inbox()[0]!.id)).not.toBeNull();
	});

	test('mail still arrives when public DNS does not answer', async () => {
		brokenDns = true;
		server.loadState(state([route('sales')]));
		await send('a@refusing.test', 'sales@example.com', message('a@refusing.test'));
		expect(inbox()[0]).toMatchObject({ spf: 'temperror', spam: false });
	});

	test('a message that already passed through this address is a loop', async () => {
		server.loadState(state([route('sales')]));
		await expect(send('a@open.test', 'sales@example.com', message('a@open.test', 'Delivered-To: sales@example.com\r\n'))).rejects.toThrow(/554/);
		await expect(send('a@open.test', 'sales@example.com', message('a@open.test', 'Received: from x by y\r\n'.repeat(31)))).rejects.toThrow(/554/);
	});
});

describe('forwarding', () => {
	const verify = (raw: Buffer) => dkimVerify(raw, { resolver: authResolver }).then((outcome) => outcome.results.map((entry) => [entry.signingDomain, entry.status.result]));

	test("keeps the sender's From and signature, and bounces come back to us", async () => {
		server.loadState(state([route('sales', { keep: false, forwardTo: ['me@home.test', 'you@work.test'] })]));
		const raw = Buffer.from(message('Ann <a@strict.test>'));
		const { signatures } = await dkimSign(raw, { signatureData: [{ signingDomain: 'strict.test', selector: 's1', privateKey: PRIVATE_PEM }] });
		await send('a@strict.test', 'sales@example.com', Buffer.concat([Buffer.from(signatures), raw]));
		await drain();
		expect(delivered.flatMap((entry) => entry.to).sort()).toEqual(['me@home.test', 'you@work.test']);
		const copy = delivered[0]!;
		expect(copy.from).toMatch(/^b-em_[a-z0-9]+-\d@bounces\.yoal\.test$/);
		const text = copy.raw.toString('latin1');
		expect(text).toContain('From: Ann <a@strict.test>');
		expect(text).toMatch(/^ARC-Seal: /m);
		expect(await verify(copy.raw)).toEqual([['strict.test', 'pass']]);
		// Forward-only mail is logged, not stored.
		expect(inbox()[0]).toMatchObject({ keep: false, dkim: 'pass', dmarc: 'pass', forwardedTo: ['me@home.test', 'you@work.test'] });
		expect(server.spool.receivedBody(inbox()[0]!.id)).toBeNull();
		// The message log names our address, never the sender's subject.
		const accepted = server.spool.events(0).filter((event) => event.kind === 'accepted');
		expect(accepted[0]).toMatchObject({ source: 'inbound', from: 'sales@example.com', subject: 'Forwarded from sales@example.com', orgId: 'org_a' });
	});

	test('goes out from our address when only SPF vouched for a strict domain', async () => {
		server.loadState(state([route('sales', { forwardTo: ['me@home.test'] })]));
		await send('a@strict.test', 'sales@example.com', message('Ann <a@strict.test>'));
		await drain();
		const text = delivered[0]!.raw.toString('latin1');
		expect(text).toContain('From: "a at strict.test via example.com" <sales@example.com>');
		expect(text).toContain('Reply-To: <a@strict.test>');
		expect(text).not.toMatch(/^From: Ann/m);
		expect(await verify(delivered[0]!.raw)).toEqual([['example.com', 'pass']]);
		// The kept copy is untouched.
		expect(server.spool.receivedBody(inbox()[0]!.id)!.toString('latin1')).toContain('From: Ann <a@strict.test>');
	});

	test('two addresses with the same target send it one copy, and suppressed targets none', async () => {
		server.loadState(state([route('sales', { forwardTo: ['me@home.test'] }), route('info', { forwardTo: ['me@home.test', 'gone@home.test'] })], { suppressed: ['gone@home.test'] }));
		await send('a@open.test', ['sales@example.com', 'info@example.com'], message('a@open.test'));
		await drain();
		expect(delivered.map((entry) => entry.to)).toEqual([['me@home.test']]);
		expect(inbox().map((entry) => entry.recipient)).toEqual(['sales@example.com', 'info@example.com']);
	});

	test('bounces (null sender) are taken like any other mail', async () => {
		server.loadState(state([route('sales')]));
		await send('', 'sales@example.com', message('MAILER-DAEMON@open.test'));
		expect(inbox()[0]).toMatchObject({ envelopeFrom: '', from: 'MAILER-DAEMON@open.test' });
	});
});
