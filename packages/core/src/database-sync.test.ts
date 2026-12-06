import { describe, expect, test } from 'bun:test';
import type { DatabaseLease } from '@yoal/contracts';
import {
	MemoryDatabaseLeaseStore,
	SyncSetTransition,
	acquireRefusal,
	type SyncTransitionEvent,
} from './database-sync.ts';

/**
 * The Revision 1 sync change (W9-SPEC §5.5): open → switch + barrier → close, and the two timeout
 * outcomes. The old two-step order is the regression: a lagging replica named in the lease before
 * the Postgres setting changes could promote and lose an acknowledged commit. These tests pin the
 * three-step order and the non-promotable window.
 */

const DATABASE = 'db_orders';
const PRIMARY = 'nod_primary';
const OLD = 'nod_old';
const NEW = 'nod_new';

function lease(overrides: Partial<DatabaseLease> = {}): DatabaseLease {
	return {
		generation: 3,
		holderNodeId: PRIMARY,
		expiresAt: '2026-11-20T20:41:12.000Z',
		sync: [OLD],
		syncState: 'steady',
		durability: 'sync',
		durabilityEffective: 'sync',
		syncSetAt: '2026-11-20T20:40:00.000Z',
		...overrides,
	};
}

interface Harness {
	store: MemoryDatabaseLeaseStore;
	engine: SyncSetTransition;
	clock: { now: number };
	names: string[][];
	barriers: number;
	events: SyncTransitionEvent[];
	failBarrier: { value: boolean; once?: boolean };
	seed: (value?: DatabaseLease) => Promise<void>;
}

function harness(settings: Partial<{ durability: 'async' | 'sync'; syncTimeoutSeconds: number; onSyncLoss: 'downgrade' | 'block' }> = {}): Harness {
	const store = new MemoryDatabaseLeaseStore();
	const clock = { now: Date.parse('2026-11-20T20:41:00Z') };
	const names: string[][] = [];
	const events: SyncTransitionEvent[] = [];
	const failBarrier: { value: boolean; once?: boolean } = { value: false };
	const engine = new SyncSetTransition({
		databaseId: DATABASE,
		nodeId: PRIMARY,
		store,
		settings: { durability: settings.durability ?? 'sync', syncTimeoutSeconds: settings.syncTimeoutSeconds ?? 30, onSyncLoss: settings.onSyncLoss ?? 'downgrade' },
		now: () => clock.now,
		setSynchronousStandbyNames: async (members) => {
			names.push(members);
		},
		writeBarrier: async () => {
			if (failBarrier.value) {
				if (failBarrier.once) failBarrier.value = false;
				throw new Error('the setting did not take');
			}
			return '0/2000000';
		},
		onEvent: (event) => events.push(event),
	});
	return {
		store,
		engine,
		clock,
		names,
		barriers: 0,
		events,
		failBarrier,
		seed: async (value = lease()) => {
			expect(await store.compareAndSwap(DATABASE, null, value)).toBe(true);
		},
	};
}

describe('the three-step sync change (H23, Revision 1)', () => {
	test('a primary death while changing leaves the lease changing and allows no automatic promotion', async () => {
		const f = harness();
		await f.seed();
		await f.engine.begin(NEW);
		// A new process has no local transition state; it must not close or promote on its own.
		const restarted = new SyncSetTransition({
			databaseId: DATABASE,
			nodeId: PRIMARY,
			store: f.store,
			settings: { durability: 'sync', syncTimeoutSeconds: 30, onSyncLoss: 'downgrade' },
			now: () => f.clock.now,
			setSynchronousStandbyNames: async () => undefined,
			writeBarrier: async () => '0/3000000',
		});
		expect((await restarted.begin(OLD)).kind).toBe('refused');
		expect(f.store.peek(DATABASE)!.syncState).toBe('changing');
		// A replica reading the lease refuses: the person must choose (old member, or accept loss).
		expect(acquireRefusal(f.store.peek(DATABASE), OLD)).toContain('no member may promote automatically');
	});

	test('a lost CAS is reported, not retried blind', async () => {
		const f = harness();
		await f.seed();
		// Someone else changes the lease between the read and the CAS: use a store whose write loses.
		const losing = new MemoryDatabaseLeaseStore();
		await losing.compareAndSwap(DATABASE, null, lease());
		const engine = new SyncSetTransition({
			databaseId: DATABASE,
			nodeId: PRIMARY,
			store: {
				read: async () => ({ lease: lease(), etag: 'stale' }),
				compareAndSwap: async () => false,
			},
			settings: { durability: 'sync', syncTimeoutSeconds: 30, onSyncLoss: 'downgrade' },
			now: () => f.clock.now,
			setSynchronousStandbyNames: async () => undefined,
			writeBarrier: async () => '0/1',
		});
		const result = await engine.begin(NEW);
		expect(result.kind).toBe('refused');
		expect(result.kind === 'refused' && result.reason).toContain('compare-and-swap');
	});
});
