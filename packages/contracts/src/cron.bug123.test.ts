import { describe, expect, test } from 'bun:test';
import { nextCronTime } from './cron.ts';

describe('nextCronTime', () => {
	test('finds a leap-day schedule more than a year away', () => {
		// 2025 is not a leap year, so the next 29 February is 2028-02-29, about three years out.
		expect(nextCronTime('0 0 29 2 *', Date.UTC(2025, 2, 1))).toBe(Date.UTC(2028, 1, 29));
	});

	test('returns null for a schedule that can never match', () => {
		expect(nextCronTime('0 0 31 2 *', Date.UTC(2025, 0, 1))).toBeNull();
	});

	test('is strictly after `from`, minute aligned', () => {
		const from = Date.UTC(2026, 0, 1, 12, 0, 0);
		expect(nextCronTime('0 12 * * *', from)).toBe(Date.UTC(2026, 0, 2, 12, 0));
		expect(nextCronTime('*/15 * * * *', Date.UTC(2026, 0, 1, 12, 7, 30))).toBe(
			Date.UTC(2026, 0, 1, 12, 15),
		);
	});
});
