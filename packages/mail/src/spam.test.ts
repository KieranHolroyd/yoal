import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { mailHostnames, type MailState } from '@yoal/contracts';
import { MailServer } from './server.ts';
import { parseVerdict, RspamdFilter } from './spam.ts';

// The spam filter (EMAIL.md §6.2, D539), with a stand-in for rspamd's scan worker on a unix socket.
// The answers have the shape rspamd 4.3.5 gives.

const HOSTS = mailHostnames('yoal.test');
const state = (spamFilter: boolean): MailState => ({
	generation: 1,
	hostnames: HOSTS,
	paused: false,
	spamFilter,
	domains: [{ id: 'ed_1', orgId: 'org_a', name: 'example.com', sending: true, receiving: true, dkim: [] }],
	routes: ['sales', 'info'].map((localPart) => ({ id: `er_${localPart}`, orgId: 'org_a', domain: 'example.com', localPart, enabled: true, keep: false, forwardTo: ['me@home.test'] })),
	credentials: [],
	orgs: [{ orgId: 'org_a', state: 'active', perSecond: 1, perDay: 1, sentToday: 0, verifiedAddresses: [], suppressed: [], inboxFull: false }],
	platformSuppressed: [],
});

const symbol = (name: string, score: number, description?: string) => ({ [name]: { name, score, metric_score: score, ...(description ? { description } : {}) } });
const answer = (action: string, score: number, symbols: object = {}) => ({ is_skipped: false, score, required_score: 15, action, symbols, messages: {} });

let dir: string;
let mail: MailServer;
let rspamd: ReturnType<typeof Bun.serve>;
let reply: () => Response;
const asked: Array<{ headers: Headers; body: string }> = [];

beforeEach(async () => {
	asked.length = 0;
	reply = () => Response.json(answer('no action', 0.4));
	dir = mkdtempSync(join(tmpdir(), 'yoal-spam-'));
	const unix = join(dir, 'scan.sock');
	rspamd = Bun.serve({
		unix,
		async fetch(request) {
			if (new URL(request.url).pathname === '/ping') return new Response('pong\r\n');
			asked.push({ headers: request.headers, body: await request.text() });
			return reply();
		},
	});
	mail = new MailServer({
		dataDir: join(dir, 'spool'),
		controlSocket: null,
		listen: { host: '127.0.0.1', inbound: 0, submission: null, submissions: null },
		authResolver: async (name, type) => {
			const txt: Record<string, string> = { 'cautious.test': 'v=spf1 -all', '_dmarc.cautious.test': 'v=DMARC1; p=quarantine' };
			if (type === 'TXT' && txt[name]) return [[txt[name]]];
			throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
		},
		// Forwards stay queued: nothing here is about delivering them.
		resolver: { resolveMx: () => Promise.reject(Object.assign(new Error('x'), { code: 'ESERVFAIL' })), resolve4: async () => [], resolve6: async () => [] },
		spamFilterUrl: `unix:${unix}`,
		log: () => {},
		tickMs: 0,
	});
	await mail.start();
	mail.loadState(state(true));
});
afterEach(async () => {
	await mail.stop();
	await rspamd.stop(true);
	rmSync(dir, { recursive: true, force: true });
});

const send = (from = 'ann@sender.test', to: string[] = ['sales@example.com']) =>
	nodemailer
		.createTransport({ host: '127.0.0.1', port: mail.port('inbound')!, ignoreTLS: true, name: 'client.test' })
		.sendMail({ envelope: { from, to }, raw: `From: ${from || 'MAILER-DAEMON@sender.test'}\r\nSubject: Hi\r\n\r\nHello\r\n` });
const inbox = () => mail.spool.receivedMessages();

