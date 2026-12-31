import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, randomBytes, scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dkimVerify } from 'mailauth';
import nodemailer from 'nodemailer';
import { SMTPServer } from 'smtp-server';
import getTLSOptions from 'smtp-server/lib/tls-options';
import { mailHostnames, type EmailEvent, type MailState } from '@yoal/contracts';
import type { MailResolver } from './dns.ts';
import { MailServer } from './server.ts';

// --- fixtures ---------------------------------------------------------------------------------

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PUBLIC_B64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const defaults = getTLSOptions();
const TLS = { key: Buffer.from(String(defaults.key)), cert: Buffer.from(String(defaults.cert)) };

function hash(password: string): string {
	const salt = randomBytes(16);
	return `scrypt$${salt.toString('base64url')}$${scryptSync(password, salt, 32).toString('base64url')}`;
}

const HOSTS = mailHostnames('yoal.test');

function state(patch: Partial<MailState> = {}, org: Partial<MailState['orgs'][number]> = {}): MailState {
	return {
		generation: 1,
		hostnames: HOSTS,
		paused: false,
		spamFilter: false,
		domains: [
			{ id: 'ed_1', orgId: 'org_a', name: 'example.com', sending: true, receiving: false, dkim: [{ selector: 'skf202611', algorithm: 'rsa-sha256', privateKey: PRIVATE_PEM }] },
		],
		credentials: [{ id: 'ec_1', orgId: 'org_a', projectId: 'prj_1', username: 'skf_test', hash: hash('s3cret-password'), allowedFromDomains: [] }],
		orgs: [{ orgId: 'org_a', state: 'active', perSecond: 100, perDay: 1000, sentToday: 0, verifiedAddresses: [], suppressed: [], inboxFull: false, ...org }],
		routes: [],
		platformSuppressed: [],
		...patch,
	};
}

/** A fake recipient MX: replies per recipient, records what it accepted. */
class FakeMx {
	readonly received: Array<{ from: string; to: string[]; raw: Buffer }> = [];
	readonly replies = new Map<string, { code: number; message: string }>();
	private server!: SMTPServer;
	port = 0;

	async start(): Promise<void> {
		this.server = new SMTPServer({
			authOptional: true,
			disabledCommands: ['AUTH'],
			logger: false,
			onRcptTo: (address, _session, callback) => {
				const reply = this.replies.get(address.address);
				if (!reply) return callback();
				const error = new Error(reply.message) as Error & { responseCode: number };
				error.responseCode = reply.code;
				callback(error);
			},
			onData: (stream, session, callback) => {
				const chunks: Buffer[] = [];
				stream.on('data', (chunk: Buffer) => chunks.push(chunk));
				stream.on('end', () => {
					this.received.push({
						from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
						to: session.envelope.rcptTo.map((entry) => entry.address),
						raw: Buffer.concat(chunks),
					});
					callback();
				});
			},
		});
		await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
		const address = this.server.server.address();
		this.port = typeof address === 'object' && address ? address.port : 0;
	}

	stop(): Promise<void> {
		return new Promise((resolve) => this.server.close(() => resolve()));
	}
}

const resolver: MailResolver = {
	async resolveMx(domain) {
		if (domain === 'nowhere.invalid') throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
		if (domain === 'nullmx.org') return [{ exchange: '', priority: 0 }];
		return [{ exchange: `mx.${domain}`, priority: 10 }];
	},
	async resolve4() {
		return ['127.0.0.1'];
	},
	async resolve6() {
		return [];
	},
};

async function dkimResult(raw: Buffer): Promise<string[]> {
	const result = await dkimVerify(raw, {
		resolver: async (name: string, type: string) => {
			if (type === 'TXT' && name === 'skf202611._domainkey.example.com') return [[`v=DKIM1; k=rsa; p=${PUBLIC_B64}`]];
			throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
		},
	});
	return result.results.map((entry) => entry.status.result);
}

// --- harness ----------------------------------------------------------------------------------

let mx: FakeMx;
let dir: string;
let server: MailServer;
let clock = Date.parse('2026-11-07T12:00:00Z');

beforeAll(async () => {
	mx = new FakeMx();
	await mx.start();
});
afterAll(() => mx.stop());

