import { describe, expect, test } from 'bun:test';
import type { DatabaseLease, DatabaseMembersDesired, DesiredState } from '@yoal/contracts';
import {
	DatabaseMemberRunner,
	type MemberEvent,
	type MemberLeaseArbiter,
	type MemberLeaseRecord,
	type MemberOperations,
	type MemberPeerTransport,
} from './database-member.ts';

/**
 * The W11 member machine (W11-SPEC §4–§5, Revision 4). The fake arbiter is the only clock; the
 * control plane is not reachable in any test, which is also the I11 control-plane-down case.
 */

const DB = 'db_main';
const P = 'nod_p';
const A = 'nod_a';
const B = 'nod_b';
const T0 = 1_000_000;
const iso = (ms: number) => new Date(ms).toISOString();

function lease(overrides: Partial<DatabaseLease> = {}): DatabaseLease {
	return {
		generation: 1,
		holderNodeId: P,
		expiresAt: iso(T0 - 1),
		sync: [A],
		syncState: 'steady',
		durability: 'sync',
		durabilityEffective: 'sync',
		syncSetAt: iso(T0 - 60_000),
		...overrides,
	};
}

class FakeArbiter implements MemberLeaseArbiter {
	record: { lease: DatabaseLease; etag: string } | null;
	casWins = true;
	/** Simulate a lost CAS response: the write applied, but the caller saw a failure. */
	applyOnFalse = false;
	reads = 0;
	renewals = 0;
	constructor(initial: DatabaseLease | null = lease()) {
		this.record = initial ? { lease: initial, etag: 'etag-1' } : null;
	}
	async read(): Promise<MemberLeaseRecord | null> {
		this.reads += 1;
		return this.record ? { ...this.record, arbiterNow: T0 } : { lease: null as never, etag: '', arbiterNow: T0 } as never;
	}
	async compareAndSwap(_databaseId: string, expected: string | null, next: DatabaseLease): Promise<{ ok: boolean; arbiterNow: number }> {
		if (!this.casWins && !this.applyOnFalse) return { ok: false, arbiterNow: T0 };
		if ((this.record?.etag ?? null) !== expected) return { ok: false, arbiterNow: T0 };
		this.renewals += 1;
		this.record = { lease: next, etag: `etag-${this.renewals + 1}` };
		return { ok: this.casWins, arbiterNow: T0 };
	}
}

class FakePeers implements MemberPeerTransport {
	reachable: string[] = [A, B];
	sent: Array<{ peer: string; generation: number }> = [];
	lastAnswer: number | null = null;
	everyPeerAnswered = true;
	async peers(): Promise<Array<{ nodeId: string; reachable: boolean }>> {
		return [P, A, B].map((nodeId) => ({ nodeId, reachable: this.reachable.includes(nodeId) }));
	}
	async sendFenceNotice(_databaseId: string, peer: string, notice: { generation: number }): Promise<boolean> {
		if (!this.reachable.includes(peer)) return false;
		this.sent.push({ peer, generation: notice.generation });
		return true;
	}
	async keepAlive(): Promise<{ everyPeerAnswered: boolean }> {
		return { everyPeerAnswered: this.everyPeerAnswered };
	}
	lastAnsweredToPrimary(): number | null {
		return this.lastAnswer;
	}
}

interface Calls {
	promoted: number;
	fenced: Array<'stop' | 'readonly'>;
	cleared: number;
	clearSyncArgs?: string[];
	promoteArgs?: Array<[string, string]>;
	promoteFailures?: number;
	/** Default true; false simulates a helper that accepted the verb but did not take effect. */
	fenceConfirms?: boolean;
}

function ops(status: { inRecovery: boolean; streaming: boolean; readOnly: boolean; lsn?: string | null }, calls: Calls): MemberOperations {
	let fenced = false;
	return {
		async status() {
			return {
				inRecovery: status.inRecovery,
				streaming: status.streaming,
				readOnly: status.readOnly || fenced,
				lsn: status.lsn ?? '0/200',
			};
		},
		async fence(_id, mode) {
			calls.fenced.push(mode);
			if (calls.fenceConfirms !== false) fenced = true;
		},
		async promote(workloadId, databaseId) {
			calls.promoted += 1;
			(calls.promoteArgs ??= []).push([workloadId, databaseId]);
			if ((calls.promoteFailures ?? 0) > 0) {
				calls.promoteFailures = (calls.promoteFailures ?? 0) - 1;
				return { promoted: false, lsn: null, error: 'pg_ctl promote failed' };
			}
			return { promoted: true, lsn: '0/300' };
		},
		async clearSync(workloadId) {
			calls.cleared += 1;
			(calls.clearSyncArgs ??= []).push(workloadId);
		},
	};
}

