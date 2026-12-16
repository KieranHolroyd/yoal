import { describe, expect, test } from 'bun:test';
import { GatewayUsageTracker } from './usage.ts';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 16, 9, 0, 0);

function event(route: string, now: number, inputTokens: number) {
	return { orgId: 'org_1', projectId: null, keyId: 'key_1', serverId: null, route, task: 'chat' as const, inputTokens, now };
}

describe('GatewayUsageTracker.restore', () => {
	test('a drained batch put back merges with usage recorded since, without double counting', () => {
		const tracker = new GatewayUsageTracker();
		tracker.record(event('r', T0, 10));
		const failed = tracker.drain();
		tracker.record(event('r', T0, 1));
		tracker.restore(failed);
		const records = tracker.drain();
		expect(records).toHaveLength(1);
		expect(records[0]?.requests).toBe(2);
		expect(records[0]?.inputTokens).toBe(11);
	});

	test('the buffer stays bounded by dropping the oldest hours first', () => {
		const source = new GatewayUsageTracker();
		for (let i = 0; i <= 10_000; i++) source.record(event('r', T0 + i * HOUR, 1));
		const tracker = new GatewayUsageTracker();
		tracker.restore(source.drain());
		const kept = tracker.drain();
		expect(kept).toHaveLength(10_000);
		expect(Math.min(...kept.map((r) => r.hour))).toBe(Math.floor(T0 / HOUR) * HOUR + HOUR);
	});
});
