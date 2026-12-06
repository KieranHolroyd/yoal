import { describe, expect, test } from 'bun:test';
import {
	PLATFORM_HOST_PORTS,
	RESERVED_LATER_HOST_PORTS,
} from './host-ports.ts';

describe('platform port ranges never overlap (HA-PLAN F2)', () => {
	test('every pair of reserved ranges is disjoint', () => {
		const ranges = [...PLATFORM_HOST_PORTS, ...RESERVED_LATER_HOST_PORTS].sort((a, b) => a.min - b.min);
		for (const range of ranges) expect(range.min).toBeLessThanOrEqual(range.max);
		for (let i = 1; i < ranges.length; i++) {
			const previous = ranges[i - 1]!;
			const current = ranges[i]!;
			if (current.min <= previous.max) throw new Error(`${previous.owner} (${previous.min}–${previous.max}) overlaps ${current.owner} (${current.min}–${current.max})`);
		}
	});
});
