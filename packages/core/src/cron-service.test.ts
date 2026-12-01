import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_FEATURES, nodeCapabilities, nodeTaskLeaseSeconds, nodeTaskLimits } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { verifyWebhookSignature } from './webhook-signature.ts';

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
const deployer = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'deployer' });
const viewer = buildPrincipal({ kind: 'user', userId: 'user_3', orgId: 'org_1', role: 'viewer' });
const otherOrg = buildPrincipal({ kind: 'user', userId: 'user_4', orgId: 'org_2', role: 'owner' });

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

async function tickAndSettle(): Promise<ReturnType<Core['cron']['tick']>> {
	const result = core.cron.tick(clock);
	await core.cron.drain();
	return result;
}

const minute = 60_000;

describe('cron schedules', () => {
	test('validation: names, expressions, zones, targets, permissions', () => {
		const http = { type: 'http', url: 'https://example.com/hook' };
		expect(() => core.cron.create(admin, { name: 'Bad Name', schedule: '@daily', target: http })).toThrow();
		expect(() => core.cron.create(admin, { name: 'runs', schedule: '@daily', target: http })).toThrow(/reserved/);
		expect(() => core.cron.create(admin, { name: 'x', schedule: '@sometimes', target: http })).toThrow(/Unknown schedule/);
		expect(() => core.cron.create(admin, { name: 'x', schedule: '@daily', timezone: 'Mars/Base', target: http })).toThrow(/IANA/);
		expect(() => core.cron.create(admin, { name: 'x', schedule: '0 0 31 2 *', target: http })).toThrow(/never fires/);
		expect(() => core.cron.create(admin, { name: 'x', schedule: '@at 2020-01-01T00:00Z', target: http })).toThrow(/in the past/);
		expect(() => core.cron.create(admin, { name: 'x', schedule: '@daily', target: { type: 'http', url: 'http://example.com' } })).toThrow(/https/);
		expect(() => core.cron.create(admin, { name: 'x', schedule: '@daily', target: { ...http, headers: { Host: 'evil' } } })).toThrow(/set by Yoal/);
		expect(() => core.cron.create(admin, { name: 'x', schedule: '@daily', timeoutSeconds: 600, target: http })).toThrow(/Only database calls/);
		expect(() => core.cron.create(viewer, { name: 'x', schedule: '@daily', target: http })).toThrow(/cron:create/);
		// Private networks are a platform admin's call, and only for http.
		expect(() => core.cron.create(deployer, { name: 'x', schedule: '@daily', allowPrivateNetwork: true, target: http })).toThrow(/platform admin/);
	});

	test('create: header values are sealed, the signing secret is shown once', () => {
		const created = core.cron.create(deployer, {
			name: 'ping',
			schedule: '*/5 * * * *',
			target: { type: 'http', url: 'https://example.com/hook?token=abc', method: 'POST', headers: { Authorization: 'Bearer s3cret' }, body: '{"at":"{{scheduledTime}}","run":"{{runId}}"}', sign: true },
		});
		expect(created.signingSecret).toMatch(/^whsec_/);
		expect(created.target).toMatchObject({ type: 'http', url: 'https://example.com/hook?token=***', headerNames: ['Authorization'] });
		expect(JSON.stringify(created.target)).not.toContain('s3cret');
		expect(created.signed).toBe(true);
		expect(created.runAs).toMatchObject({ kind: 'user', id: 'user_2' });
		expect(created.nextRunAt).toBe('2026-12-01T10:05:00.000Z');
		expect(created.targetLabel).toBe('POST https://example.com/hook?token=***');
		const listed = core.cron.get(deployer, 'ping');
		expect((listed as { signingSecret?: string }).signingSecret).toBeUndefined();
		expect(core.cron.list(viewer).map((item) => item.name)).toEqual(['ping']);
		expect(() => core.cron.get(otherOrg, 'ping')).toThrow(/not found/i);
		const raw = opened.sqlite.query<{ target_json: string; headers_sealed: string }, []>('SELECT target_json, headers_sealed FROM cron_schedules').get()!;
		expect(raw.target_json).not.toContain('s3cret');
		expect(raw.headers_sealed).not.toContain('s3cret');
	});

	test('dispatch: fires once per occurrence, pinned to the checked address, signed', async () => {
		clock = Date.parse('2026-12-01T10:05:01Z');
		addresses['example.com'] = ['93.184.216.34'];
		const first = await tickAndSettle();
		expect(first.fired).toBe(1);
		// A second pass in the same window fires nothing: next_run_at moved.
		expect((await tickAndSettle()).fired).toBe(0);
		expect(sent).toHaveLength(1);
		const call = sent[0]!;
		expect(call.url).toBe('https://93.184.216.34/hook?token=abc');
		expect(call.serverName).toBe('example.com');
		expect(call.headers.host).toBe('example.com');
		expect(call.headers.authorization).toBe('Bearer s3cret');
		expect(call.headers['yoal-cron-schedule']).toBe('ping');
		expect(call.headers['yoal-cron-run-id']).toMatch(/^cronr_/);
		expect(call.headers['user-agent']).toBe('Yoal-Cron/0.9.0');
		expect(call.headers['content-type']).toBe('application/json');
		expect(JSON.parse(call.body!)).toEqual({ at: '2026-12-01T10:05:00.000Z', run: call.headers['yoal-cron-run-id'] });
		const secret = core.cron.rotateSecret(deployer, 'ping').signingSecret!;
		expect(secret).toMatch(/^whsec_/);
		expect(call.headers['x-yoal-signature']).toMatch(/^t=\d+,v1=[a-f0-9]{64}$/);
		const runs = core.cron.runs(deployer, 'ping');
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({ trigger: 'schedule', status: 'succeeded', statusCode: 200, attempt: 1, scheduledFor: '2026-12-01T10:05:00.000Z' });
		expect(runs[0]!.result).toMatchObject({ body: 'ok', encoding: 'utf8', truncated: false });
		expect(core.cron.get(deployer, 'ping').nextRunAt).toBe('2026-12-01T10:10:00.000Z');
	});

	test('the signature verifies with the rotated secret', async () => {
		const secret = core.cron.rotateSecret(deployer, 'ping').signingSecret!;
		core.cron.run(deployer, 'ping');
		await core.cron.drain();
		const call = sent.at(-1)!;
		expect(verifyWebhookSignature(secret, call.body ?? '', call.headers['x-yoal-signature']!, { nowMs: Date.now() })).toBe(true);
	});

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

	test('egress: a platform admin can allow private networks (and http)', async () => {
		core.cron.create(admin, { name: 'lan', schedule: '@hourly', allowPrivateNetwork: true, target: { type: 'http', url: 'http://10.0.0.5:8080/tick', method: 'GET' } });
		const run = core.cron.run(admin, 'lan');
		await core.cron.drain();
		expect(core.cron.getRun(admin, run.id).status).toBe('succeeded');
		expect(sent[0]!.url).toBe('http://10.0.0.5:8080/tick');
		// Someone else re-pointing a private-network schedule is refused.
		expect(() => core.cron.update(deployer, 'lan', { target: { type: 'http', url: 'http://10.0.0.6/' } })).toThrow(/platform admin/);
	});

	test('redirects are followed (up to three), and each hop is checked', async () => {
		core.cron.create(deployer, { name: 'moved', schedule: '@hourly', target: { type: 'http', url: 'https://old.example/a', method: 'POST', body: 'x' } });
		addresses['new.example'] = ['10.1.1.1'];
		answers.push(() => new Response(null, { status: 302, headers: { location: 'https://mid.example/b' } }));
		answers.push(() => new Response(null, { status: 307, headers: { location: 'https://new.example/c' } }));
		const run = core.cron.run(deployer, 'moved');
		await core.cron.drain();
		expect(sent.map((item) => [item.method, item.serverName])).toEqual([
			['POST', 'old.example'],
			// 302 after POST becomes GET without a body.
			['GET', 'mid.example'],
		]);
		expect(core.cron.getRun(deployer, run.id).error).toMatch(/new\.example resolves to a private address/);
	});

	test('retries: transient failures back off, honour Retry-After, then count as one failure', async () => {
		core.cron.create(deployer, { name: 'flaky', schedule: '0 * * * *', maxRetries: 2, pauseAfterFailures: 2, target: { type: 'http', url: 'https://flaky.example/' } });
		answers.push(() => new Response('busy', { status: 503, headers: { 'retry-after': '120' } }));
		const first = core.cron.run(deployer, 'flaky');
		await core.cron.drain();
		expect(core.cron.getRun(deployer, first.id)).toMatchObject({ status: 'failed', statusCode: 503 });
		const retry = core.cron.runs(deployer, 'flaky', { status: 'queued' })[0]!;
		expect(retry).toMatchObject({ trigger: 'retry', attempt: 2 });
		expect(Date.parse(retry.runAt) - clock).toBe(120_000);
		// Nothing runs before its time.
		expect((await tickAndSettle()).started).toBe(0);
		answers.push(() => new Response('nope', { status: 500 }));
		answers.push(() => new Response('nope', { status: 500 }));
		clock += 2 * minute;
		await tickAndSettle();
		clock += 5 * minute;
		await tickAndSettle();
		const all = core.cron.runs(deployer, 'flaky');
		expect(all.map((item) => [item.trigger, item.attempt, item.status])).toEqual([
			['retry', 3, 'failed'],
			['retry', 2, 'failed'],
			['manual', 1, 'failed'],
		]);
		// Three attempts, one failed occurrence.
		expect(core.cron.get(deployer, 'flaky')).toMatchObject({ consecutiveFailures: 1, status: 'failing', enabled: true });
		// A 4xx is not retried under `transient`.
		answers.push(() => new Response('bad', { status: 400 }));
		core.cron.run(deployer, 'flaky');
		await core.cron.drain();
		expect(core.cron.runs(deployer, 'flaky', { status: 'queued' })).toHaveLength(0);
		// The second failed occurrence pauses it (pauseAfterFailures: 2).
		const paused = core.cron.get(deployer, 'flaky');
		expect(paused).toMatchObject({ enabled: false, status: 'paused', consecutiveFailures: 2, nextRunAt: null });
		expect(paused.pausedReason).toMatch(/Paused after 2 failed runs/);
		// Resuming clears the count; a success after failures is a recovery.
		const resumed = core.cron.setEnabled(deployer, 'flaky', true);
		expect(resumed).toMatchObject({ enabled: true, consecutiveFailures: 0, pausedReason: null });
	});

	test('test runs never count towards failures or quotas', async () => {
		core.cron.create(deployer, { name: 'probe', schedule: '@daily', target: { type: 'http', url: 'https://probe.example/' } });
		answers.push(() => new Response('down', { status: 502 }));
		const run = core.cron.test(deployer, 'probe');
		await core.cron.drain();
		expect(core.cron.getRun(deployer, run.id)).toMatchObject({ trigger: 'test', status: 'failed' });
		expect(core.cron.get(deployer, 'probe')).toMatchObject({ consecutiveFailures: 0, status: 'active', lastRun: null });
	});

	test('concurrency forbid records a skipped run; catch-up skip skips late occurrences', async () => {
		core.cron.create(deployer, { name: 'slow', schedule: '* * * * *', target: { type: 'http', url: 'https://slow.example/' } });
		let release!: () => void;
		answers.push(() => new Promise<Response>((resolve) => (release = () => resolve(new Response('done')))));
		clock = Date.parse('2026-12-01T11:00:01Z');
		core.cron.tick(clock);
		clock += minute;
		core.cron.tick(clock);
		const runs = core.cron.runs(deployer, 'slow');
		expect(runs.map((item) => item.status)).toEqual(['skipped', 'running']);
		expect(runs[0]!.error).toMatch(/concurrency: forbid/);
		release();
		await core.cron.drain();
		core.cron.update(deployer, 'slow', { catchUp: 'skip', schedule: '0 12 * * *' });
		clock = Date.parse('2026-12-01T12:03:00Z');
		await tickAndSettle();
		expect(core.cron.runs(deployer, 'slow')[0]).toMatchObject({ status: 'skipped' });
		expect(core.cron.runs(deployer, 'slow')[0]!.error).toMatch(/catch-up: skip/);
		// The next occurrence is computed from now, not replayed for every missed minute.
		expect(core.cron.get(deployer, 'slow').nextRunAt).toBe('2026-12-02T12:00:00.000Z');
	});

	test('a one-off @at schedule runs once and is then finished', async () => {
		core.cron.create(deployer, { name: 'once', schedule: '@at 2026-12-01T12:10Z', target: { type: 'http', url: 'https://once.example/' } });
		clock = Date.parse('2026-12-01T12:10:02Z');
		await tickAndSettle();
		expect(core.cron.get(deployer, 'once')).toMatchObject({ enabled: false, status: 'finished', nextRunAt: null });
		expect(core.cron.runs(deployer, 'once')[0]).toMatchObject({ status: 'succeeded' });
	});

	test('time zones move the wall clock', () => {
		const zoned = core.cron.create(deployer, { name: 'london-9am', schedule: '0 9 * * *', timezone: 'Europe/London', target: { type: 'http', url: 'https://z.example/' } });
		expect(zoned.nextRunAt).toBe('2026-12-02T09:00:00.000Z');
		const preview = core.cron.preview({ schedule: '0 9 * * 1-5', timezone: 'America/New_York', count: 3 }, Date.parse('2026-12-04T15:00:00Z'));
		expect(preview.times).toEqual(['2026-12-07T14:00:00.000Z', '2026-12-08T14:00:00.000Z', '2026-12-09T14:00:00.000Z']);
		expect(preview.local[0]).toBe('Mon 7 Dec 2026 09:00');
		expect(preview.kind).toBe('cron');
		expect(core.cron.preview({ schedule: '@every 90m' }, clock).intervalSeconds).toBe(5400);
	});

	test('quota: a refused scheduled run is recorded skipped', async () => {
		core.ctx.quota.set('org_1', { cronRunsPerDay: 0 });
		core.cron.create(deployer, { name: 'capped', schedule: '* * * * *', target: { type: 'http', url: 'https://capped.example/' } });
		clock += minute;
		await tickAndSettle();
		const run = core.cron.runs(deployer, 'capped')[0]!;
		expect(run.status).toBe('skipped');
		expect(run.error).toMatch(/Cron runs today/);
		expect(() => core.cron.run(deployer, 'capped')).toThrow(/Cron runs today/);
		core.ctx.quota.set('org_1', { cronRunsPerDay: -1, cronSchedules: 0 });
		expect(() => core.cron.create(deployer, { name: 'more', schedule: '@daily', target: { type: 'http', url: 'https://m.example/' } })).toThrow(/Cron schedules/);
		core.ctx.quota.set('org_1', { cronSchedules: -1 });
		core.cron.remove(admin, 'capped');
	});

	test('a lost control plane: the run fails on lease expiry and is retried', () => {
		core.cron.create(deployer, { name: 'orphan', schedule: '@daily', maxRetries: 1, timeoutSeconds: 5, target: { type: 'http', url: 'https://o.example/' } });
		const run = core.cron.run(deployer, 'orphan');
		// Pretend another process held it and died.
		opened.sqlite.run("UPDATE cron_runs SET lease_owner = 'cp_dead', status = 'running' WHERE id = ?", [run.id]);
		const flights = (core.cron as unknown as { inFlight: Map<string, unknown> }).inFlight;
		flights.delete(run.id);
		clock += 3 * minute;
		core.cron.tick(clock);
		expect(core.cron.getRun(deployer, run.id)).toMatchObject({ status: 'failed' });
		expect(core.cron.getRun(deployer, run.id).error).toMatch(/control plane stopped/);
		expect(core.cron.runs(deployer, 'orphan').some((item) => item.trigger === 'retry')).toBe(true);
	});

	test('cancel aborts an in-flight request; delete needs cron:delete', async () => {
		core.cron.create(deployer, { name: 'cancel-me', schedule: '@daily', target: { type: 'http', url: 'https://c.example/' } });
		answers.push(
			(init) =>
				new Promise<Response>((_, reject) => {
					// As real fetch: an already-aborted signal rejects at once.
					if (init.signal?.aborted) reject(init.signal.reason);
					init.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
				}),
		);
		const run = core.cron.run(deployer, 'cancel-me');
		expect(core.cron.getRun(deployer, run.id).status).toBe('running');
		core.cron.cancelRun(deployer, run.id);
		await core.cron.drain();
		expect(core.cron.getRun(deployer, run.id)).toMatchObject({ status: 'cancelled', error: 'Cancelled.' });
		expect(() => core.cron.remove(deployer, 'cancel-me')).toThrow(/cron:delete/);
		expect(core.cron.remove(admin, 'cancel-me')).toEqual({ deleted: true });
		expect(() => core.cron.getRun(deployer, run.id)).toThrow(/not found/i);
	});

	test('update keeps sealed headers unless new ones are given', async () => {
		core.cron.update(deployer, 'ping', { target: { type: 'http', url: 'https://example.com/v2', method: 'PUT', sign: true } });
		core.cron.run(deployer, 'ping');
		await core.cron.drain();
		expect(sent.at(-1)!.headers.authorization).toBe('Bearer s3cret');
		expect(core.cron.get(deployer, 'ping').target).toMatchObject({ headerNames: ['Authorization'], method: 'PUT' });
		core.cron.update(deployer, 'ping', { target: { type: 'http', url: 'https://example.com/v2', headers: {} } });
		core.cron.run(deployer, 'ping');
		await core.cron.drain();
		expect(sent.at(-1)!.headers.authorization).toBeUndefined();
		// No longer signing drops the secret.
		expect(core.cron.get(deployer, 'ping').signed).toBe(false);
	});
});

