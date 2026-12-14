import { describe, expect, test } from 'bun:test';
import { MemberStatusCache, type MemberStatus } from './member-status-cache.ts';

const primary: MemberStatus = { inRecovery: false, lsn: '0/1', streaming: false, readOnly: false };

function harness() {
	let clock = 0;
	const calls: string[] = [];
	let next: Promise<MemberStatus> | null = null;
	const cache = new MemberStatusCache(
		(id) => {
			calls.push(id);
			return next ?? Promise.resolve(primary);
		},
		{ maxAgeMs: 5_000, now: () => clock },
	);
	return {
		cache,
		calls,
		advance: (ms: number) => {
			clock += ms;
		},
		setNext: (value: Promise<MemberStatus> | null) => {
			next = value;
		},
	};
}

describe('MemberStatusCache (HA-FAST H42)', () => {
	test('recent() reuses a fresh probe and probes again once it is stale', async () => {
		const h = harness();
		await h.cache.fresh('db_a');
		h.advance(4_000);
		expect(await h.cache.recent('db_a')).toEqual(primary);
		expect(h.calls).toEqual(['db_a']);
		h.advance(1_001);
		await h.cache.recent('db_a');
		expect(h.calls).toEqual(['db_a', 'db_a']);
	});

	test('fresh() always probes, but concurrent callers share one helper call', async () => {
		const h = harness();
		let resolve!: (status: MemberStatus) => void;
		h.setNext(new Promise((r) => (resolve = r)));
		const a = h.cache.fresh('db_a');
		const b = h.cache.recent('db_a');
		const c = h.cache.fresh('db_a');
		resolve(primary);
		expect(await Promise.all([a, b, c])).toEqual([primary, primary, primary]);
		expect(h.calls).toEqual(['db_a']);
		h.setNext(null);
		await h.cache.fresh('db_a');
		expect(h.calls).toEqual(['db_a', 'db_a']);
	});

	test('a failed probe clears the cached status instead of serving an older success', async () => {
		const h = harness();
		await h.cache.fresh('db_a');
		h.setNext(Promise.reject(new Error('probe timed out')));
		await expect(h.cache.fresh('db_a')).rejects.toThrow('probe timed out');
		h.setNext(null);
		await h.cache.recent('db_a');
		expect(h.calls).toEqual(['db_a', 'db_a', 'db_a']);
	});

	test('retain() forgets workloads that left the node', async () => {
		const h = harness();
		await h.cache.fresh('db_a');
		await h.cache.fresh('db_b');
		h.cache.retain(['db_b']);
		await h.cache.recent('db_a');
		await h.cache.recent('db_b');
		expect(h.calls).toEqual(['db_a', 'db_b', 'db_a']);
	});
});
