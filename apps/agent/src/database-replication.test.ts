import { afterEach, describe, expect, test } from 'bun:test';
import { desiredStateSchema, type DatabaseReplicationSlotStatus, type DesiredState } from '@yoal/contracts';
import { DatabaseReplicationRunner } from './database-replication.ts';

const PRIMARY = 'db_0123456789abcdef0123456789abcdef';
const REPLICA = 'db_dbr_0123456789abcdef0123456789abcdef';
const SLOT = 'yoal_dbr_0123456789abcdef0123456789abcdef';
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
});

function state(extra: Partial<DesiredState> = {}): DesiredState {
	return desiredStateSchema.parse({
		version: 1,
		nodeId: 'nod_a',
		agentVersion: '0.1.0',
		generatedAt: new Date().toISOString(),
		contentDomain: 'sites.test',
		releases: [],
		routes: [],
		...extra,
	});
}

class FakeHelper {
	configured: Array<{ id: string; slots: string[]; password: string | null }> = [];
	promoted: string[] = [];
	rewinds: Array<{ replicaId: string; databaseId: string; walLogHints: boolean }> = [];
	failConfigure = false;
	failPromote = false;
	failHandover = false;
	failRewind = false;
	rewindResult: { rewound: boolean; fallback: 'rebuild' | null; reason: string | null } = {
		rewound: true,
		fallback: null,
		reason: null,
	};
	slots: DatabaseReplicationSlotStatus[] = [];
	async replicationConfigure(id: string, input: { slots: string[]; password: string | null }): Promise<void> {
		if (this.failConfigure) throw new Error('psql exited 2');
		this.configured.push({ id, ...input });
	}
	async replicationStatus(): Promise<DatabaseReplicationSlotStatus[]> {
		return this.slots;
	}
	recovery = true;
	memberFails = false;
	async memberStatus(): Promise<{ inRecovery: boolean; lsn: string | null; streaming: boolean; readOnly: boolean }> {
		if (this.memberFails) throw new Error('member probe failed');
		return { inRecovery: this.recovery, lsn: null, streaming: !this.recovery, readOnly: false };
	}
	async replicaPromote(replicaId: string): Promise<{ lsn: string | null; promoted: boolean; error?: string }> {
		if (this.failPromote) throw new Error('target exists');
		this.promoted.push(replicaId);
		if (this.failHandover) return { lsn: null, promoted: true, error: 'data dir rename failed' };
		return { lsn: '0/5000060', promoted: true };
	}
	async rewindReplica(
		replicaId: string,
		input: { databaseId: string; walLogHints: boolean; user: string; password: string },
	): Promise<{ rewound: boolean; fallback: 'rebuild' | null; reason: string | null }> {
		if (this.failRewind) throw new Error('no such container');
		this.rewinds.push({ replicaId, databaseId: input.databaseId, walLogHints: input.walLogHints });
		return this.rewindResult;
	}
}

function runnerWith(options: { version?: string; slots?: string[]; onResult?: () => void } = {}) {
	const helper = new FakeHelper();
	const held: string[] = [];
	let clock = 1_000_000;
	const requests: string[] = [];
	const runner = new DatabaseReplicationRunner({
		controlUrl: 'https://control.test',
		nodeToken: 'token',
		helper,
		runtime: { hold: (id) => held.push(id), release: (id) => held.splice(held.indexOf(id), 1) },
		now: () => clock,
		...(options.onResult ? { onResult: options.onResult } : {}),
		fetch: (async (url: string | URL | Request) => {
			const href = String(url);
			requests.push(href);
			if (href.includes('/api/agent/database-rewind/')) {
				return Response.json({
					databaseId: PRIMARY,
					replicaId: 'dbr_1',
					user: 'orders',
					password: 'Abcdefghijklmnop_qrstu',
				});
			}
			return Response.json({
				databaseId: PRIMARY,
				version: options.version ?? 'v1',
				slots: options.slots ?? [SLOT],
				password: (options.slots ?? [SLOT]).length ? 'Abcdefghijklmnop_qrstu' : null,
			});
		}) as typeof fetch,
	});
	return { helper, held, runner, requests, advance: (ms: number) => (clock += ms) };
}

const task = (version = 'v1', slots = [SLOT]) => state({ databaseReplication: [{ databaseId: PRIMARY, version, slots }] });
const signal = new AbortController().signal;

