import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { FeatureFlags } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { MemoryObjectStore } from './object-store/memory.ts';
import { CONTROL_LEASE_KEY } from './ha-lease.ts';
import { CONTROL_EPOCH_FILE } from './control-plane-service.ts';
import { controlConfigDigest, masterKeyFingerprint } from './control-enrolment.ts';
import { readPlatformEnv, recordPlatformEnv, type PlatformEnvChange } from './platform-env-sync.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-control-service-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function flags(control: boolean): FeatureFlags {
	return new Proxy({} as FeatureFlags, {
		get: (_target, property) => (property === 'CONTROL_STANDBY' ? control : false),
	});
}

function open(options: {
	control: boolean;
	role?: 'primary' | 'standby';
	objectStore?: MemoryObjectStore;
	dataDir?: string;
	platformEnvApply?: (change: PlatformEnvChange) => void;
	controlPromote?: (request: { nodeId: string; epoch: number }) => boolean | void;
}): Core {
	const opened = createDb({ path: ':memory:' });
	return createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.16.3',
		config: {
			dataDir: options.dataDir ?? join(dir, options.control ? (options.role ?? 'primary') : 'off'),
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: options.objectStore ?? new MemoryObjectStore({ now: () => Date.now() }),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.16.3',
			controlNodeId: 'nod_a',
			...(options.role ? { controlRole: options.role } : {}),
			features: flags(options.control),
			...(options.platformEnvApply ? { platformEnvApply: options.platformEnvApply } : {}),
			...(options.controlPromote ? { controlPromote: options.controlPromote } : {}),
			now: () => Date.now(),
		},
	});
}

describe('ControlPlaneService (W9-SPEC §4)', () => {
	test('the durable epoch never goes backwards: a fresh primary starts above the file and the file keeps the max', async () => {
		const store = new MemoryObjectStore();
		const dataDir = join(dir, 'epoch-floor');
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(join(dataDir, CONTROL_EPOCH_FILE), `${JSON.stringify({ epoch: 5 })}\n`);
		const core = open({ control: true, role: 'primary', objectStore: store, dataDir });
		await core.controlPlane.start();
		core.controlPlane.stop();
		const lease = await store.readVersioned(CONTROL_LEASE_KEY);
		expect(JSON.parse(lease.body ?? '{}').epoch).toBeGreaterThanOrEqual(6);
		expect(JSON.parse(readFileSync(join(dataDir, CONTROL_EPOCH_FILE), 'utf8')).epoch).toBeGreaterThanOrEqual(6);
	});

	test('a restarted primary does not apply its own older settings record before it takes the lease back', async () => {
		const applied: PlatformEnvChange[] = [];
		const core = open({ control: true, role: 'primary', dataDir: join(dir, 'env-own'), platformEnvApply: (change) => applied.push(change) });
		// The record this host wrote before the restart names a setting its new yoal.env no longer has.
		recordPlatformEnv(core.ctx, { ...process.env, YOAL_FEATURE_SLO_OBJECTS: '1' }, 'nod_a');
		await core.controlPlane.start();
		core.controlPlane.stop();
		expect(applied).toEqual([]);
	});

	test('a standby still applies the record another node wrote', async () => {
		const applied: PlatformEnvChange[] = [];
		const core = open({ control: true, role: 'standby', dataDir: join(dir, 'env-peer'), platformEnvApply: (change) => applied.push(change) });
		recordPlatformEnv(core.ctx, { ...process.env, YOAL_FEATURE_SLO_OBJECTS: '1' }, 'nod_b');
		await core.controlPlane.start();
		core.controlPlane.stop();
		expect(applied.map((change) => change.set)).toEqual([{ YOAL_FEATURE_SLO_OBJECTS: '1' }]);
	});

	test('settings: a primary records its own settings at start and never applies a record another node wrote (D304)', async () => {
		const applied: PlatformEnvChange[] = [];
		const core = open({ control: true, role: 'primary', dataDir: join(dir, 'env-revert'), platformEnvApply: (change) => applied.push(change) });
		// A peer (an earlier primary) recorded different settings; this host was changed since.
		recordPlatformEnv(core.ctx, { ...process.env, YOAL_FEATURE_SLO_OBJECTS: '1' }, 'nod_b');
		await core.controlPlane.start();
		core.controlPlane.stop();
		expect(core.controlPlane.mayActAsPrimary()).toBe(true);
		expect(applied).toEqual([]);
		// This primary's record replaced the peer's.
		expect(readPlatformEnv(core.ctx)?.nodeId).toBe('nod_a');
	});

	test('a lease tick in flight is joined, never overlapped', async () => {
		const store = new MemoryObjectStore();
		const core = open({ control: true, role: 'primary', objectStore: store, dataDir: join(dir, 'tick-guard') });
		await core.controlPlane.start();
		core.controlPlane.stop();
		const original = store.readVersioned.bind(store);
		let reads = 0;
		store.readVersioned = async (key: string) => {
			reads++;
			await Bun.sleep(20);
			return original(key);
		};
		await core.controlPlane.tick();
		const single = reads;
		expect(single).toBeGreaterThan(0);
		reads = 0;
		const first = core.controlPlane.tick();
		const second = core.controlPlane.tick();
		expect(second).toBe(first);
		await Promise.all([first, second]);
		expect(reads).toBe(single);
	});
});

