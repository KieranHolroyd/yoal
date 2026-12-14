import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { lostCommitsFrom } from './database-failover-policy-service.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

/**
 * Arming, disarming and drills (W11-SPEC §3/§12): every refusal is a named contract, the write is
 * audited, and a drill records a real promotion measurement instead of a fake pass.
 */
const dir = mkdtempSync(join(tmpdir(), 'yoal-w4-policy-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-11-21T10:00:00Z');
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
		now: () => clock,
		features: { ...DEFAULT_FEATURES },
	},
});
const principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const node = core.nodes.join({ token: core.nodes.createJoinToken(principal, 'data').token, name: 'data' });
opened.sqlite.run('UPDATE nodes SET capabilities_json = ?, status = ?, zone = ? WHERE id = ?', ['["db-member","db-member-self-fencing"]', 'online', 'a', node.nodeId]);
const database = core.databases.create(principal, { name: 'main', placement: node.nodeId });
const drillTarget = core.databases.create(principal, { name: 'drill-copy', placement: node.nodeId });
const extraNodes: string[] = [];
let sequence = 0;

function feature(name: keyof typeof DEFAULT_FEATURES, value: boolean): void {
	(core.ctx.config.features as Record<string, boolean>)[name] = value;
}

function reset(): void {
	opened.sqlite.run('DELETE FROM database_failover_drills');
	opened.sqlite.run('DELETE FROM database_failovers');
	opened.sqlite.run('DELETE FROM database_replicas');
	opened.sqlite.run('DELETE FROM audit_log');
	for (const id of extraNodes) opened.sqlite.run('DELETE FROM nodes WHERE id = ?', [id]);
	extraNodes.length = 0;
	opened.sqlite.run('UPDATE nodes SET capabilities_json = ?, status = ?, zone = ? WHERE id = ?', ['["db-member","db-member-self-fencing"]', 'online', 'a', node.nodeId]);
	for (const id of [database.id, drillTarget.id])
		opened.sqlite.run(
			`UPDATE databases SET engine_name = 'postgres', durability = 'async', durability_effective = 'async',
			 accept_data_loss = 0, failover_mode = 'manual', sync_state = 'steady', last_failover_drill_at = NULL,
			 failover_evidence_json = '{}', auto_armed_at = NULL, sync_lease_etag = NULL, sync_lease_expires_at = NULL
			 WHERE id = ?`,
			[id],
		);
	(core.ctx as { arbiter: unknown }).arbiter = null;
	feature('DB_AUTO_PROMOTE', false);
	feature('SYNC_REPLICA', false);
	clock = Date.parse('2026-11-21T10:00:00Z');
}

function addDataNode(zone = 'a'): string {
	const joined = core.nodes.join({ token: core.nodes.createJoinToken(principal, `data-${++sequence}`).token, name: `data-${sequence}` });
	opened.sqlite.run('UPDATE nodes SET zone = ?, status = ?, capabilities_json = ? WHERE id = ?', [
		zone,
		'online',
		'["db-member","database-replicas","db-member-self-fencing"]',
		joined.nodeId,
	]);
	extraNodes.push(joined.nodeId);
	return joined.nodeId;
}

function addReplica(nodeId: string, status = 'streaming', replayLsn = '0/100'): string {
	const id = `dbr_${++sequence}`;
	opened.sqlite.run(
		`INSERT INTO database_replicas (id, database_id, node_id, status, slot, primary_generation, replay_lsn, reported_at, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, 0, ?, ?, 1, 1)`,
		[id, database.id, nodeId, status, `slot_${sequence}`, replayLsn, clock],
	);
	return id;
}

function addDrill(
	overrides: Partial<{ status: string; durability: 'async' | 'sync'; finishedAt: number | null; timeToWritableMs: number | null; lostCommits: number | null; arbiterTested: number }> = {},
): string {
	const id = `drl_${++sequence}`;
	const drill = {
		status: 'passed',
		durability: 'async',
		finishedAt: clock,
		timeToWritableMs: 21_000,
		lostCommits: 0,
		arbiterTested: 1,
		...overrides,
	};
	opened.sqlite.run(
		`INSERT INTO database_failover_drills
		 (id, database_id, drill_database_id, status, durability, started_at, finished_at, time_to_writable_ms,
		  lost_commits, generation, arbiter_tested, arbiter_tested_at, created_by, created_at)
		 VALUES (?, ?, 'db_disposable', ?, ?, ?, ?, ?, ?, 0, ?, ?, 'user_1', 1)`,
		[id, database.id, drill.status, drill.durability, clock - 1_000, drill.finishedAt, drill.timeToWritableMs, drill.lostCommits, drill.arbiterTested, drill.arbiterTested === 1 ? clock : null],
	);
	return id;
}

