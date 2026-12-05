import { describe, expect, test } from 'bun:test';
import {
	isValidTimeZone,
	localParts,
	nextScheduleTime,
	parseSchedule,
	scheduleIntervalMs,
	upcomingScheduleTimes,
	zonedInstant,
} from './cron.ts';

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

describe('schedule expressions (D283)', () => {
	test('five fields in UTC match the existing parser', () => {
		const from = Date.parse('2026-12-01T10:07:30Z');
		expect(iso(nextScheduleTime('*/15 * * * *', from))).toBe('2026-12-01T10:15:00.000Z');
		expect(iso(nextScheduleTime('0 3 * * *', from))).toBe('2026-12-02T03:00:00.000Z');
		expect(iso(nextScheduleTime('0 0 1 1 *', from))).toBe('2027-01-01T00:00:00.000Z');
	});

	test('strictly after from', () => {
		const from = Date.parse('2026-12-01T10:15:00Z');
		expect(iso(nextScheduleTime('*/15 * * * *', from))).toBe('2026-12-01T10:30:00.000Z');
	});

	test('nicknames', () => {
		const from = Date.parse('2026-12-01T10:07:00Z');
		expect(iso(nextScheduleTime('@hourly', from))).toBe('2026-12-01T11:00:00.000Z');
		expect(iso(nextScheduleTime('@daily', from))).toBe('2026-12-02T00:00:00.000Z');
		expect(iso(nextScheduleTime('@weekly', from))).toBe('2026-12-06T00:00:00.000Z');
		expect(iso(nextScheduleTime('@monthly', from))).toBe('2027-01-01T00:00:00.000Z');
		expect(iso(nextScheduleTime('@YEARLY', from))).toBe('2027-01-01T00:00:00.000Z');
	});

	test('wall clock in a time zone', () => {
		// London is UTC+0 in December and UTC+1 in July.
		expect(iso(nextScheduleTime('0 9 * * 1-5', Date.parse('2026-12-01T10:00:00Z'), { timeZone: 'Europe/London' }))).toBe('2026-12-02T09:00:00.000Z');
		expect(iso(nextScheduleTime('0 9 * * *', Date.parse('2026-07-01T10:00:00Z'), { timeZone: 'Europe/London' }))).toBe('2026-07-02T08:00:00.000Z');
		expect(iso(nextScheduleTime('30 17 * * *', Date.parse('2026-12-01T00:00:00Z'), { timeZone: 'Asia/Kolkata' }))).toBe('2026-12-01T12:00:00.000Z');
		// The local date decides the weekday, not the UTC one.
		expect(iso(nextScheduleTime('0 1 * * 3', Date.parse('2026-12-01T00:00:00Z'), { timeZone: 'Pacific/Auckland' }))).toBe('2026-12-01T12:00:00.000Z');
	});

	test('spring forward: a skipped local time runs at the end of the gap', () => {
		// 29 March 2026: London jumps from 01:00 GMT to 02:00 BST.
		const from = Date.parse('2026-03-28T12:00:00Z');
		expect(iso(nextScheduleTime('30 1 * * *', from, { timeZone: 'Europe/London' }))).toBe('2026-03-29T01:00:00.000Z');
		// Every quarter hour inside the gap collapses onto one run.
		const runs = upcomingScheduleTimes('*/15 1-2 29 3 *', Date.parse('2026-03-29T00:00:00Z'), 5, { timeZone: 'Europe/London' }).map(iso);
		// 01:00–01:45 local do not exist and collapse onto 01:00Z (= 02:00 BST); 02:15 BST follows.
		expect(runs).toEqual([
			'2026-03-29T01:00:00.000Z',
			'2026-03-29T01:15:00.000Z',
			'2026-03-29T01:30:00.000Z',
			'2026-03-29T01:45:00.000Z',
			'2027-03-29T00:00:00.000Z',
		]);
		const after = upcomingScheduleTimes('*/15 1-2 29 3 *', Date.parse('2026-03-29T00:59:00Z'), 4, { timeZone: 'Europe/London' }).map(iso);
		expect(after).toEqual(['2026-03-29T01:00:00.000Z', '2026-03-29T01:15:00.000Z', '2026-03-29T01:30:00.000Z', '2026-03-29T01:45:00.000Z']);
	});

	test('fall back: a repeated local time runs once, at its first occurrence', () => {
		// 25 October 2026: London goes from 02:00 BST back to 01:00 GMT.
		const from = Date.parse('2026-10-24T12:00:00Z');
		const runs = upcomingScheduleTimes('30 1 * * *', from, 2, { timeZone: 'Europe/London' }).map(iso);
		expect(runs).toEqual(['2026-10-25T00:30:00.000Z', '2026-10-26T01:30:00.000Z']);
		// From inside the second 01:xx, the repeat is skipped.
		expect(iso(nextScheduleTime('45 1 * * *', Date.parse('2026-10-25T01:10:00Z'), { timeZone: 'Europe/London' }))).toBe('2026-10-26T01:45:00.000Z');
	});

	test('zonedInstant handles the US gap and overlap', () => {
		expect(iso(zonedInstant(2026, 3, 8, 2, 30, 'America/New_York'))).toBe('2026-03-08T07:00:00.000Z');
		expect(iso(zonedInstant(2026, 11, 1, 1, 30, 'America/New_York'))).toBe('2026-11-01T05:30:00.000Z');
		expect(localParts(Date.parse('2026-11-01T06:30:00Z'), 'America/New_York')).toEqual({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 });
	});

	test('@every is anchored and ignores the zone', () => {
		const anchor = Date.parse('2026-12-01T10:07:42Z');
		expect(iso(nextScheduleTime('@every 15m', Date.parse('2026-12-01T10:30:00Z'), { anchor }))).toBe('2026-12-01T10:37:00.000Z');
		expect(iso(nextScheduleTime('@every 2h', Date.parse('2026-12-01T10:07:00Z'), { anchor, timeZone: 'Europe/London' }))).toBe('2026-12-01T12:07:00.000Z');
		expect(iso(nextScheduleTime('@every 1m', anchor - 120_000, { anchor }))).toBe('2026-12-01T10:07:00.000Z');
		expect(() => parseSchedule('@every 0m')).toThrow('1 minute to 24 hours');
		expect(() => parseSchedule('@every 25h')).toThrow('1 minute to 24 hours');
		expect(() => parseSchedule('@every soon')).toThrow('@every 15m');
	});

	test('@at runs once', () => {
		const from = Date.parse('2026-12-01T10:00:00Z');
		expect(iso(nextScheduleTime('@at 2026-12-24T09:00Z', from))).toBe('2026-12-24T09:00:00.000Z');
		expect(iso(nextScheduleTime('@at 2026-12-24T09:00+01:00', from))).toBe('2026-12-24T08:00:00.000Z');
		expect(iso(nextScheduleTime('@at 2026-07-24 09:00', from - 200 * 86_400_000, { timeZone: 'Europe/London' }))).toBe('2026-07-24T08:00:00.000Z');
		expect(nextScheduleTime('@at 2026-11-01T09:00Z', from)).toBeNull();
		expect(() => parseSchedule('@at 2026-02-30T09:00Z')).toThrow('not a real date');
		expect(() => parseSchedule('@at tomorrow')).toThrow('@at 2026-12-24T09:00');
	});

	test('never and unknown', () => {
		expect(nextScheduleTime('0 0 31 2 *', Date.parse('2026-01-01T00:00:00Z'))).toBeNull();
		// 29 February is within the four-year horizon.
		expect(iso(nextScheduleTime('0 0 29 2 *', Date.parse('2026-01-01T00:00:00Z')))).toBe('2028-02-29T00:00:00.000Z');
		expect(() => parseSchedule('@fortnightly')).toThrow('Unknown schedule');
		expect(() => parseSchedule('* * *')).toThrow('five-field');
	});

	test('time zones', () => {
		expect(isValidTimeZone('UTC')).toBe(true);
		expect(isValidTimeZone('Europe/London')).toBe(true);
		expect(isValidTimeZone('America/Argentina/Buenos_Aires')).toBe(true);
		expect(isValidTimeZone('Mars/Olympus')).toBe(false);
		expect(isValidTimeZone('../etc')).toBe(false);
	});

	test('interval estimate', () => {
		expect(scheduleIntervalMs('*/5 * * * *', Date.parse('2026-12-01T00:00:00Z'))).toBe(300_000);
		expect(scheduleIntervalMs('@every 2h', 0)).toBe(7_200_000);
		expect(scheduleIntervalMs('@at 2026-12-24T09:00Z', 0)).toBeNull();
	});

	test('a sparse schedule resolves quickly', () => {
		const started = performance.now();
		for (let i = 0; i < 50; i += 1) nextScheduleTime('0 0 29 2 1', Date.parse('2026-01-01T00:00:00Z'), { timeZone: 'Europe/London' });
		expect(performance.now() - started).toBeLessThan(2_000);
	});
});