describe('the spam filter', () => {
	test('sees the message once, with who sent it to whom', async () => {
		await send('ann@sender.test', ['sales@example.com', 'info@example.com']);
		expect(asked).toHaveLength(1);
		const { headers, body } = asked[0]!;
		expect([headers.get('ip'), headers.get('helo'), headers.get('from'), headers.get('rcpt'), headers.get('mta-name')]).toEqual([
			'127.0.0.1',
			'client.test',
			'<ann@sender.test>',
			'<sales@example.com>, <info@example.com>',
			HOSTS.mx,
		]);
		expect(body).toStartWith('From: ann@sender.test\r\n');
		expect(inbox()[0]).toMatchObject({ spam: false, spamScore: 0.4, spamReasons: [], keep: false, forwardedTo: ['me@home.test'] });
	});

	test('a bounce is asked about with an empty sender, not without one', async () => {
		await send('');
		expect(asked[0]!.headers.get('from')).toBe('<>');
	});

	test('what it marks is kept with the reasons and never forwarded', async () => {
		reply = () =>
			Response.json(answer('add header', 8.129, { ...symbol('SMALL', 1, 'Minor thing'), ...symbol('GOOD', -2, 'Known sender'), ...symbol('BIG', 7, 'On a\r\nblocklist'), ...symbol('BARE', 3) }));
		await send();
		expect(inbox()[0]).toMatchObject({ spam: true, spamScore: 8.13, spamReasons: ['On a blocklist', 'BARE', 'Minor thing'], keep: true, forwardedTo: [] });
	});

	test('what it rejects is refused while the sender is connected', async () => {
		reply = () => Response.json(answer('reject', 15));
		await expect(send()).rejects.toThrow(/550 5\.7\.1 Refused as spam/);
		expect(inbox()).toEqual([]);
	});

	test("a quarantine failure stays marked when the filter likes the message", async () => {
		await send('a@cautious.test');
		expect(inbox()[0]).toMatchObject({ spam: true, spamScore: 0.4, spamReasons: ['Failed the checks cautious.test asks for (DMARC)'] });
	});

	test('trouble with it never costs a message', async () => {
		const answers = [() => new Response('{"error":"x"}', { status: 500 }), () => new Response('not json'), () => Response.json({ action: 'reject' })];
		for (const next of answers) {
			reply = next;
			await send();
		}
		await rspamd.stop(true);
		await send();
		expect(inbox().map((entry) => [entry.spam, entry.spamScore])).toEqual([[false, null], [false, null], [false, null], [false, null]]);
	});

	test('is not asked while it is switched off', async () => {
		mail.loadState(state(false));
		await send();
		expect(asked).toEqual([]);
		expect(mail.health().spamFilter).toBe('off');
	});

	test('health follows whether it answers', async () => {
		const settle = async (wanted: string) => {
			for (let i = 0; i < 100 && mail.health().spamFilter !== wanted; i++) await Bun.sleep(5);
			return mail.health().spamFilter;
		};
		expect(mail.health().spamFilter).toBe('down');
		expect(await settle('ok')).toBe('ok');
		await rspamd.stop(true);
		await send();
		expect(await settle('down')).toBe('down');
	});
});

test('asking for a later retry is not a verdict', () => {
	expect(['greylist', 'soft reject', 'no action', 'rewrite subject'].map((action) => parseVerdict(answer(action, 5))?.action)).toEqual(['pass', 'pass', 'pass', 'mark']);
});

test('characters a header cannot carry do not stop a check', async () => {
	const seen: string[] = [];
	const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (request) => (seen.push(request.headers.get('from') ?? ''), Response.json(answer('no action', 0))) });
	const filter = new RspamdFilter({ url: `http://127.0.0.1:${server.port}/` });
	const verdict = await filter.check(Buffer.from('x'), { from: 'jö\r\nX: y@x.test', remoteIp: '::1', helo: '', protocol: 'SMTP' }, ['ü@x.test'], 'mx');
	await server.stop(true);
	expect(verdict?.action).toBe('pass');
	expect(seen).toEqual(['<jX:y@x.test>']);
});
