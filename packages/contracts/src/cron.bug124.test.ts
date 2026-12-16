import { describe, expect, test } from 'bun:test';
import { parseCron } from './cron.ts';

describe('cron ranges', () => {
	test('a plain range parses', () => {
		expect([...parseCron('0 0 * * 1-5').weekdays]).toEqual([1, 2, 3, 4, 5]);
	});

	test('a range with an extra hyphen is rejected, not truncated (bug #124)', () => {
		expect(() => parseCron('0 0 * * 1-5-6')).toThrow();
		expect(() => parseCron('0 0 * * 1-5-9')).toThrow();
	});
});