function desired(overrides: Partial<DatabaseMembersDesired> = {}): DatabaseMembersDesired {
	return {
		databaseId: DB,
		generation: 1,
		members: [
			{ nodeId: P, address: '10.0.0.1', role: 'primary', slot: null, workloadId: DB },
			{ nodeId: A, address: '10.0.0.2', role: 'replica', slot: 'slot_a', workloadId: 'db_dbr_a' },
		],
		sync: [A],
		durability: 'sync',
		syncState: 'steady',
		durabilityEffective: 'sync',
		holderNodeId: P,
		leaseEtag: 'etag-1',
		leaseExpiresAt: iso(T0 - 1),
		leaseGeneration: 1,
		leaseEpoch: 0,
		syncTimeoutSeconds: 30,
		onSyncLoss: 'downgrade',
		failover: { mode: 'auto', acceptDataLoss: false, autoArmedAt: iso(T0 - 60_000) },
		...overrides,
	};
}

function state(members: DatabaseMembersDesired[]): DesiredState {
	return { databaseMembers: members } as DesiredState;
}

function runner(options: {
	nodeId: string;
	arbiter: MemberLeaseArbiter | null;
	peers: FakePeers;
	ops: MemberOperations;
	events?: MemberEvent[];
	now?: () => number;
	streamDownMs?: number;
}): DatabaseMemberRunner {
	return new DatabaseMemberRunner({
		nodeId: options.nodeId,
		arbiter: options.arbiter,
		helper: options.ops,
		peer: options.peers,
		now: options.now ?? (() => T0),
		streamDownMs: options.streamDownMs ?? 5_000,
		onEvent: (event) => options.events?.push(event),
	});
}

describe('candidate acquisition', () => {
	test('a settled replica CASes generation + 1, promotes and clears sync', async () => {
		const arbiter = new FakeArbiter();
		const peers = new FakePeers();
		peers.lastAnswer = T0 - 20_000;
		const calls: Calls = { promoted: 0, fenced: [], cleared: 0 };
		const events: MemberEvent[] = [];
		const machine = runner({
			nodeId: A,
			arbiter,
			peers,
			ops: ops({ inRecovery: true, streaming: false, readOnly: false }, calls),
			events,
			streamDownMs: 0,
		});
		await machine.runOnce(state([desired()]), AbortSignal.timeout(1_000));
		expect(calls.promoted).toBe(1);
		expect(calls.cleared).toBe(1);
		expect(calls.promoteArgs).toEqual([['db_dbr_a', DB]]);
		expect(calls.clearSyncArgs).toEqual(['db_dbr_a']);
		expect(arbiter.renewals).toBe(1);
		expect(arbiter.record?.lease).toMatchObject({ generation: 2, holderNodeId: A, sync: [], syncState: 'changing' });
		expect(events.map((event) => event.kind)).toEqual(expect.arrayContaining(['candidate', 'promoted']));
		expect(machine.pendingPromotionReports()).toEqual([{ databaseId: DB, generation: 2, lsn: '0/300' }]);
	});

	test('a lost CAS re-follows and never promotes', async () => {
		const arbiter = new FakeArbiter();
		arbiter.casWins = false;
		const peers = new FakePeers();
		peers.lastAnswer = T0 - 20_000;
		const calls: Calls = { promoted: 0, fenced: [], cleared: 0 };
		const events: MemberEvent[] = [];
		const machine = runner({ nodeId: A, arbiter, peers, ops: ops({ inRecovery: true, streaming: false, readOnly: false }, calls), events, streamDownMs: 0 });
		await machine.runOnce(state([desired()]), AbortSignal.timeout(1_000));
		expect(calls.promoted).toBe(0);
		expect(events.map((event) => event.kind)).toContain('cas-lost');
	});
});

	test('does not report primary when the lease moved during pg_ctl promote; it fences', async () => {
		const arbiter = new FakeArbiter();
		const peers = new FakePeers();
		peers.lastAnswer = T0 - 20_000;
		const calls: Calls = { promoted: 0, fenced: [], cleared: 0 };
		const events: MemberEvent[] = [];
		const machine = runner({
			nodeId: A,
			arbiter,
			peers,
			ops: {
				...ops({ inRecovery: true, streaming: false, readOnly: false }, calls),
				async promote(workloadId, databaseId) {
					calls.promoted += 1;
					(calls.promoteArgs ??= []).push([workloadId, databaseId]);
					// Another member takes the next generation between the CAS and pg_ctl promote.
					arbiter.record = { lease: lease({ generation: 3, holderNodeId: B }), etag: 'etag-x' };
					return { promoted: true, lsn: '0/300' };
				},
			},
			events,
			streamDownMs: 0,
		});
		await machine.runOnce(state([desired()]), AbortSignal.timeout(1_000));
		expect(events.map((event) => event.kind)).not.toContain('promoted');
		expect(calls.fenced).toEqual(['readonly']);
	});

