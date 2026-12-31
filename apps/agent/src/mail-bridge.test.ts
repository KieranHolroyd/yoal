import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Socket, connect } from 'node:net';
import { mailHostnames, type MailDesired, type MailInboundDeliver, type MailState } from '@yoal/contracts';
import { MailServer } from '@yoal/mail';
import { MailBridge } from './mail-bridge.ts';

// Received mail crossing the bridge (docs/EMAIL.md §6.3): a real `yoal-mail`, a fake control plane.

const HOSTS = mailHostnames('yoal.test');
const state: MailState = {
	generation: 3,
	hostnames: HOSTS,
	paused: false,
	spamFilter: false,
	domains: [{ id: 'ed_1', orgId: 'org_a', name: 'example.com', sending: true, receiving: true, dkim: [] }],
	routes: [
		{ id: 'er_1', orgId: 'org_a', domain: 'example.com', localPart: 'sales', enabled: true, keep: true, forwardTo: [] },
		{ id: 'er_2', orgId: 'org_a', domain: 'example.com', localPart: 'fwd', enabled: true, keep: false, forwardTo: ['me@home.test'] },
	],
	credentials: [],
	orgs: [{ orgId: 'org_a', state: 'active', perSecond: 1, perDay: 1, sentToday: 0, verifiedAddresses: [], suppressed: [], inboxFull: false }],
	platformSuppressed: [],
};

let dir: string;
let mail: MailServer;
let bridge: MailBridge;
let answer: () => number;
let silent = false;
const taken: MailInboundDeliver[] = [];
const logs: string[] = [];

/** The smallest SMTP client that will do: one message, one recipient. */
function smtp(to: string, body: string): Promise<string> {
	const steps = ['EHLO client.test', 'MAIL FROM:<ann@sender.test>', `RCPT TO:<${to}>`, 'DATA', `${body}\r\n.`, 'QUIT'];
	return new Promise((resolve, reject) => {
		let last = '';
		const socket: Socket = connect(mail.port('inbound')!, '127.0.0.1');
		socket.on('data', (chunk) => {
			last = chunk.toString();
			if (/^[45]\d\d/.test(last)) {
				socket.destroy();
				return reject(new Error(last));
			}
			const next = steps.shift();
			if (next) socket.write(`${next}\r\n`);
			else socket.end();
		});
		socket.on('error', reject);
		socket.on('close', () => resolve(last));
	});
}

beforeEach(async () => {
	taken.length = 0;
	logs.length = 0;
	answer = () => 200;
	silent = false;
	dir = mkdtempSync(join(tmpdir(), 'yoal-bridge-'));
	mail = new MailServer({
		version: '1.2.3',
		dataDir: dir,
		controlSocket: null,
		listen: { host: '127.0.0.1', inbound: 0, submission: null, submissions: null },
		authResolver: async () => {
			throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
		},
		log: () => {},
		tickMs: 0,
	});
	await mail.start();
	mail.loadState({ ...state, generation: 1 });
	bridge = new MailBridge({
		controlUrl: 'http://control.test',
		nodeToken: 'token',
		socketPath: '/unused.sock',
		helper: { mailStart: async () => {}, mailStop: async () => {}, mailTls: async () => ({ found: false, changed: false }), mailFilterStart: async () => {}, mailFilterStop: async () => {} },
		log: (_level, message) => logs.push(message),
		loops: false,
		fetch: async (url, init) => {
			const { hostname, pathname } = new URL(url);
			if (hostname === 'yoal-mail' && silent) throw new Error('connection refused');
			if (hostname === 'yoal-mail') return mail.handle(new Request(url, init as RequestInit));
			if (pathname === '/api/agent/email/state') return Response.json(state);
			if (pathname === '/api/agent/email/events') return Response.json({ applied: 0 });
			if (pathname !== '/api/agent/email/inbound') return new Response(null, { status: 404 });
			const status = answer();
			if (status === 200) taken.push(JSON.parse(String(init?.body)) as MailInboundDeliver);
			return Response.json({ stored: true }, { status });
		},
	});
	bridge.apply({ generation: 3, hostnames: HOSTS, spamFilter: false });
});

afterEach(async () => {
	await bridge.close();
	await mail.stop();
	rmSync(dir, { recursive: true, force: true });
});

const waiting = () => mail.health().pendingInbound;

test('the heartbeat carries the last answer, and none once the server is silent', async () => {
	expect(bridge.status()).toEqual({ health: null });
	await bridge.tick();
	expect(bridge.status().health).toMatchObject({ version: '1.2.3', listeners: [{ name: 'inbound', ok: true }] });
	silent = true;
	await bridge.tick();
	expect(bridge.status()).toEqual({ health: null });
});

