import { describe, expect, test } from 'bun:test';
import { parseDateTimeInput } from './time.js';

describe('parseDateTimeInput', () => {
	test('parses a valid UTC date-time', () => {
		expect(parseDateTimeInput('2026-02-28 10:00', 'utc')).toBe(Date.UTC(2026, 1, 28, 10, 0, 0));
	});

	test('rejects impossible calendar dates instead of rolling over', () => {
		expect(parseDateTimeInput('2026-02-31 10:00', 'utc')).toBeNull();
		expect(parseDateTimeInput('2026-02-31', 'utc')).toBeNull();
		expect(parseDateTimeInput('2026-13-01', 'utc')).toBeNull();
		expect(parseDateTimeInput('2026-00-10', 'utc')).toBeNull();
	});

	test('rejects impossible clock times', () => {
		expect(parseDateTimeInput('2026-11-25 25:00', 'utc')).toBeNull();
		expect(parseDateTimeInput('2026-11-25 10:61', 'utc')).toBeNull();
		expect(parseDateTimeInput('2026-11-25 10:00:60', 'utc')).toBeNull();
	});

	test('rejects impossible dates in local time too', () => {
		expect(parseDateTimeInput('2026-02-31 10:00', 'local')).toBeNull();
		expect(parseDateTimeInput('2026-13-45 25:61', 'local')).toBeNull();
	});
});
