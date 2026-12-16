import { describe, expect, test } from 'bun:test';
import { checkLogRegex, logRegexSource } from './log-query.ts';
import { logRegexSubject } from './log-regex.ts';

const ATTACKS = [
	'(a|a)*$',
	'(a|aa)*c',
	'(a|b)+$',
	'(ab|a)*?c',
	'(a|b){2,}',
	'(a+)+',
	'(a*)*$',
	'(.*)*x',
	'(a+)?b',
	'(\\w+\\s?)*$',
	'a*a*a*a*a*a*c',
	'a*a*a*c',
	'.*.*x',
	'.*x.*y',
	'a.*a.*c',
	'\\w+\\w+c',
	'\\d+\\d*x',
	'x.*y.*z',
	`${'a?'.repeat(24)}${'a'.repeat(24)}`,
	'a(?=b)',
	'(?<!x)a',
	'(a)\\1',
];

const COMMON = [
	'time(out|d out)',
	'\\d{3}ms',
	'user=\\w+',
	'^GET .* 500$',
	'[a-f0-9]{8}',
	'(?i)timeout',
	'error.*timeout',
	'\\d+ms.*slow',
	'user=\\w+ .*err',
	'(GET|POST|PUT|PATCH|DELETE) .* 5\\d\\d',
	'(\\d{1,3}\\.){3}\\d{1,3}',
	'\\w+@\\w+\\.com',
	'"status":5\\d\\d',
	'(ab)+c[+*]\\+',
	'^\\[[A-Z]+\\]',
	'[^"]*"',
];

// Lines built to make backtracking engines work hardest on each shape.
const ADVERSARIAL = ['a', 'x', 'ab', 'xy', '1', ' a', 'a=', 'a1', 'aa1.', 'GET ', 'a\t'].map((unit) => unit.repeat(Math.ceil(16_384 / unit.length)));

describe('safe regex subset', () => {
	test('rejects catastrophic and polynomial shapes', () => {
		for (const pattern of ATTACKS) expect([pattern, checkLogRegex(pattern)]).not.toEqual([pattern, null]);
		expect(checkLogRegex('(a|a)*$')).toContain('may not contain `|`');
		expect(checkLogRegex('(a+)?b')).toStartWith('Nested repetition');
		expect(checkLogRegex('a*a*a*c')).toContain('At most 2 unbounded');
		expect(checkLogRegex('.*x.*y')).toContain('backtrack');
		expect(checkLogRegex('a(?=b)')).toBe('Lookaround is not supported (RE2)');
		expect(checkLogRegex('(a)\\1')).toBe('Backreferences are not supported (RE2)');
	});

	test('timing guard: every accepted pattern stays fast on adversarial 16 KiB lines', () => {
		let worst = 0;
		let worstPattern = '';
		for (const pattern of [...COMMON, '\\d{1,3}.*x', '.*c', '\\w+c', 'a+b+c', 'a{1,100}a{1,100}c']) {
			expect(checkLogRegex(pattern)).toBeNull();
			const { source, flags } = logRegexSource(pattern);
			const re = new RegExp(source, flags);
			for (const line of ADVERSARIAL) {
				const subject = logRegexSubject(line);
				// Best of three, so a GC pause or a noisy CI neighbour is not mistaken for backtracking.
				let took = Infinity;
				for (let run = 0; run < 3; run++) {
					const started = performance.now();
					re.test(subject);
					took = Math.min(took, performance.now() - started);
				}
				if (took > worst) {
					worst = took;
					worstPattern = pattern;
				}
			}
		}
		// The budget allows roughly 8 × 2048² steps (about 10 ms here, 50+ ms on shared CI runners);
		// catastrophic backtracking on these lines takes seconds, so 200 ms still catches it.
		expect({ worstPattern, slow: worst > 200 }).toEqual({ worstPattern, slow: false });
	});
});