function eligibleAsync(): void {
	addDataNode('a');
	addDataNode('b');
	addReplica(extraNodes[0]!, 'streaming');
	opened.sqlite.run("UPDATE databases SET durability = 'async', durability_effective = 'async' WHERE id = ?", [database.id]);
	addDrill();
	feature('DB_AUTO_PROMOTE', true);
}

function auditActions(): string[] {
	return opened.sqlite
		.query<{ action: string }, []>('SELECT action FROM audit_log ORDER BY rowid')
		.all()
		.map((row) => row.action);
}

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('arming', () => {
	beforeEach(reset);

	test('refuses every unmet gate and names them all', async () => {
		feature('DB_AUTO_PROMOTE', true);
		await expect(core.failoverPolicies.arm(principal, 'main', { confirm: true, acceptDataLoss: true })).rejects.toMatchObject({
			code: 'conflict',
			message: expect.stringContaining('zones'),
		});
		expect(core.failoverPolicies.view(principal, 'main').failoverMode).toBe('manual');
	});

	test('an async database needs the operator acknowledgement', async () => {
		eligibleAsync();
		await expect(core.failoverPolicies.arm(principal, 'main', { confirm: true, acceptDataLoss: false })).rejects.toMatchObject({
			code: 'conflict',
			message: expect.stringContaining('acceptDataLoss'),
		});
		const armed = await core.failoverPolicies.arm(principal, 'main', { confirm: true, acceptDataLoss: true });
		expect(armed).toMatchObject({ failoverMode: 'auto', acceptDataLoss: true });
		expect(armed.armedEvidence).not.toBeNull();
		expect(auditActions()).toContain('database.failover.arm');
	});
});

// ------------------------------------------------------------------ H43 / D306: measured lost commits

describe('lost commits are measured, never assumed', () => {
	test('acknowledged minus counted, never negative, null unless both are known', () => {
		expect(lostCommitsFrom(20, 20)).toBe(0);
		expect(lostCommitsFrom(20, 18)).toBe(2);
		expect(lostCommitsFrom(20, 25)).toBe(0);
		expect(lostCommitsFrom(20, null)).toBeNull();
		expect(lostCommitsFrom(null, 20)).toBeNull();
		expect(lostCommitsFrom(20, -1)).toBeNull();
		expect(lostCommitsFrom(20.5, 20)).toBeNull();
	});
});

describe('arming reads the measured loss of a sync drill', () => {
	beforeEach(reset);

	const lossRefusal = () => core.failoverPolicies.refusals(principal, 'main').find((refusal) => refusal.code === 'drill-lost-commits');

	test('a sync drill that measured 0 lost commits passes the check', () => {
		addDrill({ durability: 'sync', lostCommits: 0 });
		expect(lossRefusal()).toBeUndefined();
	});

	test('an unmeasured or lossy sync drill still refuses', () => {
		addDrill({ durability: 'sync', lostCommits: null });
		expect(lossRefusal()?.message).toContain('did not measure');
		opened.sqlite.run('DELETE FROM database_failover_drills');
		addDrill({ durability: 'sync', lostCommits: 2 });
		expect(lossRefusal()?.message).toContain('lost acknowledged commits');
	});

	test('an async drill is not held to RPO 0', () => {
		addDrill({ durability: 'async', lostCommits: null });
		expect(lossRefusal()).toBeUndefined();
	});
});