describe('received mail', () => {
	test('is handed over with its body when kept, without one when only forwarded, then forgotten', async () => {
		await smtp('sales@example.com', 'Subject: Kept\r\n\r\nHello');
		await smtp('fwd@example.com', 'Subject: Passed on\r\n\r\nHello');
		expect(waiting()).toBe(2);
		await bridge.tick();
		expect(taken.map((entry) => [entry.message.subject, entry.message.routeId, entry.raw === null])).toEqual([
			['Kept', 'er_1', false],
			['Passed on', 'er_2', true],
		]);
		expect(Buffer.from(taken[0]!.raw!, 'base64').toString()).toEndWith('Subject: Kept\r\n\r\nHello\r\n');
		expect(waiting()).toBe(0);
		await bridge.tick();
		expect(taken).toHaveLength(2);
	});

	test('waits while the control plane is down or does not know the endpoint yet', async () => {
		await smtp('sales@example.com', 'Subject: Kept\r\n\r\nHello');
		for (const status of [503, 404, 401]) {
			answer = () => status;
			await bridge.tick();
			expect(waiting()).toBe(1);
		}
		answer = () => 200;
		await bridge.tick();
		expect(waiting()).toBe(0);
		expect(taken).toHaveLength(1);
	});

	test('one message the control plane refuses does not hold up the rest', async () => {
		await smtp('sales@example.com', 'Subject: One\r\n\r\nHello');
		await smtp('sales@example.com', 'Subject: Two\r\n\r\nHello');
		const answers = [422, 200];
		answer = () => answers.shift() ?? 200;
		await bridge.tick();
		expect(taken.map((entry) => entry.message.subject)).toEqual(['Two']);
		expect(waiting()).toBe(0);
		expect(logs.some((line) => line.startsWith('Dropped received message ei_'))).toBe(true);
	});
});

describe('the spam filter', () => {
	/** A bridge to a mail process that reports `health`, recording what the helper is asked. */
	function filterBridge(health: () => 'off' | 'ok' | 'down', helper: Partial<{ start: () => Promise<void> }> = {}) {
		const calls: string[] = [];
		const lines: string[] = [];
		const filtered = new MailBridge({
			controlUrl: 'http://control.test',
			nodeToken: 'token',
			socketPath: '/unused.sock',
			helper: {
				mailStart: async () => void calls.push('mail start'),
				mailStop: async () => void calls.push('mail stop'),
				mailTls: async () => ({ found: false, changed: false }),
				mailFilterStart: async () => {
					calls.push('start');
					await helper.start?.();
				},
				mailFilterStop: async () => void calls.push('stop'),
			},
			log: (_level, message) => lines.push(message),
			loops: false,
			filterRetryMs: 0,
			fetch: async (url) => (new URL(url).pathname === '/health' ? Response.json({ ...mail.health(), generation: 9, spamFilter: health() }) : Response.json({ events: [] })),
		});
		const apply = (spamFilter?: boolean) => filtered.apply({ generation: 3, hostnames: HOSTS, ...(spamFilter === undefined ? {} : { spamFilter }) } as MailDesired);
		return { calls, lines, filtered, apply };
	}

	test('runs while it is wanted, and is started again when it stops answering', async () => {
		let health: 'off' | 'ok' | 'down' = 'ok';
		const { calls, filtered, apply } = filterBridge(() => health);
		apply(true);
		await filtered.tick();
		await filtered.tick();
		expect(calls).toEqual(['mail start', 'start']);
		health = 'down';
		await filtered.tick();
		expect(calls).toEqual(['mail start', 'start', 'start']);
		health = 'off';
		apply(false);
		await filtered.tick();
		await filtered.tick();
		expect(calls.slice(3)).toEqual(['stop']);
	});

	test('one left running is stopped, also for a control plane that does not know it', async () => {
		const { calls, filtered, apply } = filterBridge(() => 'off');
		apply();
		await filtered.tick();
		await filtered.tick();
		expect(calls).toEqual(['mail start', 'stop']);
	});

	test('goes away with the mail node', async () => {
		const { calls, filtered, apply } = filterBridge(() => 'ok');
		apply(true);
		await filtered.tick();
		filtered.apply(null);
		await Bun.sleep(1);
		expect(calls).toEqual(['mail start', 'start', 'stop', 'mail stop']);
	});

	test('a helper that cannot run it does not hold up the mail', async () => {
		const { lines, filtered, apply } = filterBridge(() => 'down', { start: () => Promise.reject(new Error('404')) });
		apply(true);
		await filtered.tick();
		expect(lines.at(-1)).toContain('mail is taken without a spam score');
	});
});
