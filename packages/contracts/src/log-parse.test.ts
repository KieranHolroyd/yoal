import { describe, expect, test } from 'bun:test';
import { errorLogFields, logFieldText } from './log-fields.ts';
import { LOG_FIELDS_MAX, LOG_FIELDS_MAX_CHARS, parseLogLine } from './log-parse.ts';
import { runtimeLogLineSchema } from './log.ts';

describe('fields of a structured line (D523)', () => {
	test('JSON: everything but the message and the time, flattened', () => {
		const parsed = parseLogLine('{"level":"error","time":"2026-12-27T10:00:00Z","msg":"no","err":{"code":"E1","tries":[1,2]},"ok":false,"none":null}');
		expect(parsed).toMatchObject({ message: 'no', level: 'error', ts: Date.parse('2026-12-27T10:00:00Z') });
		expect(parsed.attributes).toEqual({ level: 'error', 'err.code': 'E1', 'err.tries': '[1,2]', ok: 'false' });
	});

	test('a message taken from inside an object leaves that object a field', () => {
		expect(parseLogLine('{"error":{"message":"refused","code":61}}')).toMatchObject({ message: 'refused', attributes: { 'error.message': 'refused', 'error.code': '61' } });
	});

	test('logfmt, and lines inside a Docker or CRI envelope', () => {
		expect(parseLogLine('level=error msg="no route" upstream=db-1').attributes).toEqual({ level: 'error', upstream: 'db-1' });
		expect(parseLogLine(JSON.stringify({ log: '{"msg":"in","a":1}\n', stream: 'stderr', time: '2026-12-27T10:00:00Z' })).attributes).toEqual({ a: '1' });
		expect(parseLogLine('2026-12-27T10:00:00Z stderr F {"msg":"in","a":1}').attributes).toEqual({ a: '1' });
		expect(parseLogLine('plain text')).not.toHaveProperty('attributes');
	});

	test('bounds drop whole fields, so the control plane never refuses the line', () => {
		const wide = parseLogLine(JSON.stringify({ msg: 'm', ...Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i])) }));
		expect(Object.keys(wide.attributes!)).toHaveLength(LOG_FIELDS_MAX);
		const long = parseLogLine(JSON.stringify({ msg: 'm', big: 'x'.repeat(LOG_FIELDS_MAX_CHARS), ['k'.repeat(300)]: 1, small: 'y' }));
		expect(long.attributes).toEqual({ small: 'y' });
		for (const { message, attributes } of [wide, long]) expect(runtimeLogLineSchema.safeParse({ message, attributes }).success).toBe(true);
	});

	test('error lines show their fields; other lines and repeated values do not', () => {
		const attributes = { level: '50', pid: '7', code: 'E1', note: 'two words', copy: 'no' };
		const record = { severity: 'error', source: 'runtime', body: 'no', attributes };
		expect(errorLogFields(record).map(logFieldText)).toEqual(['code=E1', 'note="two words"']);
		expect(errorLogFields({ ...record, severity: 'info' })).toEqual([]);
		expect(errorLogFields({ ...record, body: '{"code":"E1"}' })).toEqual([]);
	});
});
