import { describe, expect, test } from 'bun:test';
import { UsageError } from './errors.ts';
import { parseRetries } from './jobs.ts';

describe('parseRetries', () => {
	test('accepts whole numbers from 0 to 10', () => {
		expect(parseRetries('0')).toBe(0);
		expect(parseRetries('3')).toBe(3);
		expect(parseRetries('10')).toBe(10);
	});

	test('rejects an empty or whitespace-only value instead of reading it as 0', () => {
		expect(() => parseRetries('')).toThrow(UsageError);
		expect(() => parseRetries('   ')).toThrow(UsageError);
	});

	test('rejects out-of-range and non-integer values', () => {
		expect(() => parseRetries('11')).toThrow(UsageError);
		expect(() => parseRetries('-1')).toThrow(UsageError);
		expect(() => parseRetries('1.5')).toThrow(UsageError);
	});
});
