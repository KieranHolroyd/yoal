import { describe, expect, test } from 'bun:test';
import { LOG_QUERY_LIMITS, type LogFieldRef, type LogQueryAst, type LogQueryNode } from './log-query-ast.ts';
import {
	checkLogRegex,
	formatLogQuery,
	parseLogQuery,
} from './log-query.ts';

function ast(text: string): LogQueryAst {
	const result = parseLogQuery(text);
	if (!result.ok) throw new Error(`parse failed for ${JSON.stringify(text)}: ${JSON.stringify(result.error)}`);
	return result.ast;
}

function filter(text: string): LogQueryNode | null {
	return ast(text).filter;
}

function error(text: string) {
	const result = parseLogQuery(text);
	if (result.ok) throw new Error(`expected an error for ${JSON.stringify(text)}, got ${JSON.stringify(result.ast)}`);
	return result.error;
}

const builtin = (name: string) => ({ kind: 'builtin', name }) as LogFieldRef;
const attr = (key: string): LogFieldRef => ({ kind: 'attribute', key });
const text = (value: string, phrase = false): LogQueryNode => ({ type: 'text', value, phrase });

describe('parseLogQuery: boolean structure', () => {
	test('the spec example', () => {
		const parsed = filter('level:error service:api -@path:/health "timeout"');
		expect(parsed).toEqual({
			type: 'and',
			children: [
				{ type: 'field', field: builtin('level'), op: 'gte', value: 'error' },
				{ type: 'field', field: builtin('service'), op: 'eq', value: 'api' },
				{ type: 'not', child: { type: 'field', field: attr('path'), op: 'eq', value: '/health' } },
				text('timeout', true),
			],
		});
	});
});

describe('parseLogQuery: errors', () => {
	test('regex safety', () => {
		expect(error('@m:/(a+)+/').message).toStartWith('Nested repetition like (a+)+ is not allowed');
		expect(error('@m:/(a*){2,}/').message).toStartWith('Nested repetition like (a+)+ is not allowed');
		expect(error('@m:/a(?=b)/').message).toBe('Lookaround is not supported (RE2)');
		expect(error('@m:/(a)\\1/').message).toBe('Backreferences are not supported (RE2)');
		expect(error('@m:/a[/').message).toStartWith('Invalid regex');
		expect(checkLogRegex('x'.repeat(513))).toContain('longer than');
		expect(checkLogRegex('(ab)+c[+*]\\+')).toBeNull();
		expect(checkLogRegex('(?i)timeout')).toBeNull();
	});
});

describe('parseLogQuery: limits', () => {
	test('maxLength', () => {
		const long = 'a'.repeat(LOG_QUERY_LIMITS.maxLength + 1);
		expect(error(long)).toMatchObject({ start: LOG_QUERY_LIMITS.maxLength, end: long.length });
		expect(parseLogQuery('a'.repeat(LOG_QUERY_LIMITS.maxLength)).ok).toBe(true);
	});

	test('maxDepth (nesting and tree depth)', () => {
		const nested = (n: number) => `${'('.repeat(n)}a${')'.repeat(n)}`;
		expect(parseLogQuery(nested(LOG_QUERY_LIMITS.maxDepth)).ok).toBe(true);
		expect(error(nested(LOG_QUERY_LIMITS.maxDepth + 1)).message).toContain('levels deep');
		expect(error('-'.repeat(LOG_QUERY_LIMITS.maxDepth + 1) + 'a').message).toContain('levels deep');
		// Alternating AND/OR builds depth without many parens.
		let q = 'a';
		for (let i = 0; i < 9; i++) q = `(${q} OR b${i}) c${i}`;
		expect(error(q).message).toContain('levels deep');
		// A 4000-paren bomb fails cleanly rather than overflowing the stack.
		expect(parseLogQuery('('.repeat(3_999)).ok).toBe(false);
	});
});

// Seeded PRNG so failures reproduce.
function rng(seed: number) {
	let a = seed >>> 0;
	const next = () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
	return {
		next,
		int: (n: number) => Math.floor(next() * n),
		pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
	};
}

describe('property: fuzzed text never throws and canonicalises', () => {
	const TOKENS = [
		'a', 'b', 'OR', 'AND', 'NOT', '-', '(', ')', '"x y"', '"', '\\', '|', ' ', ' ', ' ', 'level:', 'warn', '@k:', 'service:',
		'*', '>=', '5', '/', 're/', ':', 'stats', 'count()', 'by', 'bin(5m)', 'sort', 'limit', '10', ',', 'fields', 'patterns', 'dedup',
		'body', 'replica:', '=', 'resource.x:', 'p95(@d)', 'as', 'n', 'desc',
	];
	test('5,000 random inputs', () => {
		const r = rng(42);
		let ok = 0;
		for (let i = 0; i < 5_000; i++) {
			let q = '';
			const n = 1 + r.int(14);
			for (let j = 0; j < n; j++) q += r.pick(TOKENS);
			let result: ReturnType<typeof parseLogQuery>;
			try {
				result = parseLogQuery(q);
			} catch (thrown) {
				throw new Error(`parseLogQuery threw on ${JSON.stringify(q)}: ${thrown}`);
			}
			if (!result.ok) {
				expect(result.error.start).toBeGreaterThanOrEqual(0);
				expect(result.error.end).toBeGreaterThanOrEqual(result.error.start);
				expect(result.error.end).toBeLessThanOrEqual(q.length);
				continue;
			}
			ok++;
			const formatted = formatLogQuery(result.ast);
			const again = parseLogQuery(formatted);
			if (!again.ok) throw new Error(`canonical ${JSON.stringify(formatted)} of ${JSON.stringify(q)} failed: ${again.error.message}`);
			expect(again.ast).toEqual(result.ast);
			expect(formatLogQuery(again.ast)).toBe(formatted);
		}
		expect(ok).toBeGreaterThan(500);
	});
});
