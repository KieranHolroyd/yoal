import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, databaseReplicas, databases } from '@yoal/db';
import { DEFAULT_FEATURES, DB_MEMBER_SELF_FENCING_CAPABILITY, nodeCapabilities, type FailoverPlan } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { MemoryConditionalStore } from './ha-lease.ts';
import { ObjectStoreDatabaseLeaseStore } from './database-sync.ts';
import {
	FAILOVER_LEASE_KEY,
	FailoverService,
	type FailoverFence,
	type FailoverHandlerStage,
	type FailoverStageOutcome,
} from './failover-service.ts';

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const T0 = Date.parse('2026-11-07T12:00:00Z');
const principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

interface Harness {
	core: Core;
	sqlite: ReturnType<typeof createDb>['sqlite'];
	clock: { now: number };
	node: Record<'edge' | 'w1' | 'w2' | 'w3' | 'w4', string>;
	advance(ms: number): void;
	/** Every node but `silent` heartbeats now. */
	heartbeat(...silent: string[]): void;
	app(slug: string, replicas: number, nodes: string[]): Promise<string[]>;
	copies(): Array<{ id: string; nodeId: string; status: string; replicaIndex: number; workloadId: string }>;
	events(kind?: string): Array<{ status: string; stage: string; subject_id: string; to_node_id: string | null; reason: string; epoch: number }>;
}

function harness(workers = ['w1', 'w2', 'w3', 'w4'], failover: Record<string, unknown> = { enabled: true }): Harness {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-failover-'));
	dirs.push(dir);
	const opened = createDb({ path: ':memory:' });
	const clock = { now: T0 };
	const core = createCore({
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
			features: { ...DEFAULT_FEATURES, MULTI_NODE_REPLICAS: true, SERVICE_ENDPOINTS: false },
		},
	});
	const node: Record<string, string> = {};
	for (const name of ['edge', ...workers]) {
		core.nodes.join({ token: core.nodes.createJoinToken(principal, name).token, name });
		node[name] = opened.sqlite.query<{ id: string }, [string]>('SELECT id FROM nodes WHERE name = ?').get(name)!.id;
	}
	// The edge here only terminates ingress: with the `compute` role it would be a (last-choice)
	// target for a copy, and these tests are about the workers.
	opened.sqlite.run('UPDATE nodes SET roles_json = ? WHERE id = ?', [JSON.stringify(['ingress', 'control']), node.edge!]);
	core.cluster.update(principal, { failover });
	const h: Harness = {
		core,
		sqlite: opened.sqlite,
		clock,
		node: node as Harness['node'],
		advance: (ms) => {
			clock.now += ms;
		},
		heartbeat: (...silent) => {
			for (const [name, id] of Object.entries(node))
				if (!silent.includes(name))
					opened.sqlite.run("UPDATE nodes SET last_heartbeat_at = ?, status = CASE status WHEN 'draining' THEN 'draining' ELSE 'online' END WHERE id = ?", [clock.now, id]);
		},
		app: async (slug, replicas, nodes) => {
			const project = await core.projects.create(principal, {
				name: slug,
				slug,
				runtime: 'process',
				placement: 'auto',
				productionAccess: 'public',
				previewAccess: 'platform',
			});
			const row = core.projects.requireRow(principal, project.slug);
			const resolved = core.workloads.plan(principal, row, { replicas, ingress: 'http' });
			core.workloads.record(row, `dep_${slug}`, resolved);
			const ids = opened.sqlite
				.query<{ id: string }, [string]>(
					'SELECT r.id FROM workload_replicas r JOIN workloads w ON w.id = r.workload_id WHERE w.project_id = ? ORDER BY r.replica_index',
				)
				.all(row.id)
				.map((copy) => copy.id);
			ids.forEach((id, index) =>
				opened.sqlite.run("UPDATE workload_replicas SET node_id = ?, status = 'running' WHERE id = ?", [node[nodes[index]!]!, id]),
			);
			return ids;
		},
		copies: () =>
			opened.sqlite
				.query<{ id: string; nodeId: string; status: string; replicaIndex: number; workloadId: string }, []>(
					'SELECT id, node_id AS nodeId, status, replica_index AS replicaIndex, workload_id AS workloadId FROM workload_replicas',
				)
				.all(),
		events: (kind) =>
			opened.sqlite
				.query<{ status: string; stage: string; subject_id: string; to_node_id: string | null; reason: string; epoch: number }, []>(
					`SELECT status, stage, subject_id, to_node_id, reason, epoch FROM failover_events ${kind ? `WHERE kind = '${kind}'` : ''} ORDER BY detected_at, rowid`,
				)
				.all(),
	};
	h.heartbeat();
	return h;
}

