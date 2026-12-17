import { describe, expect, test } from 'bun:test';
import { KeyedSignalWaiter, SignalWaiter } from './waiter.ts';

describe('SignalWaiter (H5)', () => {
	test('wakes parked waiters immediately on notify and cleans up', async () => {
		const hub = new SignalWaiter();
		const p1 = hub.wait(5_000);
		const p2 = hub.wait(5_000);
		expect(hub.size).toBe(2);

		const start = Date.now();
		hub.notify();
		expect(await Promise.all([p1, p2])).toEqual([true, true]);
		expect(Date.now() - start).toBeLessThan(200);
		expect(hub.size).toBe(0);
	});

	test('returns false on timeout or abort and leaves no leaked entries', async () => {
		const hub = new SignalWaiter();
		const ac = new AbortController();
		const pAbort = hub.wait(5_000, ac.signal);
		expect(hub.size).toBe(1);
		ac.abort();
		expect(await pAbort).toBe(false);
		expect(hub.size).toBe(0);

		const pTimeout = hub.wait(15);
		expect(await pTimeout).toBe(false);
		expect(hub.size).toBe(0);
	});
});

describe('KeyedSignalWaiter (H5)', () => {
	test('only wakes waiters for the notified key and prunes empty buckets', async () => {
		const hub = new KeyedSignalWaiter();
		const ac = new AbortController();
		const pA = hub.wait('node_a', 5_000);
		const pB = hub.wait('node_b', 5_000, ac.signal);
		expect(hub.size()).toBe(2);
		expect(hub.size('node_a')).toBe(1);

		hub.notify('node_a');
		expect(await pA).toBe(true);
		expect(hub.size('node_a')).toBe(0);
		expect(hub.size('node_b')).toBe(1);

		ac.abort();
		expect(await pB).toBe(false);
		expect(hub.size()).toBe(0);
	});
});