describe('cron targets that run on a node', () => {
	let nodeId = '';
	let brokerId = '';
	let databaseId = '';

	test('setup: a node with every capability, a running broker and database', () => {
		const joined = core.nodes.join({ token: core.nodes.createJoinToken(admin, 'edge').token, name: 'edge' });
		nodeId = joined.nodeId;
		core.nodes.update(admin, nodeId, { sliceMemoryMb: 8192 });
		core.nodes.heartbeat(joined.token, {
			nodeId,
			agentVersion: '0.1.0',
			actualStateVersion: 0,
			status: 'online',
			caddyOk: true,
			capabilities: [...nodeCapabilities],
			releases: [],
		} as never);
		brokerId = core.brokers.create(admin, { name: 'events' }).id;
		core.brokers.applyHeartbeat(nodeId, [{ id: brokerId, status: 'running', restarts: 0 }]);
		databaseId = core.databases.create(admin, { name: 'app-db' }).id;
		core.databases.applyHeartbeat(nodeId, [{ id: databaseId, status: 'running', restarts: 0 }]);
	});

	test('queue: the run publishes through a cron node task and settles from its result', () => {
		core.cron.create(deployer, { name: 'nightly', schedule: '@daily', target: { type: 'queue', broker: 'events', queue: 'rollups', body: '{"at":"{{scheduledTime}}"}' } });
		const run = core.cron.run(deployer, 'nightly');
		const started = core.cron.getRun(deployer, run.id);
		expect(started.status).toBe('running');
		expect(started.nodeTaskId).toMatch(/^ntk_/);
		const lease = core.nodeTasks.lease(nodeId);
		expect(lease.tasks).toHaveLength(1);
		expect(lease.tasks[0]).toMatchObject({ kind: 'broker.queue.send', targetId: brokerId });
		expect(JSON.parse((lease.tasks[0]!.input as { body: string }).body).at).toBe(started.scheduledFor);
		const origin = opened.sqlite.query<{ origin: string }, [string]>('SELECT origin FROM node_tasks WHERE id = ?').get(started.nodeTaskId!)!.origin;
		expect(origin).toBe('cron');
		core.nodeTasks.complete(nodeId, {
			results: [{ id: started.nodeTaskId!, ok: true, result: { stream: 'YOAL_Q_rollups', sent: 1, seqs: [7], durationMs: 3, state: null } }],
		});
		// Settled by the node-task listener, without waiting for a tick.
		expect(core.cron.getRun(deployer, run.id)).toMatchObject({ status: 'succeeded', result: { sent: 1, seqs: [7] } });
	});

	test('database: a function call is a typed node task, leased for its timeout', () => {
		expect(() =>
			core.cron.create(viewer, { name: 'db-call', schedule: '@hourly', target: { type: 'database', database: 'app-db', function: 'public.refresh' } }),
		).toThrow(/cron:create/);
		expect(() =>
			core.cron.create(deployer, { name: 'db-call', schedule: '@hourly', target: { type: 'database', database: 'app-db', function: 'drop table x; --' } }),
		).toThrow(/schema\.name/);
		core.cron.create(deployer, {
			name: 'db-call',
			schedule: '@hourly',
			timeoutSeconds: 600,
			target: { type: 'database', database: 'app-db', function: 'public.refresh_stats', args: [30, 'daily', null], role: 'reporting' },
		});
		expect(core.cron.get(deployer, 'db-call').targetLabel).toBe('app-db: SELECT public.refresh_stats(3 args)');
		const run = core.cron.run(deployer, 'db-call');
		const lease = core.nodeTasks.lease(nodeId);
		expect(lease.tasks[0]).toMatchObject({
			kind: 'database.call',
			targetId: databaseId,
			input: { engine: 'postgres', function: 'public.refresh_stats', args: [30, 'daily', null], mode: 'select', role: 'reporting', timeoutSeconds: 600 },
		});
		expect(nodeTaskLeaseSeconds(lease.tasks[0]!.input)).toBe(630);
		const leased = opened.sqlite.query<{ leased_until: number }, [string]>('SELECT leased_until FROM node_tasks WHERE id = ?').get(lease.tasks[0]!.id)!;
		expect(leased.leased_until - clock).toBe(630_000);
		// The audit keeps the function and argument count, never the values.
		const audit = opened.sqlite.query<{ args_json: string }, []>("SELECT args_json FROM audit_log WHERE action = 'node_task.database.call' ORDER BY rowid DESC LIMIT 1").get();
		if (audit) expect(audit.args_json).not.toContain('daily');
		core.nodeTasks.complete(nodeId, { results: [{ id: lease.tasks[0]!.id, ok: false, error: 'function public.refresh_stats(integer, text, unknown) does not exist' }] });
		const failed = core.cron.getRun(deployer, run.id);
		expect(failed).toMatchObject({ status: 'failed' });
		expect(failed.error).toMatch(/does not exist/);
		expect(nodeTaskLimits.leaseSeconds).toBe(90);
	});

	test('the cron node-task budget is separate from the interactive one', () => {
		for (let index = 0; index < nodeTaskLimits.pendingPerOrg; index += 1)
			opened.sqlite.run(
				`INSERT INTO node_tasks (id, org_id, node_id, kind, target_type, target_id, target_name, input_json, status, leased_until, created_by, created_at)
				 VALUES (?, 'org_1', ?, 'broker.stream.peek', 'broker', ?, 'events', '{}', 'pending', 0, 'user_1', ?)`,
				[`ntk_fill${index}`, nodeId, brokerId, clock],
			);
		expect(() => core.nodeTasks.brokerTask(admin, 'events', 'broker.stream.peek', { stream: 'YOAL_Q_x' })).toThrow(/already waiting/);
		const run = core.cron.run(deployer, 'nightly');
		expect(core.cron.getRun(deployer, run.id).status).toBe('running');
		opened.sqlite.run("DELETE FROM node_tasks WHERE id LIKE 'ntk_fill%'");
	});

	test('run-as: the schedule keeps the creator’s grant, capped by their role now', () => {
		// The creator was a deployer: an apiKey-shaped principal with their grant at create.
		const stored = JSON.parse(opened.sqlite.query<{ run_as_json: string }, []>("SELECT run_as_json FROM cron_schedules WHERE name = 'nightly'").get()!.run_as_json);
		expect(stored).toMatchObject({ kind: 'apiKey', userId: 'user_2', orgId: 'org_1', role: 'deployer' });
		expect(stored.permissions).toContain('broker:update');
		// A grant without the target permission makes runs fail with the reason, not run.
		opened.sqlite.run("UPDATE cron_schedules SET run_as_json = ? WHERE name = 'nightly'", [
			JSON.stringify({ ...stored, permissions: stored.permissions.filter((item: string) => item !== 'broker:update') }),
		]);
		const run = core.cron.run(deployer, 'nightly');
		expect(core.cron.getRun(deployer, run.id).status).toBe('failed');
		expect(core.cron.getRun(deployer, run.id).error).toMatch(/can no longer do this: .*broker:update/);
		opened.sqlite.run("UPDATE cron_schedules SET run_as_json = ? WHERE name = 'nightly'", [JSON.stringify(stored)]);
		// Choosing a service account needs to be able to see it.
		expect(() => core.cron.update(deployer, 'nightly', { runAs: { serviceAccount: 'sa_missing' } })).toThrow(/serviceAccount:read/);
		expect(() => core.cron.update(admin, 'nightly', { runAs: { serviceAccount: 'sa_missing' } })).toThrow(/not found/i);
	});

	test('pausing needs only cron:update; resuming needs the target permission too', () => {
		const custom = buildPrincipal({ kind: 'apiKey', userId: 'user_2', orgId: 'org_1', role: 'deployer', granted: ['cron:read', 'cron:update'] });
		expect(core.cron.setEnabled(custom, 'nightly', false).enabled).toBe(false);
		expect(() => core.cron.setEnabled(custom, 'nightly', true)).toThrow(/broker:update/);
		expect(core.cron.setEnabled(deployer, 'nightly', true).enabled).toBe(true);
	});

	test('overview lists cron schedules beside backups', () => {
		const items = core.cron.overview(deployer);
		expect(items.some((item) => item.kind === 'cron' && item.name === 'nightly')).toBe(true);
		expect(items.some((item) => item.kind === 'database-backup' && item.name === 'app-db')).toBe(true);
	});

	test('metrics and failing', () => {
		const metrics = core.cron.metrics('org_1');
		expect(metrics.find((item) => item.name === 'nightly')).toMatchObject({ targetType: 'queue', enabled: true });
		expect(core.cron.failing(1).some((item) => item.name === 'db-call')).toBe(true);
	});

	test('/metrics/cron renders one series family per schedule', async () => {
		const { MetricsExporter } = await import('./metrics-export.ts');
		const text = await core.metricsExport.render(admin, MetricsExporter.scopeFromPath(['cron']));
		expect(text).toContain('yoal_cron_consecutive_failures{schedule="db-call",target="database"} 1');
		expect(text).toContain('yoal_cron_enabled{schedule="nightly",target="queue"} 1');
		const one = await core.metricsExport.render(admin, MetricsExporter.scopeFromPath(['cron', 'nightly']));
		expect(one).not.toContain('db-call');
		await expect(core.metricsExport.render(admin, MetricsExporter.scopeFromPath(['cron', 'nope']))).rejects.toMatchObject({ status: 404 });
	});

	test('the cron_failing system alert fires at the threshold', async () => {
		core.ctx.policies.update(admin, { cronFailingAlertRuns: 1 });
		const report = await core.maintenance.run();
		const id = opened.sqlite.query<{ id: string }, []>("SELECT id FROM cron_schedules WHERE name = 'db-call'").get()!.id;
		expect(report.alertsFired).toContain(`cron_failing:${id}`);
		core.ctx.policies.update(admin, { cronFailingAlertRuns: 3 });
	});

	test('sweep trims history and fails runs nobody started', () => {
		for (let index = 0; index < 120; index += 1) core.cron.test(deployer, 'probe');
		clock += 20 * minute;
		const swept = core.cron.sweep(clock);
		expect(swept.removed).toBeGreaterThan(0);
		expect(opened.sqlite.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM cron_runs WHERE schedule_name = 'probe' AND status NOT IN ('queued','running')").get()!.n).toBeLessThanOrEqual(100);
	});
});