describe('the fencing primary', () => {
	test('sends the notice to every reachable member, then fences Postgres', async () => {
		const arbiter = new FakeArbiter(lease({ generation: 2, holderNodeId: A }));
		const peers = new FakePeers();
		const calls: Calls = { promoted: 0, fenced: [], cleared: 0 };
		const events: MemberEvent[] = [];
		const machine = runner({ nodeId: P, arbiter, peers, ops: ops({ inRecovery: false, streaming: true, readOnly: false }, calls), events });
		await machine.runOnce(state([desired({ holderNodeId: A, leaseGeneration: 2 })]), AbortSignal.timeout(1_000));
		expect(calls.fenced).toEqual(['readonly']);
		expect(peers.sent.map((entry) => entry.peer)).toEqual(expect.arrayContaining([A, B]));
		expect(peers.sent.every((entry) => entry.generation === 1)).toBe(true);
		expect(events.map((event) => event.kind)).toEqual(expect.arrayContaining(['fence-notice-sent', 'fenced']));
	});

	test('a replica the control plane promoted adopts the new generation instead of fencing itself', async () => {
		// The control plane ran the promotion and took the lease at generation 2 for A.
		const arbiter = new FakeArbiter(lease({ generation: 1, holderNodeId: P, expiresAt: iso(T0 + 10_000) }));
		const peers = new FakePeers();
		const calls: Calls = { promoted: 0, fenced: [], cleared: 0 };
		const status = { inRecovery: true, streaming: true, readOnly: false };
		const machine = runner({ nodeId: A, arbiter, peers, ops: ops(status, calls) });
		const manual = { mode: 'manual' as const, acceptDataLoss: false, autoArmedAt: null };
		await machine.runOnce(state([desired({ failover: manual })]), AbortSignal.timeout(1_000));

		arbiter.record = { lease: lease({ generation: 2, holderNodeId: A, expiresAt: iso(T0 + 10_000) }), etag: 'etag-9' };
		status.inRecovery = false;
		const promoted = desired({
			generation: 2,
			members: [
				{ nodeId: A, address: '10.0.0.2', role: 'primary', slot: null, workloadId: DB },
				{ nodeId: P, address: '10.0.0.1', role: 'replica', slot: 'slot_p', workloadId: 'db_dbr_p' },
			],
			holderNodeId: A,
			leaseGeneration: 2,
			leaseEtag: 'etag-9',
			failover: manual,
		});
		await machine.runOnce(state([promoted]), AbortSignal.timeout(1_000));
		await machine.runOnce(state([promoted]), AbortSignal.timeout(1_000));
		expect(calls.fenced).toEqual([]);
	});

	test('does not fence a healthy primary that can still prove the lease', async () => {
		const arbiter = new FakeArbiter(lease({ holderNodeId: P, expiresAt: iso(T0 + 10_000) }));
		const peers = new FakePeers();
		const calls: Calls = { promoted: 0, fenced: [], cleared: 0 };
		const machine = runner({ nodeId: P, arbiter, peers, ops: ops({ inRecovery: false, streaming: true, readOnly: false }, calls) });
		await machine.runOnce(state([desired({ holderNodeId: P })]), AbortSignal.timeout(1_000));
		expect(calls.fenced).toEqual([]);
		expect(arbiter.renewals).toBeGreaterThanOrEqual(1);
	});
});

describe('member pass concurrency (HA-FAST H42)', () => {
	test('a hung probe on one database does not delay another database on the same node', async () => {
		const calls: Calls = { promoted: 0, fenced: [], cleared: 0 };
		const base = ops({ inRecovery: false, streaming: false, readOnly: false }, calls);
		const observed: string[] = [];
		let release!: () => void;
		const hung = new Promise<void>((resolve) => (release = resolve));
		const helper: MemberOperations = {
			...base,
			async status(workloadId) {
				observed.push(workloadId);
				if (workloadId === 'db_slow') await hung;
				return base.status(workloadId);
			},
		};
		const runner = new DatabaseMemberRunner({
			nodeId: P,
			helper,
			arbiter: new FakeArbiter(lease({ expiresAt: iso(T0 + 15_000) })),
			peer: new FakePeers(),
			now: () => T0,
			wallNow: () => T0,
		});
		const slow = desired({
			databaseId: 'db_slow',
			members: [
				{ nodeId: P, address: '10.0.0.1', role: 'primary', slot: null, workloadId: 'db_slow' },
				{ nodeId: A, address: '10.0.0.2', role: 'replica', slot: 'slot_a', workloadId: 'db_dbr_s' },
			],
		});
		const pass = runner.runOnce(state([slow, desired()]), new AbortController().signal);
		// Let the fast database's pass run while the slow probe is still hanging.
		for (let i = 0; i < 20 && !observed.includes(DB); i++) await Promise.resolve();
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(observed).toContain(DB);
		expect(runner.reports().some((report) => report.databaseId === DB)).toBe(true);
		release();
		await pass;
		expect(runner.reports().map((report) => report.databaseId).sort()).toEqual([DB, 'db_slow'].sort());
	});
});
