import { describe, expect, test } from 'bun:test';
import type { PoolMemberView, PoolStatus } from '@yoal/contracts';
import { poolHealth } from './pools.js';

const now = Date.parse('2026-12-15T12:00:00Z');
const fresh = new Date(now - 10_000).toISOString();

function status(extra: Partial<PoolStatus> = {}): PoolStatus {
	return {
		poolId: 'pool_1',
		generation: 1,
		state: 'running',
		error: null,
		version: '0.1.0',
		mounted: true,
		role: 'primary',
		epoch: 1,
		passthrough: null,
		openFiles: null,
		trackedFiles: null,
		branches: [],
		mover: null,
		replicas: [],
		voters: [],
		degraded: [],
		following: null,
		behindOps: null,
		lastHeardAt: null,
		resync: null,
		...extra
	};
}

function member(nodeId: string, extra: Partial<PoolMemberView> = {}) {
	return {
		nodeId,
		nodeName: `n-${nodeId}`,
		role: 'primary' as const,
		disks: [],
		status: status(),
		statusAt: fresh,
		...extra
	};
}

const name = (id: string) => `n-${id}`;

describe('pool health (D478)', () => {
	test('healthy when every member runs and reports', () => {
		expect(poolHealth([member('a'), member('b', { role: 'replica', status: status({ role: 'replica' }) })], name, now)).toEqual({
			state: 'healthy',
			reasons: []
		});
	});

	test('a resyncing replica makes the pool rebuilding, linked to that member', () => {
		const health = poolHealth(
			[
				member('a'),
				member('b', {
					role: 'replica',
					status: status({ role: 'replica', resync: { entriesDone: 10, bytesDone: 0, entriesRemaining: 1200, bytesRemaining: 5 } })
				})
			],
			name,
			now
		);
		expect(health.state).toBe('rebuilding');
		expect(health.reasons).toEqual([{ nodeId: 'b', nodeName: 'n-b', state: 'rebuilding', text: 'is rebuilding from the primary, 1,200 entries left' }]);
	});

	test('degraded outranks rebuilding and draining; a demoted sync replica names the replica', () => {
		const health = poolHealth(
			[
				member('a', { status: status({ degraded: ['b'] }) }),
				member('b', { role: 'replica', status: status({ role: 'replica', resync: { entriesDone: 0, bytesDone: 0, entriesRemaining: null, bytesRemaining: null } }) }),
				member('c', {
					role: 'replica',
					statusAt: new Date(now - 10 * 60_000).toISOString(),
					disks: [{ id: 'd1', name: 'sdb', tier: 'bulk', totalBytes: 1, freeBytes: 1, draining: true, drain: null }]
				})
			],
			name,
			now
		);
		expect(health.state).toBe('degraded');
		expect(health.reasons.map((reason) => [reason.nodeId, reason.state])).toEqual([
			['b', 'degraded'],
			['c', 'degraded'],
			['b', 'rebuilding'],
			['c', 'draining']
		]);
	});

	test('a finished drain no longer counts', () => {
		const health = poolHealth(
			[member('a', { disks: [{ id: 'd1', name: 'sdb', tier: 'bulk', totalBytes: 1, freeBytes: 1, draining: true, drain: { remainingEntries: 0, remainingBytes: 0, done: true, blocked: [] } }] })],
			name,
			now
		);
		expect(health.state).toBe('healthy');
	});
});
