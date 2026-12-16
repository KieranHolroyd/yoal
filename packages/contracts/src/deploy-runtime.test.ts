import { describe, expect, test } from 'bun:test';
import {
	applyEnvOverrides,
	envOverridesIssues,
	envOverridesSchema,
	envScopeFor,
	envScopeSchema,
	envScopeLabel,
} from './deploy-runtime.ts';
import { workloadSpecSchema } from './workload.ts';

describe('environment variable overrides (D384)', () => {
	const base = {
		env: { A: '1', B: '2', TOKEN_FILE: 'x' },
		secrets: [
			{ name: 'S', delivery: 'env' as const },
			{ name: 'K', delivery: 'file' as const },
		],
	};

	test('empty overrides return the base itself', () => {
		const merged = applyEnvOverrides(base, envOverridesSchema.parse({}));
		expect(merged.env).toBe(base.env);
		expect(merged.secrets).toBe(base.secrets);
	});

	test('unset, plain and secret overrides replace whatever the base had under a name', () => {
		const merged = applyEnvOverrides(
			base,
			envOverridesSchema.parse({
				unset: ['B'],
				env: { S: 'plain-now', C: '3' },
				secrets: [{ name: 'A', version: 2 }, { name: 'TOKEN', delivery: 'file' }],
			}),
		);
		expect(merged.env).toEqual({ S: 'plain-now', C: '3' });
		expect(merged.secrets).toEqual([
			{ name: 'K', delivery: 'file' },
			{ name: 'A', version: 2, delivery: 'env' },
			{ name: 'TOKEN', delivery: 'file' },
		]);
		// The base is never mutated.
		expect(base.env).toEqual({ A: '1', B: '2', TOKEN_FILE: 'x' });
	});

	test('a name set twice in one scope is an issue', () => {
		expect(envOverridesIssues(envOverridesSchema.parse({ unset: ['A'], env: { A: '1' } }))).toHaveLength(1);
		expect(envOverridesIssues(envOverridesSchema.parse({ env: { S: '1' }, secrets: [{ name: 'S' }] }))).toHaveLength(1);
		expect(envOverridesIssues(envOverridesSchema.parse({ env: { A: '1' }, secrets: [{ name: 'S' }] }))).toEqual([]);
	});

	test('scopes', () => {
		expect(envScopeFor({ slug: 'production', isProduction: true }, true)).toBe('production');
		expect(envScopeFor({ slug: 'production', isProduction: true }, false)).toBe('preview');
		expect(envScopeFor({ slug: 'staging', isProduction: false }, false)).toBe('env:staging');
		expect(envScopeSchema.safeParse('env:staging').success).toBe(true);
		expect(envScopeSchema.safeParse('env:Bad Slug').success).toBe(false);
		expect(envScopeSchema.safeParse('staging').success).toBe(false);
		expect(envScopeLabel('env:staging', 'Staging')).toBe('Staging');
		expect(envScopeLabel(null)).toBe('Production');
	});
});

describe('health settings (D381)', () => {
	test('optional, and the interval cannot exceed the timeout', () => {
		const plain = workloadSpecSchema.parse({ runtime: 'process' });
		expect(plain.healthTimeoutSeconds).toBeUndefined();
		expect(plain.healthIntervalSeconds).toBeUndefined();
		expect(workloadSpecSchema.safeParse({ runtime: 'process', healthTimeoutSeconds: 60, healthIntervalSeconds: 5 }).success).toBe(true);
		expect(workloadSpecSchema.safeParse({ runtime: 'process', healthTimeoutSeconds: 5, healthIntervalSeconds: 6 }).success).toBe(false);
		expect(workloadSpecSchema.safeParse({ runtime: 'process', healthTimeoutSeconds: 0 }).success).toBe(false);
	});
});
