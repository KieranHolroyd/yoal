import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_FEATURES } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

/** The cron service (docs/CRON.md, D282–D289). */
const dir = mkdtempSync(join(tmpdir(), 'yoal-cron-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.parse('2026-12-01T10:00:20Z');
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.9.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
		features: { ...DEFAULT_FEATURES },
	},
});
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

interface Sent {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: string | undefined;
	serverName: string | undefined;
}
let sent: Sent[] = [];
let answers: Array<(init: RequestInit) => Response | Promise<Response>> = [];
let addresses: Record<string, string[]> = {};

core.cron.resolveHost = async (host) => addresses[host] ?? ['93.184.216.34'];
core.cron.fetch = async (url, init) => {
	sent.push({
		url,
		method: String(init.method),
		headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value])),
		body: init.body === undefined ? undefined : String(init.body),
		serverName: init.tls?.serverName,
	});
	const next = answers.shift();
	return next ? next(init) : new Response('ok', { status: 200 });
};

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	sent = [];
	answers = [];
	addresses = {};
});

describe('cron schedules', () => {
	test('egress: a host that resolves to a private address is refused, without retries', async () => {
		core.cron.create(admin, { name: 'sneaky', schedule: '@hourly', maxRetries: 3, target: { type: 'http', url: 'https://rebind.example/x' } });
		addresses['rebind.example'] = ['93.184.216.34', '10.0.0.5'];
		const run = core.cron.run(admin, 'sneaky');
		await core.cron.drain();
		const done = core.cron.getRun(admin, run.id);
		expect(done.status).toBe('failed');
		expect(done.error).toMatch(/private address \(10\.0\.0\.5\)/);
		expect(sent).toHaveLength(0);
		expect(core.cron.runs(admin, 'sneaky').filter((item) => item.trigger === 'retry')).toHaveLength(0);
		// `.internal` names never resolve at all.
		core.cron.update(admin, 'sneaky', { target: { type: 'http', url: 'https://db.internal/x' } });
		const second = core.cron.run(admin, 'sneaky');
		await core.cron.drain();
		expect(core.cron.getRun(admin, second.id).error).toMatch(/private name/);
	});
});