const nodeOf = (h: Harness, copyId: string) => h.copies().find((copy) => copy.id === copyId)!.nodeId;

describe('failover controller lease', () => {
	test('one controller holds the lease; another takes over only after the TTL, at the next epoch', async () => {
		const h = harness([]);
		const a = h.core.failover;
		const b = new FailoverService(h.core.ctx, { holderId: 'standby-b' });
		expect((await a.tick()).lease).toBe('holder');
		expect((await b.tick()).lease).toBe('standby');

		// A stops ticking (crashed or paused). B waits the whole TTL (30 s by default).
		h.advance(29_000);
		expect((await b.tick()).lease).toBe('standby');
		h.advance(1_001);
		const takeover = await b.tick();
		expect(takeover).toMatchObject({ lease: 'holder', epoch: 2 });

		// A wakes up: it is deposed, records the loss and pages.
		expect((await a.tick()).lease).toBe('standby');
		const lease = h.events('lease');
		expect(lease.map((event) => event.status)).toEqual(['completed', 'completed', 'failed']);
		expect(lease.at(-1)!.reason).toContain('standby-b');
		expect(a.status(principal).lease).toMatchObject({ state: 'standby', holderId: 'standby-b', self: false, epoch: 2 });
	});
});

describe('replica re-placement', () => {
	test('copies on a lost node wait for the grace, then move once, with an audit row', async () => {
		const h = harness();
		const [first, second] = await h.app('web', 2, ['w1', 'w2']);
		await h.core.failover.tick();

		// w1 goes silent: nothing moves before `replicas.failoverGraceSeconds` (120 s).
		h.advance(119_000);
		h.heartbeat('w1');
		expect((await h.core.failover.tick()).moved).toBe(0);
		h.advance(1_000);
		h.heartbeat('w1');
		const report = await h.core.failover.tick();
		expect(report.moved).toBe(1);
		const target = nodeOf(h, first!);
		expect([h.node.w3, h.node.w4]).toContain(target);
		expect(nodeOf(h, second!)).toBe(h.node.w2);
		expect(h.events('replica')).toMatchObject([{ status: 'in-progress', stage: 'promote', to_node_id: target, epoch: 1 }]);
		const audit = h.sqlite
			.query<{ action: string; actor_type: string; args_json: string }, []>("SELECT action, actor_type, args_json FROM audit_log WHERE action = 'ha.failover'")
			.all();
		expect(audit).toHaveLength(1);
		expect(audit[0]!.actor_type).toBe('system');
		expect(JSON.parse(audit[0]!.args_json)).toMatchObject({ from: h.node.w1, to: target, epoch: 1, reason: 'failover' });

		// The move completes when the new node reports the copy running.
		h.sqlite.run("UPDATE workload_replicas SET status = 'running' WHERE id = ?", [first!]);
		h.advance(5_000);
		h.heartbeat('w1');
		expect((await h.core.failover.tick()).completed).toBe(1);
		expect(h.events('replica')).toMatchObject([{ status: 'completed', stage: 'complete' }]);
		// No automatic move back when w1 returns.
		h.advance(5_000);
		h.heartbeat();
		await h.core.failover.tick();
		expect(nodeOf(h, first!)).toBe(target);
	});
});

