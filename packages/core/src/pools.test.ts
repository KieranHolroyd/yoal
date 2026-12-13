import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, disks } from '@yoal/db';
import { DEFAULT_FEATURES, nodeCapabilities, poolCreateSchema, poolUpdateSchema, type Heartbeat } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const dir = mkdtempSync(join(tmpdir(), 'yoal-pools-'));
const opened = createDb({ path: ':memory:' });
const clock = { now: Date.parse('2026-12-13T10:00:00Z') };
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock.now,
		features: { ...DEFAULT_FEATURES, DISK_POOLS: true },
	},
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

/** The pool's activities, oldest first. */
const poolActivities = () =>
	opened.sqlite
		.query<{ source_id: string; status: string; message: string | null; error: string | null; progress_done: number | null; progress_total: number | null }, []>(
			"SELECT source_id, status, message, error, progress_done, progress_total FROM activities WHERE source = 'pool' ORDER BY created_at, rowid",
		)
		.all();

describe('disk pool activities (D315)', () => {
	test('creating, speed-testing and removing a pool are activities that follow the node', () => {
		const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'alpha').token, name: 'alpha' });
		const heartbeat: Heartbeat = {
			nodeId: node.nodeId,
			agentVersion: '0.1.0',
			actualStateVersion: core.nodes.stateVersion(),
			status: 'online',
			caddyOk: true,
			releases: [],
			capabilities: [...nodeCapabilities],
			nodeCertificate: { certPem: 'pem', fingerprint: 'a'.repeat(64), expiresAt: new Date(clock.now + 86_400_000).toISOString() },
		};
		core.nodes.heartbeat(node.token, heartbeat);
		core.ctx.db
			.insert(disks)
			.values({ id: 'vol_a', nodeId: node.nodeId, name: 'data', sourceKey: 'uuid:a', mountPath: '/mnt/data', fsType: 'ext4', status: 'ready', createdBy: 'user_1' })
			.run();

		const pool = core.pools.create(owner, poolCreateSchema.parse({ name: 'tank', members: [{ nodeId: node.nodeId, role: 'primary', diskIds: ['vol_a'] }] }));
		expect(poolActivities()).toEqual([
			{ source_id: `create:${pool.id}`, status: 'running', message: 'Starting on alpha…', error: null, progress_done: 0, progress_total: 1 },
		]);

		// The daemon reports it runs this generation: the pool is ready and the activity done.
		core.pools.applyStatus(node.nodeId, [{ poolId: pool.id, generation: 1, state: 'running', mounted: false }]);
		expect(poolActivities()[0]).toMatchObject({ status: 'succeeded', message: 'tank is running on every member.', progress_done: 1 });

		core.pools.bench(owner, pool.id, { kind: 'disk' });
		const [task] = core.pools.benchTasksForNode(node.nodeId);
		expect(poolActivities()[1]).toMatchObject({ source_id: task!.id, status: 'queued' });
		core.pools.applyBenchResults(node.nodeId, [{ taskId: task!.id, status: 'running' }]);
		expect(poolActivities()[1]).toMatchObject({ status: 'running', message: 'Measuring…' });
		core.pools.applyBenchResults(node.nodeId, [
			{ taskId: task!.id, status: 'succeeded', seqWriteMBps: 812.4, seqReadMBps: 1490, randReadIops: 52000, flushP50Ms: 0.4, flushP99Ms: 2.25 },
		]);
		expect(poolActivities()[1]).toMatchObject({
			status: 'succeeded',
			message: 'Write 812 MB/s · read 1490 MB/s · 52000 IOPS · flush p99 2.3 ms',
		});

		// A test the node never finishes fails when it expires.
		core.pools.bench(owner, pool.id, { kind: 'disk' });
		clock.now += 11 * 60_000;
		core.pools.benchTasksForNode(node.nodeId);
		expect(poolActivities()[2]).toMatchObject({ status: 'failed', error: 'The node did not finish the test in time.' });

		core.pools.remove(owner, pool.id);
		expect(poolActivities()[3]).toMatchObject({ source_id: `remove:${pool.id}`, status: 'succeeded' });
	});

	test('an update, a drain and a stalled restart are activities too', () => {
		const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'beta').token, name: 'beta' });
		core.nodes.heartbeat(node.token, {
			nodeId: node.nodeId,
			agentVersion: '0.1.0',
			actualStateVersion: core.nodes.stateVersion(),
			status: 'online',
			caddyOk: true,
			releases: [],
			capabilities: [...nodeCapabilities],
			nodeCertificate: { certPem: 'pem', fingerprint: 'b'.repeat(64), expiresAt: new Date(clock.now + 86_400_000).toISOString() },
		});
		core.ctx.db
			.insert(disks)
			.values([
				{ id: 'vol_b1', nodeId: node.nodeId, name: 'fast', sourceKey: 'uuid:b1', mountPath: '/mnt/fast', fsType: 'ext4', status: 'ready', createdBy: 'user_1' },
				{ id: 'vol_b2', nodeId: node.nodeId, name: 'slow', sourceKey: 'uuid:b2', mountPath: '/mnt/slow', fsType: 'ext4', status: 'ready', createdBy: 'user_1' },
			])
			.run();
		const pool = core.pools.create(owner, poolCreateSchema.parse({ name: 'vat', members: [{ nodeId: node.nodeId, role: 'primary', diskIds: ['vol_b1', 'vol_b2'] }] }));
		const branch = (diskId: string, drain: { remainingEntries: number; remainingBytes: number; done: boolean; blocked?: string[] } | null) => ({
			diskId,
			tier: 'fast' as const,
			totalBytes: 100,
			freeBytes: 50,
			draining: drain !== null,
			drain: drain ? { blocked: [], ...drain } : null,
		});
		const report = (generation: number, branches: ReturnType<typeof branch>[] = []) =>
			core.pools.applyStatus(node.nodeId, [{ poolId: pool.id, generation, state: 'running', mounted: false, branches }]);
		report(1);
		const of = (sourceId: string) => poolActivities().find((row) => row.source_id === sourceId);
		expect(of(`create:${pool.id}`)).toMatchObject({ status: 'succeeded' });

		// Dropping a disk restarts the members on generation 2 and drains the disk.
		core.pools.update(owner, pool.id, poolUpdateSchema.parse({ members: [{ nodeId: node.nodeId, role: 'primary', diskIds: ['vol_b1'] }] }));
		expect(of(`update:${pool.id}:2`)).toMatchObject({ status: 'running', progress_done: 0, progress_total: 1 });
		expect(of(`drain:${pool.id}:vol_b2`)).toMatchObject({ status: 'running' });
		report(2, [branch('vol_b1', null), branch('vol_b2', { remainingEntries: 3, remainingBytes: 2 * 1048576, done: false })]);
		expect(of(`update:${pool.id}:2`)).toMatchObject({ status: 'succeeded', progress_done: 1 });
		expect(of(`drain:${pool.id}:vol_b2`)).toMatchObject({ status: 'running', message: '3 entries (2.0 MiB) left' });
		report(2, [branch('vol_b1', null), branch('vol_b2', { remainingEntries: 1, remainingBytes: 0, done: false, blocked: ['db.sqlite is open'] })]);
		expect(of(`drain:${pool.id}:vol_b2`)).toMatchObject({ status: 'waiting', message: '1 entry (0.0 MiB) left; waiting: db.sqlite is open' });
		report(2, [branch('vol_b1', null), branch('vol_b2', { remainingEntries: 0, remainingBytes: 0, done: true })]);
		expect(of(`drain:${pool.id}:vol_b2`)).toMatchObject({ status: 'succeeded', message: 'slow is empty and has left vat.' });
		// The drain bumped the generation to 3; the member restarts on it.
		report(3, [branch('vol_b1', null)]);

		// A settings change the member never restarts for fails after 30 minutes; the pool is untouched.
		core.pools.update(owner, pool.id, poolUpdateSchema.parse({ minFreeGb: 7 }));
		expect(of(`update:${pool.id}:4`)).toMatchObject({ status: 'running' });
		clock.now += 20 * 60_000;
		core.pools.alerts(clock.now);
		expect(of(`update:${pool.id}:4`)).toMatchObject({ status: 'running' });
		clock.now += 11 * 60_000;
		const stateBefore = core.pools.get(owner, pool.id).state;
		core.pools.alerts(clock.now);
		expect(of(`update:${pool.id}:4`)).toMatchObject({ status: 'failed', error: 'Not every member started generation 4 within 30 min: beta.', progress_done: 0 });
		expect(core.pools.get(owner, pool.id).state).toBe(stateBefore);
	});
});