describe('A standby finishes its own promotion (H40, D303)', () => {
	/** An enrolled standby host: enrolment record, current replica, the peer's released lease. */
	async function standbyHost(name: string, options: { released?: boolean } = {}) {
		const store = new MemoryObjectStore();
		const dataDir = join(dir, name);
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(
			join(dataDir, 'ha-control-enrolment.json'),
			JSON.stringify({
				version: 1,
				nodeId: 'nod_a',
				primaryNodeId: 'nod_b',
				masterKeyFingerprint: masterKeyFingerprint(new Uint8Array(32).fill(7)),
				configDigest: controlConfigDigest(process.env),
				replica: { restored: true, lagSeconds: 0, position: 'ltx:1' },
				enrolledAt: new Date().toISOString(),
			}),
		);
		writeFileSync(join(dataDir, 'ha-control-replica.json'), JSON.stringify({ restored: true, lagSeconds: 0, position: 'ltx:1' }));
		const created = await store.writeConditional(
			CONTROL_LEASE_KEY,
			JSON.stringify({ epoch: 3, holderNodeId: 'nod_b', expiresAt: Date.now() + 30_000, ...(options.released !== false ? { released: true } : {}) }),
			{ ifNoneMatch: '*' },
		);
		expect(created.status).toBe(200);
		return { store, dataDir };
	}

	test('the standby process asks the root helper exactly once, and only after it is primary', async () => {
		const { store, dataDir } = await standbyHost('promote-once');
		const requests: Array<{ nodeId: string; epoch: number }> = [];
		const core = open({ control: true, role: 'standby', objectStore: store, dataDir, controlPromote: (request) => void requests.push(request) });
		await core.controlPlane.start();
		core.controlPlane.stop();
		// The first step only joins and follows: no promotion yet.
		expect(core.controlPlane.snapshot()?.role).toBe('standby');
		expect(requests).toEqual([]);
		await core.controlPlane.tick();
		expect(core.controlPlane.snapshot()?.role).toBe('primary');
		expect(requests).toEqual([{ nodeId: 'nod_a', epoch: 4 }]);
		await core.controlPlane.tick();
		await core.controlPlane.tick();
		expect(requests).toHaveLength(1);
		// Holding the lease, the read-only process still serves nothing as primary until it restarts.
		expect(core.controlPlane.mayActAsPrimary()).toBe(false);
		expect(core.controlPlane.mayRenewRunLease()).toBe(false);
		expect(core.controlPlane.agentGate()?.headers['x-yoal-role']).toBe('promoting');
		expect(core.controlPlane.writeGate('POST', '/api/v1/projects')?.status).toBe(503);
		expect(core.controlPlane.writeGate('GET', '/api/v1/projects')).toBeNull();
		expect(core.controlPlane.readyz()?.body.role).toBe('promoting');
		// It never wrote its (followed) database.
		expect(core.ctx.sqlite.query<{ n: number }, []>('SELECT count(*) AS n FROM control_state').get()?.n).toBe(0);
		// The epoch was persisted before the role changed.
		expect(JSON.parse(readFileSync(join(dataDir, CONTROL_EPOCH_FILE), 'utf8')).epoch).toBe(4);
	});

	test('a request that could not be queued is asked again on the next tick', async () => {
		const { store, dataDir } = await standbyHost('promote-retry');
		let calls = 0;
		const core = open({ control: true, role: 'standby', objectStore: store, dataDir, controlPromote: () => ++calls > 1 });
		await core.controlPlane.start();
		core.controlPlane.stop();
		await core.controlPlane.tick();
		expect(calls).toBe(1);
		await core.controlPlane.tick();
		expect(calls).toBe(2);
		await core.controlPlane.tick();
		expect(calls).toBe(2);
	});

	test('a standby that never wins the lease never asks', async () => {
		const { store, dataDir } = await standbyHost('promote-never', { released: false });
		const requests: unknown[] = [];
		const core = open({ control: true, role: 'standby', objectStore: store, dataDir, controlPromote: (request) => void requests.push(request) });
		await core.controlPlane.start();
		core.controlPlane.stop();
		await core.controlPlane.tick();
		expect(core.controlPlane.snapshot()?.role).toBe('standby');
		expect(requests).toEqual([]);
	});

	test('the restarted primary resumes the lease it holds at the same epoch, even with a stale replica status', async () => {
		const { store, dataDir } = await standbyHost('promote-resume');
		const standby = open({ control: true, role: 'standby', objectStore: store, dataDir, controlPromote: () => true });
		await standby.controlPlane.start();
		standby.controlPlane.stop();
		await standby.controlPlane.tick();
		expect(standby.controlPlane.snapshot()?.role).toBe('primary');
		// The follower is stopped: its last status no longer moves, and may say it was behind.
		writeFileSync(join(dataDir, 'ha-control-replica.json'), JSON.stringify({ restored: true, lagSeconds: 30, position: 'ltx:1' }));

		// The root helper set YOAL_CONTROL_ROLE=primary and restarted: a read-write process.
		const primary = open({ control: true, role: 'primary', objectStore: store, dataDir });
		await primary.controlPlane.start();
		primary.controlPlane.stop();
		const snapshot = primary.controlPlane.snapshot();
		expect(snapshot?.role).toBe('primary');
		expect(snapshot?.epoch).toBe(4);
		expect(primary.controlPlane.mayActAsPrimary()).toBe(true);
		expect(primary.controlPlane.agentGate()).toBeNull();
		expect(JSON.parse((await store.readVersioned(CONTROL_LEASE_KEY)).body ?? '{}')).toMatchObject({
			epoch: 4,
			holderNodeId: 'nod_a',
		});
		await primary.controlPlane.tick();
		expect(primary.controlPlane.snapshot()?.role).toBe('primary');
		expect(primary.controlPlane.snapshot()?.epoch).toBe(4);
	});

	test('an expired lease is not resumed: the restarted node follows and needs a fresh takeover', async () => {
		const { store, dataDir } = await standbyHost('promote-expired');
		// The object names this node, but its term ran out before the restart came up.
		const current = await store.readVersioned(CONTROL_LEASE_KEY);
		await store.writeConditional(
			CONTROL_LEASE_KEY,
			JSON.stringify({ epoch: 4, holderNodeId: 'nod_a', expiresAt: Date.now() - 1_000 }),
			{ ifMatch: current.etag! },
		);
		writeFileSync(join(dataDir, CONTROL_EPOCH_FILE), `${JSON.stringify({ epoch: 4 })}\n`);
		const primary = open({ control: true, role: 'primary', objectStore: store, dataDir });
		await primary.controlPlane.start();
		primary.controlPlane.stop();
		expect(primary.controlPlane.snapshot()?.role).not.toBe('primary');
		expect(primary.controlPlane.mayActAsPrimary()).toBe(false);
	});
});