describe('fencing', () => {
	test('a controller that loses the lease mid-tick writes no move', async () => {
		const h = harness(['w1', 'w2', 'w3'], { enabled: true });
		const [first] = await h.app('web', 2, ['w1', 'w2']);
		await h.core.failover.tick();
		h.advance(130_000);
		h.heartbeat('w1');
		const original = h.core.workloads.planReplicaMove.bind(h.core.workloads);
		// Another control plane takes the lease between the decision and the write.
		h.core.workloads.planReplicaMove = (...args) => {
			h.sqlite.run('UPDATE settings SET value = ? WHERE key = ?', [
				JSON.stringify({ version: 99, record: { epoch: 9, holderNodeId: 'other', expiresAt: h.clock.now + 30_000 } }),
				FAILOVER_LEASE_KEY,
			]);
			return original(...args);
		};
		const report = await h.core.failover.tick();
		h.core.workloads.planReplicaMove = original;
		expect(report).toMatchObject({ lease: 'fenced', moved: 0 });
		expect(nodeOf(h, first!)).toBe(h.node.w1);
		expect(h.events('replica').every((event) => event.status === 'queued')).toBe(true);
		expect(h.sqlite.query("SELECT count(*) AS n FROM audit_log WHERE action = 'ha.failover'").get()).toEqual({ n: 0 });
	});
});

