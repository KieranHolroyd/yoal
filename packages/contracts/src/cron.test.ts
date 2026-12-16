import { describe, expect, test } from 'bun:test';
import { cronMatches, nextCronTime, parseCron } from './cron.ts';

const at = (iso: string) => new Date(iso);

describe('cron day-of-month and weekday', () => {
	test('a restricted day-of-month and a restricted weekday are ORed (POSIX/Vixie)', () => {
		// 2026-12-01 is a Tuesday (the 1st), 2026-12-07 is a Monday (not the 1st).
		expect(cronMatches(at('2026-12-01T09:00:00Z'), '0 9 1 * 1')).toBe(true);
		expect(cronMatches(at('2026-12-07T09:00:00Z'), '0 9 1 * 1')).toBe(true);
		// 2026-12-08 is a Tuesday and not the 1st.
		expect(cronMatches(at('2026-12-08T09:00:00Z'), '0 9 1 * 1')).toBe(false);
	});

	test('nextCronTime returns the earlier of the day-of-month or weekday match', () => {
		// From Wednesday 2026-12-02 10:00Z the next match is Monday 2026-12-07, not the 1st of a
		// month that happens to be a Monday.
		expect(nextCronTime('0 9 1 * 1', Date.parse('2026-12-02T10:00:00Z'))).toBe(
			Date.parse('2026-12-07T09:00:00Z'),
		);
	});

	test('a wildcard day-of-month keeps the weekday as the only restriction', () => {
		expect(cronMatches(at('2026-12-07T09:00:00Z'), '0 9 * * 1')).toBe(true);
		expect(cronMatches(at('2026-12-08T09:00:00Z'), '0 9 * * 1')).toBe(false);
	});

	test('a wildcard weekday keeps the day-of-month as the only restriction', () => {
		expect(cronMatches(at('2026-12-01T09:00:00Z'), '0 9 1 * *')).toBe(true);
		expect(cronMatches(at('2026-12-07T09:00:00Z'), '0 9 1 * *')).toBe(false);
	});

	test('a step on day-of-month still counts as a wildcard, so the fields are ANDed', () => {
		// `*/2` starts with `*`, so this is the same as `0 9 * * 1`: Mondays only.
		expect(cronMatches(at('2026-12-07T09:00:00Z'), '0 9 */2 * 1')).toBe(true);
		expect(cronMatches(at('2026-12-01T09:00:00Z'), '0 9 */2 * 1')).toBe(false);
	});

	test('parseCron records which of the two fields is a wildcard', () => {
		expect(parseCron('0 9 1 * 1')).toMatchObject({ dayWildcard: false, weekdayWildcard: false });
		expect(parseCron('0 9 * * 1')).toMatchObject({ dayWildcard: true, weekdayWildcard: false });
		expect(parseCron('0 9 1 * *')).toMatchObject({ dayWildcard: false, weekdayWildcard: true });
	});
});