beforeEach(async () => {
	mx.received.length = 0;
	mx.replies.clear();
	clock = Date.parse('2026-11-07T12:00:00Z');
	dir = mkdtempSync(join(tmpdir(), 'yoal-mail-'));
	server = new MailServer({
		dataDir: dir,
		controlSocket: null,
		listen: { host: '127.0.0.1', inbound: 0, submission: 0, submissions: 0 },
		tls: TLS,
		deliveryPort: mx.port,
		resolver,
		now: () => clock,
		log: () => {},
		tickMs: 0,
	});
	await server.start();
	server.loadState(state());
});

afterEach(async () => {
	await server.stop();
	rmSync(dir, { recursive: true, force: true });
});

async function drain(): Promise<void> {
	for (let i = 0; i < 50; i++) {
		await server.queue.tick();
		await Bun.sleep(5);
		while (server.queue.busy) await Bun.sleep(5);
		if (server.spool.due(clock).length === 0) return;
	}
}

function submit(message: Record<string, unknown>, options: { port?: 'submission' | 'submissions'; password?: string } = {}) {
	const port = options.port ?? 'submission';
	const transport = nodemailer.createTransport({
		host: '127.0.0.1',
		port: server.port(port)!,
		secure: port === 'submissions',
		requireTLS: port === 'submission',
		tls: { rejectUnauthorized: false },
		auth: { user: 'skf_test', pass: options.password ?? 's3cret-password' },
	});
	return transport.sendMail({ from: 'App <hi@example.com>', subject: 'Hello', text: 'Hello there', ...message });
}

function events(): EmailEvent[] {
	return server.spool.events(0, 1000);
}

async function control(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await server.handle(
		new Request(`http://mail${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
	);
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

// --- tests ------------------------------------------------------------------------------------

describe('submission', () => {
	test('STARTTLS + AUTH, DKIM-signed, delivered with a VERP return path', async () => {
		const info = await submit({ to: 'friend@example.org' });
		expect(info.response).toContain('Queued as em_');
		await drain();
		expect(mx.received).toHaveLength(1);
		const delivered = mx.received[0]!;
		expect(delivered.to).toEqual(['friend@example.org']);
		expect(delivered.from).toMatch(/^b-em_[a-z0-9]+-0@bounces\.yoal\.test$/);
		expect(await dkimResult(delivered.raw)).toEqual(['pass']);
		const headers = delivered.raw.toString('latin1');
		expect(headers).toMatch(/^X-Yoal-Id: em_/m);
		expect(headers).toMatch(/^Message-ID: </m);
		expect(events().map((event) => event.kind)).toEqual(['accepted', 'delivered']);
		expect(events()[1]).toMatchObject({ orgId: 'org_a', projectId: 'prj_1', source: 'smtp', recipient: 'friend@example.org', tls: true });
		// Delivered messages leave the spool.
		expect(server.spool.counts()).toMatchObject({ queued: 0, deferred: 0 });
	});

	test('AUTH without TLS is refused', async () => {
		const transport = nodemailer.createTransport({
			host: '127.0.0.1',
			port: server.port('submission')!,
			ignoreTLS: true,
			auth: { user: 'skf_test', pass: 's3cret-password' },
		});
		await expect(transport.sendMail({ from: 'hi@example.com', to: 'a@example.org', text: 'x' })).rejects.toThrow();
	});
});

describe('control API', () => {
	const raw = Buffer.from('From: App <hi@example.com>\r\nTo: friend@example.org\r\nSubject: Via API\r\n\r\nHello\r\n').toString('base64');
	const inject = { messageId: 'em_0123456789abcdef0123456789abcdef', orgId: 'org_a', projectId: null, from: 'hi@example.com', recipients: ['friend@example.org'], raw, tags: { kind: 'welcome' } };

	test('inject refuses a domain without a key or of another org', async () => {
		expect((await control('POST', '/inject', { ...inject, from: 'x@other.com' })).status).toBe(409);
		expect((await control('POST', '/inject', { ...inject, orgId: 'org_b' })).status).toBe(409);
	});
});

describe('port 25', () => {
	function inbound(from: string, to: string, raw: string) {
		const transport = nodemailer.createTransport({ host: '127.0.0.1', port: server.port('inbound')!, secure: false, ignoreTLS: true });
		return transport.sendMail({ envelope: { from, to: [to] }, raw });
	}

	test('refuses to relay', async () => {
		await expect(inbound('spammer@evil.test', 'victim@example.org', 'Subject: x\r\n\r\nx\r\n')).rejects.toThrow(/550/);
		await expect(inbound('spammer@evil.test', 'b-nope@bounces.yoal.test', 'Subject: x\r\n\r\nx\r\n')).rejects.toThrow(/550/);
	});
});