describe('a drill probes, promotes, then counts', () => {
	type Promote = typeof core.ctx.databaseReplicas.promote;
	let promotions: Parameters<Promote>[] = [];
	let arbiterLease: { generation: number; holder: string } | null = null;
	let replicaNode = '';

	const fakeArbiter = {
		async readVersioned() {
			if (!arbiterLease) return { status: 404, body: null, etag: null, serverDate: null };
			const body = JSON.stringify({
				generation: arbiterLease.generation,
				holderNodeId: arbiterLease.holder,
				expiresAt: new Date(clock + 15_000).toISOString(),
				sync: [],
				syncState: 'steady',
				durability: 'sync',
			});
			return { status: 200, body, etag: '"e1"', serverDate: null };
		},
		async writeConditional() {
			return { status: 200, etag: '"e2"' };
		},
	};

	function probeCapable(nodeId: string, capable = true): void {
		const capabilities = ['db-member', 'db-member-self-fencing', 'database-replicas', 'node-tasks', ...(capable ? ['db-drill-probe'] : [])];
		opened.sqlite.run('UPDATE nodes SET capabilities_json = ? WHERE id = ?', [JSON.stringify(capabilities), nodeId]);
	}

	function setUp(durability: 'async' | 'sync', capable = true): void {
		reset();
		opened.sqlite.run('DELETE FROM node_tasks');
		feature('SYNC_REPLICA', true);
		(core.ctx as { arbiter: unknown }).arbiter = fakeArbiter;
		arbiterLease = null;
		replicaNode = addDataNode('b');
		probeCapable(node.nodeId, capable);
		probeCapable(replicaNode, capable);
		opened.sqlite.run('UPDATE databases SET node_id = ?, primary_generation = 0, durability = ?, durability_effective = ?, sync_lease_expires_at = ? WHERE id = ?', [
			node.nodeId,
			durability,
			durability,
			clock + 15_000,
			drillTarget.id,
		]);
		opened.sqlite.run(
			`INSERT INTO database_replicas (id, database_id, node_id, status, slot, primary_generation, replay_lsn, reported_at, created_at, updated_at)
			 VALUES ('dbr_drill', ?, ?, 'streaming', 'slot_drill', 0, '0/100', ?, 1, 1)`,
			[drillTarget.id, replicaNode, clock],
		);
		promotions = [];
		(core.ctx.databaseReplicas as { promote: Promote }).promote = (async (...args: Parameters<Promote>) => {
			promotions.push(args);
			return { id: 'dbf_drill' } as Awaited<ReturnType<Promote>>;
		}) as Promote;
	}

	function restore(): void {
		delete (core.ctx.databaseReplicas as { promote?: Promote }).promote;
	}

	function drillRow(id: string) {
		return opened.sqlite
			.query<{ status: string; lost_commits: number | null; time_to_writable_ms: number | null; evidence_json: string; message: string | null; arbiter_tested: number }, [string]>(
				'SELECT status, lost_commits, time_to_writable_ms, evidence_json, message, arbiter_tested FROM database_failover_drills WHERE id = ?',
			)
			.get(id)!;
	}

	const evidenceOf = (id: string) => JSON.parse(drillRow(id).evidence_json) as Record<string, any>;

	function answer(nodeId: string, result: Record<string, unknown> | { taskError: string }): string {
		const lease = core.nodeTasks.lease(nodeId);
		expect(lease.tasks).toHaveLength(1);
		const task = lease.tasks[0]!;
		expect(task.kind).toBe('database.drillProbe');
		// D306: the probe and the count only ever target the disposable drill database.
		expect(task.targetId).toBe(drillTarget.id);
		if ('taskError' in result) core.nodeTasks.complete(nodeId, { results: [{ id: task.id, ok: false, error: String(result.taskError) }] });
		else core.nodeTasks.complete(nodeId, { results: [{ id: task.id, ok: true, result }] });
		return task.id;
	}

	const written = (acknowledged = 20, error: string | null = null) => ({
		action: 'write',
		attempted: error ? acknowledged + 1 : acknowledged,
		acknowledged,
		highestAcknowledgedSeq: acknowledged === 0 ? null : acknowledged,
		counted: null,
		error,
		durationMs: 40,
	});
	const counted = (n: number) => ({ action: 'count', attempted: 0, acknowledged: 0, highestAcknowledgedSeq: null, counted: n, error: null, durationMs: 3 });

	/** Probe answered after `probeMs`, promotion writable `writableMs` after the lease write it read. */
	async function throughPromotion(durability: 'async' | 'sync', probeMs = 4_000, writableMs = 12_000): Promise<string> {
		setUp(durability);
		const drill = await core.failoverPolicies.drill(principal, 'main', { confirm: true, drillDatabaseId: 'drill-copy' });
		expect(drill.status).toBe('running');
		expect(drill.evidence).toMatchObject({ phase: 'probing', probe: { rows: 20 } });
		expect(promotions).toHaveLength(0);
		const probe = core.nodeTasks.internalGet((drill.evidence as { probe: { taskId: string } }).probe.taskId)!;
		expect(probe.input).toMatchObject({ action: 'write', drillId: drill.id, rows: 20 });
		// The lease renews while the probe runs; the clock must come from the renewal, not drill start.
		clock += probeMs;
		opened.sqlite.run('UPDATE databases SET sync_lease_expires_at = ? WHERE id = ?', [clock + 15_000, drillTarget.id]);
		answer(node.nodeId, written());
		await core.failoverPolicies.tickDrills();
		expect(promotions).toHaveLength(1);
		expect(promotions[0]![4]).toEqual({ source: 'drill', drillId: drill.id });
		expect(promotions[0]![1]).toBe('drill-copy');
		expect(evidenceOf(drill.id)).toMatchObject({ phase: 'promoting', acknowledgedCommits: 20, lastLeaseWriteAt: clock, failoverId: 'dbf_drill' });
		// The promotion re-points the database onto the replica's node and takes the lease there.
		opened.sqlite.run('UPDATE databases SET node_id = ?, primary_generation = 1 WHERE id = ?', [replicaNode, drillTarget.id]);
		arbiterLease = { generation: 1, holder: replicaNode };
		clock += writableMs;
		await core.failoverPolicies.completeDrill(drill.id, { passed: true, writableAt: clock });
		return drill.id;
	}

	test('a sync drill with every acknowledged commit on the new primary records 0 and passes', async () => {
		try {
			const id = await throughPromotion('sync');
			// Not finished yet: the count is the measurement.
			expect(drillRow(id).status).toBe('running');
			expect(evidenceOf(id)).toMatchObject({ phase: 'counting', count: { nodeId: replicaNode } });
			const countTask = core.nodeTasks.internalGet(evidenceOf(id).count.taskId)!;
			expect(countTask.input).toMatchObject({ action: 'count', drillId: id, throughSeq: 20 });
			expect(countTask.target.nodeId).toBe(replicaNode);
			answer(replicaNode, counted(20));
			await core.failoverPolicies.tickDrills();
			const row = drillRow(id);
			expect(row).toMatchObject({ status: 'passed', lost_commits: 0, arbiter_tested: 1 });
			// Time to writable is from the lease write read at promotion start: the probe's 4 s is not in it.
			expect(row.time_to_writable_ms).toBe(12_000);
			expect(evidenceOf(id)).toMatchObject({ phase: 'done', acknowledgedCommits: 20, countedCommits: 20 });
			expect(core.failoverPolicies.refusals(principal, 'main').map((refusal) => refusal.code)).not.toContain('drill-lost-commits');
			// The drill is a `drill` activity that finishes with what it measured (D315).
			expect(core.inbox.activities.forSource(principal, 'drill', id)).toMatchObject({
				status: 'succeeded',
				message: 'Passed: writable after 12.0 s, 0 lost commits.',
			});
		} finally {
			restore();
		}
	});

	test('a sync drill that lost commits fails and records how many', async () => {
		try {
			const id = await throughPromotion('sync');
			answer(replicaNode, counted(18));
			await core.failoverPolicies.tickDrills();
			expect(drillRow(id)).toMatchObject({ status: 'failed', lost_commits: 2 });
			expect(drillRow(id).message).toContain('2 lost');
			expect(core.inbox.activities.forSource(principal, 'drill', id)).toMatchObject({ status: 'failed', error: expect.stringContaining('2 lost') });
		} finally {
			restore();
		}
	});

	test('an async drill passes on its promotion and keeps the measured loss as evidence', async () => {
		try {
			const id = await throughPromotion('async');
			answer(replicaNode, counted(17));
			await core.failoverPolicies.tickDrills();
			expect(drillRow(id)).toMatchObject({ status: 'passed', lost_commits: 3 });
		} finally {
			restore();
		}
	});

	test('a failed count leaves lost commits null: the sync drill fails, never records 0', async () => {
		try {
			const id = await throughPromotion('sync');
			answer(replicaNode, { taskError: 'relation "yoal_drill_commits" does not exist' });
			await core.failoverPolicies.tickDrills();
			const row = drillRow(id);
			expect(row.status).toBe('failed');
			expect(row.lost_commits).toBeNull();
			expect(row.message).toContain('count failed');
			// The promotion itself was measured and is kept.
			expect(row.time_to_writable_ms).toBe(12_000);
		} finally {
			restore();
		}
	});

	test('a count that never answers ends the drill unmeasured', async () => {
		try {
			const id = await throughPromotion('async');
			await core.failoverPolicies.tickDrills();
			expect(drillRow(id).status).toBe('running');
			clock += 121_000;
			await core.failoverPolicies.tickDrills();
			const row = drillRow(id);
			expect(row.status).toBe('passed');
			expect(row.lost_commits).toBeNull();
			expect(row.message).toContain('did not answer');
		} finally {
			restore();
		}
	});

	test('a probe that never answers fails the drill without promoting', async () => {
		try {
			setUp('sync');
			const drill = await core.failoverPolicies.drill(principal, 'main', { confirm: true, drillDatabaseId: 'drill-copy' });
			clock += 60_000;
			await core.failoverPolicies.tickDrills();
			expect(drillRow(drill.id).status).toBe('running');
			clock += 61_000;
			await core.failoverPolicies.tickDrills();
			expect(drillRow(drill.id)).toMatchObject({ status: 'failed', lost_commits: null });
			expect(drillRow(drill.id).message).toContain('did not answer');
			expect(promotions).toHaveLength(0);
		} finally {
			restore();
		}
	});

	test('a probe that was not fully acknowledged fails the drill without promoting', async () => {
		try {
			setUp('sync');
			const drill = await core.failoverPolicies.drill(principal, 'main', { confirm: true, drillDatabaseId: 'drill-copy' });
			answer(node.nodeId, written(7, 'canceling statement due to user request'));
			await core.failoverPolicies.tickDrills();
			expect(drillRow(drill.id).status).toBe('failed');
			expect(drillRow(drill.id).message).toContain('acknowledged 7 of 20');
			expect(promotions).toHaveLength(0);
		} finally {
			restore();
		}
	});

	test('a drill whose promotion never started does not run forever', async () => {
		try {
			setUp('async');
			const drill = await core.failoverPolicies.drill(principal, 'main', { confirm: true, drillDatabaseId: 'drill-copy' });
			// As if the process stopped right after claiming the probe result.
			const evidence = { ...evidenceOf(drill.id), phase: 'promoting', phaseStartedAt: clock, acknowledgedCommits: 20 };
			opened.sqlite.run('UPDATE database_failover_drills SET evidence_json = ? WHERE id = ?', [JSON.stringify(evidence), drill.id]);
			await core.failoverPolicies.tickDrills();
			expect(drillRow(drill.id).status).toBe('running');
			clock += 121_000;
			await core.failoverPolicies.tickDrills();
			expect(drillRow(drill.id)).toMatchObject({ status: 'failed', message: expect.stringContaining('never started') });
		} finally {
			restore();
		}
	});

	test('a second drill waits for the running one', async () => {
		try {
			setUp('sync');
			await core.failoverPolicies.drill(principal, 'main', { confirm: true, drillDatabaseId: 'drill-copy' });
			await expect(core.failoverPolicies.drill(principal, 'main', { confirm: true, drillDatabaseId: 'drill-copy' })).rejects.toMatchObject({
				code: 'conflict',
			});
		} finally {
			restore();
		}
	});

	test('the proven database is never probed or promoted', async () => {
		try {
			setUp('sync');
			await expect(core.failoverPolicies.drill(principal, 'main', { confirm: true, drillDatabaseId: 'main' })).rejects.toMatchObject({
				code: 'validation',
			});
			expect(opened.sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM node_tasks').get()!.n).toBe(0);
			expect(promotions).toHaveLength(0);
		} finally {
			restore();
		}
	});

	test('older agents: the drill promotes at once and records why the loss is unmeasured', async () => {
		try {
			setUp('sync', false);
			const drill = await core.failoverPolicies.drill(principal, 'main', { confirm: true, drillDatabaseId: 'drill-copy' });
			expect(promotions).toHaveLength(1);
			expect(drill.evidence).toMatchObject({ phase: 'promoting', probe: { skipped: expect.stringContaining('failover drill probes') } });
			opened.sqlite.run('UPDATE databases SET node_id = ?, primary_generation = 1 WHERE id = ?', [replicaNode, drillTarget.id]);
			clock += 9_000;
			await core.failoverPolicies.completeDrill(drill.id, { passed: true, writableAt: clock });
			const row = drillRow(drill.id);
			expect(row.lost_commits).toBeNull();
			expect(row.time_to_writable_ms).toBe(9_000);
			// I13: a passed sync drill must record exactly 0, so an unmeasured one does not pass.
			expect(row.status).toBe('failed');
			expect(row.message).toContain('not measured');
		} finally {
			restore();
		}
	});
});
