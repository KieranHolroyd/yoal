import { describe, expect, test } from 'bun:test';
import { formatLogTime, formatRecordLine, parseTimeArg } from './log-explorer.ts';

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);

describe('parseTimeArg epoch values', () => {
	test('a 10-digit value is epoch seconds', () => {
		expect(parseTimeArg('1765843200', NOW, '--since')).toBe(1765843200 * 1000);
	});

	test('a 13-digit value is epoch milliseconds', () => {
		expect(parseTimeArg('1765843200000', NOW, '--since')).toBe(1765843200000);
	});
});

describe('formatRecordLine', () => {
	const record = {
		id: 'le:1', ts: 1_764_000_000_000, scope: { kind: 'project' as const, id: 'prj_1' }, scopeName: 'api', stream: null, source: 'runtime',
		severity: 'error' as const, body: 'the server could not start\n', attributes: { level: '50', code: 'EADDRINUSE', port: '3000', 'err.stack': 'Error: listen\n    at \u001b[31mx' },
	};

	test('an error shows its other fields, a stack trace with its lines (D523)', () => {
		expect(formatRecordLine(record, { color: false, scope: false }).split('\n').map((line) => line.trimEnd())).toEqual([
			`${formatLogTime(record.ts)} ERR  the server could not start`,
			`${' '.repeat(30)}code=EADDRINUSE port=3000`,
			`${' '.repeat(30)}err.stack=Error: listen`,
			`${' '.repeat(32)}    at x`,
		]);
	});

	test('other lines stay one line', () => {
		expect(formatRecordLine({ ...record, severity: 'info' }, { color: false, scope: false })).toBe(`${formatLogTime(record.ts)} INF  the server could not start`);
	});
});
