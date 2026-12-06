import { describe, expect, test } from 'bun:test';
import type { PipelineExpressionContext } from './pipeline.ts';
import {
	evaluateCondition,
	evaluateExpression,
	interpolate,
	PipelineExpressionError,
} from './pipeline-expr.ts';

const ctx: PipelineExpressionContext = {
	yoal: {
		event_name: 'push',
		ref: 'refs/heads/main',
		sha: 'abc123',
		event: {
			issue: { labels: [{ name: 'bug' }, { name: 'help wanted' }] },
			commits: [{ message: 'one' }, { message: 'two' }],
		},
	},
	env: { MY_VAR: 'hello', EMPTY: '' },
	vars: { Region: 'eu' },
	secrets: { TOKEN: 's3cret' },
	inputs: { promote: true, count: 3 },
	matrix: { os: 'linux', node: 20 },
	needs: {
		build: { result: 'success', outputs: { digest: 'sha256:1' } },
		test: { result: 'failure', outputs: {} },
	},
	steps: { 'my-step': { outcome: 'success', conclusion: 'success', outputs: { path: '/tmp/x' } } },
	job: {
		fruits: [
			{ name: 'apple', quantity: 1 },
			{ name: 'orange', quantity: 2 },
			{ name: 'pear', quantity: 1 },
		],
		vegetables: {
			scallions: { colors: ['green', 'white', 'red'], ediblePortions: ['roots', 'stems'] },
			beets: { colors: ['purple', 'red', 'gold'], ediblePortions: ['roots', 'stems'] },
			artichokes: { colors: ['green', 'purple'], ediblePortions: ['hearts', 'stems', 'leaves'] },
		},
	},
};

const ev = (expr: string): unknown => evaluateExpression(expr, ctx);

describe('logical operators', () => {
	test('short-circuits: the right side is not evaluated', () => {
		expect(ev("false && fromJSON('not json')")).toBe(false);
		expect(ev("true || fromJSON('not json')")).toBe(true);
	});
});

describe('property access', () => {
	test('does not reach prototype properties', () => {
		expect(ev('yoal.constructor')).toBe(null);
		expect(ev("yoal['__proto__']")).toBe(null);
		expect(ev('yoal.toString')).toBe(null);
	});
});

describe('evaluateCondition (if:)', () => {
	const ok = { status: { failed: false, cancelled: false } };
	const failed = { status: { failed: true, cancelled: false } };
	const cancelled = { status: { failed: false, cancelled: true } };

	test.each([
		// [condition, status, expected]
		[null, ok, true],
		['true', failed, false], // implicit success() &&
		['failure()', failed, true],
		['always()', cancelled, true],
		["'false'", ok, true], // a non-empty string is truthy
		["${{ yoal.ref }} == 'nope'", ok, true], // GitHub's mixed-text trap: a non-empty string
		["${{ yoal.ref }} == 'nope'", failed, false],
	] as const)('%p (%p) → %p', (condition, options, expected) => {
		expect(evaluateCondition(condition, ctx, options)).toBe(expected);
	});
});

describe('fuzz', () => {
	/** Small deterministic PRNG (mulberry32) so failures reproduce. */
	function rng(seed: number): () => number {
		let a = seed;
		return () => {
			a = (a + 0x6d2b79f5) | 0;
			let t = Math.imul(a ^ (a >>> 15), 1 | a);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}

	const pieces = [
		'yoal', 'github', 'env', 'matrix', 'needs', 'steps', 'job', '.', '.*', '[', ']', '[*]', '(', ')', ',', '!', '==', '!=',
		'<', '<=', '>', '>=', '&&', '||', "'a'", "'it''s'", "''", '1', '-2.5', '0x1f', '1e3', 'NaN', 'null', 'true', 'false',
		'contains(', 'format(', "format('{0}'", 'join(', 'toJSON(', 'fromJSON(', "fromJSON('[1,{\"a\":2}]')", 'success()',
		'always()', 'startsWith(', 'endsWith(', 'hashFiles(', 'fruits', 'name', 'event', ' ', '}}', '${{', '{', '#', "'",
	];

	test('random token soup only ever throws PipelineExpressionError', () => {
		const random = rng(42);
		let evaluated = 0;
		for (let i = 0; i < 5000; i++) {
			const length = 1 + Math.floor(random() * 14);
			let expr = '';
			for (let j = 0; j < length; j++) expr += pieces[Math.floor(random() * pieces.length)];
			for (const run of [
				() => evaluateExpression(expr, ctx, { hashFiles: () => 'h' }),
				() => interpolate(`x ${expr} \${{ ${expr} }}`, ctx),
				() => evaluateCondition(expr, ctx, { status: { failed: random() < 0.5, cancelled: false } }),
			]) {
				try {
					run();
					evaluated++;
				} catch (error) {
					if (!(error instanceof PipelineExpressionError)) throw new Error(`Non-expression error for ${JSON.stringify(expr)}: ${String(error)}`);
				}
			}
		}
		expect(evaluated).toBeGreaterThan(100);
	});

	test('random characters only ever throw PipelineExpressionError', () => {
		const random = rng(7);
		const alphabet = "abcxyz019._-*()[]{}'\"!=<>&|,$# \n\t\\";
		for (let i = 0; i < 5000; i++) {
			const length = Math.floor(random() * 30);
			let expr = '';
			for (let j = 0; j < length; j++) expr += alphabet[Math.floor(random() * alphabet.length)];
			try {
				evaluateExpression(expr, ctx);
				interpolate(expr, ctx);
			} catch (error) {
				if (!(error instanceof PipelineExpressionError)) throw new Error(`Non-expression error for ${JSON.stringify(expr)}: ${String(error)}`);
			}
		}
	});
});
