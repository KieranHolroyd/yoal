import { describe, expect, test } from 'bun:test';
import { parseTimeArg } from './log-explorer.ts';

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);

describe('parseTimeArg epoch values', () => {
	test('a 10-digit value is epoch seconds', () => {
		expect(parseTimeArg('1765843200', NOW, '--since')).toBe(1765843200 * 1000);
	});

	test('a 13-digit value is epoch milliseconds', () => {
		expect(parseTimeArg('1765843200000', NOW, '--since')).toBe(1765843200000);
	});
});