describe('database primaries', () => {
	function database(h: Harness, replicaStatus: 'streaming' | 'pending' = 'streaming') {
		h.core.ctx.db
			.insert(databases)
			.values({
				id: 'db_1',
				orgId: 'org_1',
				name: 'billing',
				engine: 'postgres',
				version: '17',
				nodeId: h.node.w1!,
				hostPort: 25432,
				memoryMb: 256,
				ownerSecret: 'x',
				monitorSecret: 'y',
				createdBy: 'user_1',
				// W11: automatic promotion is per database; the handler tests arm it explicitly.
				failoverMode: 'auto',
				durability: 'async',
				durabilityEffective: 'async',
				acceptDataLoss: true,
			})
			.run();
		h.core.ctx.db
			.insert(databaseReplicas)
			.values({ id: 'dbr_1', databaseId: 'db_1', nodeId: h.node.w2!, status: replicaStatus, replayLsn: '0/16B3740', lagBytes: 0, lagSeconds: 0.2, primaryGeneration: 3 })
			.run();
		(h.core.ctx.config.features as Record<string, boolean>).DB_AUTO_PROMOTE = true;
		// The involved members must advertise the real self-fencing capability (F1/F2).
		for (const id of [h.node.w1!, h.node.w2!])
			h.sqlite.run('UPDATE nodes SET capabilities_json = ? WHERE id = ?', [
				JSON.stringify([...nodeCapabilities, DB_MEMBER_SELF_FENCING_CAPABILITY]),
				id,
			]);
	}

	test('a registered handler runs fence, promote, repoint and heal under the lease', async () => {
		const h = harness(['w1', 'w2'], { enabled: true });
		database(h);
		// The lease gate is tested separately; this test owns the stage machine.
		(h.core.ctx.databaseMembers as unknown as { automaticPromotionRefusal: () => Promise<null> }).automaticPromotionRefusal = async () => null;
		const calls: Array<{ stage: FailoverHandlerStage; plan: FailoverPlan; epoch: number }> = [];
		let waitOnce = true;
		const unregister = h.core.failover.registerDatabaseHandler({
			run(stage, plan, fence: FailoverFence): FailoverStageOutcome {
				expect(fence.holds()).toBe(true);
				calls.push({ stage, plan, epoch: fence.epoch });
				if (stage === 'promote' && waitOnce) {
					waitOnce = false;
					return { status: 'waiting', message: 'pg_ctl promote running' };
				}
				return { status: 'done' };
			},
		});
		h.advance(120_000);
		h.heartbeat('w1');
		const first = await h.core.failover.tick();
		expect(first.databases).toMatchObject({ started: 1, advanced: 1 });
		expect(h.events('database')).toMatchObject([{ status: 'in-progress', stage: 'fence' }]);
		h.advance(5_000);
		h.heartbeat('w1');
		await h.core.failover.tick();
		expect(h.events('database')).toMatchObject([{ status: 'completed', stage: 'complete' }]);
		expect(calls.map((call) => call.stage)).toEqual(['fence', 'promote', 'promote', 'repoint', 'heal']);
		expect(calls[0]!.plan).toMatchObject({ databaseId: 'db_1', candidateNodeId: h.node.w2, generation: 4 });
		expect(h.core.failover.status(principal).databaseHandler).toBe(true);
		unregister();
		expect(h.core.failover.status(principal).databaseHandler).toBe(false);
	});

	test('automatic promotion waits for a steady lease that names the candidate and has expired', async () => {
		const h = harness(['w1', 'w2'], { enabled: true });
		database(h);
		h.core.failover.registerDatabaseHandler({ run: () => ({ status: 'done' }) });
		const store = new MemoryConditionalStore();
		(h.core.ctx as unknown as { arbiter: MemoryConditionalStore }).arbiter = store;
		const leases = new ObjectStoreDatabaseLeaseStore(store);
		await leases.compareAndSwap('db_1', null, {
			generation: 0,
			holderNodeId: h.node.w1!,
			expiresAt: new Date(h.clock.now + 300_000).toISOString(),
			sync: [],
			syncState: 'steady',
			durability: 'async',
			durabilityEffective: 'async',
			syncSetAt: null,
		});
		h.advance(120_000);
		h.heartbeat('w1');
		const first = await h.core.failover.tick();
		expect(first.databases.started).toBe(0);
		expect(h.events('database')).toMatchObject([{ status: 'blocked' }]);
		expect(h.events('database')[0]!.reason).toContain('not expired');
		const record = (await leases.read('db_1'))!;
		await leases.compareAndSwap('db_1', record.etag, {
			...record.lease,
			expiresAt: new Date(h.clock.now - 1).toISOString(),
		});
		const second = await h.core.failover.tick();
		expect(second.databases.started).toBe(1);
	});

	test('a handler that loses the lease cannot advance the stage', async () => {
		const h = harness(['w1', 'w2'], { enabled: true });
		database(h);
		(h.core.ctx.databaseMembers as unknown as { automaticPromotionRefusal: () => Promise<null> }).automaticPromotionRefusal = async () => null;
		h.core.failover.registerDatabaseHandler({
			run(): FailoverStageOutcome {
				h.sqlite.run('UPDATE settings SET value = ? WHERE key = ?', [
					JSON.stringify({ version: 99, record: { epoch: 9, holderNodeId: 'other', expiresAt: h.clock.now + 30_000 } }),
					FAILOVER_LEASE_KEY,
				]);
				return { status: 'done' };
			},
		});
		h.advance(120_000);
		h.heartbeat('w1');
		expect((await h.core.failover.tick()).lease).toBe('fenced');
		expect(h.events('database')).toMatchObject([{ status: 'in-progress', stage: 'decide' }]);
	});
});

describe('offline detection (F9)', () => {
	test('a standby control plane does not mark nodes offline', async () => {
		const h = harness(['w1'], { enabled: false });
		h.core.cluster.update(principal, { controlPlane: { leaseTtlSeconds: 60, renewSeconds: 5 } });
		await h.core.failover.tick();
		const standby = new FailoverService(h.core.ctx, { holderId: 'standby' });
		h.advance(31_000);
		h.heartbeat('w1');
		expect((await standby.tick()).lease).toBe('standby');
		expect(h.sqlite.query<{ status: string }, [string]>('SELECT status FROM nodes WHERE id = ?').get(h.node.w1)!.status).toBe('online');
	});
});