describe('DatabaseReplicationRunner', () => {
	test('configures once per version with the fetched password, then samples and reports', async () => {
		const r = runnerWith();
		r.helper.slots = [
			{ slot: SLOT, active: true, walStatus: 'reserved', state: 'streaming', sentLsn: '0/1', replayLsn: '0/1', lagBytes: 0, lagSeconds: 0, syncState: 'async' },
		];
		await r.runner.runOnce(task(), signal);
		await r.runner.runOnce(task(), signal);
		expect(r.helper.configured).toEqual([{ id: PRIMARY, slots: [SLOT], password: 'Abcdefghijklmnop_qrstu' }]);
		expect(r.requests).toEqual([`https://control.test/api/agent/database-replication/${PRIMARY}`]);
		expect(r.runner.reports()).toEqual([
			expect.objectContaining({ databaseId: PRIMARY, appliedVersion: 'v1', error: null, slots: r.helper.slots }),
		]);
		// The password never lands in the report.
		expect(JSON.stringify(r.runner.reports())).not.toContain('Abcdefghijklmnop');
		// A database that left desired state is no longer reported.
		await r.runner.runOnce(state(), signal);
		expect(r.runner.reports()).toEqual([]);
	});

	test('promotion holds the replica, reports once and releases it when it leaves desired state', async () => {
		const r = runnerWith();
		const promotion = { failoverId: 'dfo_1', databaseId: PRIMARY, replicaWorkloadId: REPLICA, attempt: 0 };
		const withReplica = state({
			databaseReplicaPromotions: [promotion],
			workloads: [
				{
					id: REPLICA,
					projectId: PRIMARY,
					projectSlug: 'orders',
					deploymentId: 'dbr_x',
					runtime: 'container',
					status: 'running',
					release: null,
					upstream: '127.0.0.1:15433',
					memoryMb: 256,
					cpus: 1,
					port: 15433,
					healthPath: '/',
					socketActivation: false,
					activationVersion: 'a'.repeat(64),
					env: {},
					secrets: [],
					dataSizeMb: null,
					database: { engine: 'postgres', version: '17', replica: { slot: SLOT } },
				},
			],
		});
		await r.runner.runOnce(withReplica, signal);
		await r.runner.runOnce(withReplica, signal);
		expect(r.helper.promoted).toEqual([REPLICA]);
		expect(r.held).toEqual([REPLICA]);
		expect(r.runner.pendingPromotionResults()).toEqual([{ failoverId: 'dfo_1', attempt: 0, status: 'ok', promoted: true, lsn: '0/5000060' }]);
		r.runner.acknowledgePromotions([
			{ failoverId: 'dfo_1', attempt: 0, status: 'ok', promoted: true, lsn: '0/5000060' },
		]);
		expect(r.runner.pendingPromotionResults()).toEqual([]);
		await r.runner.runOnce(withReplica, signal);
		expect(r.helper.promoted).toHaveLength(1);
		// Re-pointed: the replica is gone from desired state, so the hold is released.
		await r.runner.runOnce(state(), signal);
		expect(r.held).toEqual([]);
	});

	test('a promotion result wakes the heartbeat once it is ready, also when the helper fails (HA-FAST H37)', async () => {
		let wakes = 0;
		const r = runnerWith({ onResult: () => (wakes += 1) });
		const promotion = { failoverId: 'dfo_w', databaseId: PRIMARY, replicaWorkloadId: REPLICA, attempt: 0 };
		await r.runner.runOnce(state({ databaseReplicaPromotions: [promotion] }), signal);
		expect(wakes).toBe(1);
		expect(r.runner.pendingPromotionResults()).toHaveLength(1);
		// Already reported and not acknowledged: no second promotion, no second wake.
		await r.runner.runOnce(state({ databaseReplicaPromotions: [promotion] }), signal);
		expect(wakes).toBe(1);

		const failing = runnerWith({
			onResult: () => {
				wakes += 1;
				throw new Error('a wake hook never fails a promotion');
			},
		});
		failing.helper.failPromote = true;
		failing.helper.recovery = false;
		await failing.runner.runOnce(state({ databaseReplicaPromotions: [{ ...promotion, failoverId: 'dfo_f' }] }), signal);
		expect(wakes).toBe(2);
		expect(failing.runner.pendingPromotionResults()[0]).toMatchObject({ status: 'failed', promoted: true });
	});

	test('an ambiguous helper error after promotion probes out of recovery and never resumes', async () => {
		const r = runnerWith();
		r.helper.failPromote = true;
		r.helper.recovery = false;
		await r.runner.runOnce(
			state({ databaseReplicaPromotions: [{ failoverId: 'dfo_4', databaseId: PRIMARY, replicaWorkloadId: REPLICA, attempt: 0 }] }),
			signal,
		);
		expect(r.held).toEqual([REPLICA]);
		expect(r.runner.pendingPromotionResults()).toEqual([
			{ failoverId: 'dfo_4', attempt: 0, status: 'failed', promoted: true, error: 'target exists' },
		]);
	});

	test('a probe that also fails is ambiguous and treated as promoted, never resumed', async () => {
		const r = runnerWith();
		r.helper.failPromote = true;
		r.helper.memberFails = true;
		await r.runner.runOnce(
			state({ databaseReplicaPromotions: [{ failoverId: 'dfo_5', databaseId: PRIMARY, replicaWorkloadId: REPLICA, attempt: 0 }] }),
			signal,
		);
		expect(r.held).toEqual([REPLICA]);
		expect(r.runner.pendingPromotionResults()[0]).toMatchObject({ status: 'failed', promoted: true });
	});
});
