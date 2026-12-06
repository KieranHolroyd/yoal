import { describe, expect, test } from 'bun:test';
import { W9World } from './model.ts';
import { generateScenario, minimalSyncChange } from './schedules.ts';
import { FAMILIES, type Family } from './spec.ts';

function scenarioFor(seed: number, family?: Family) {
	return generateScenario(seed, family ?? (FAMILIES[seed % FAMILIES.length] as Family));
}

describe('W9 model, Revision 1 (W9-SPEC §5.5, §7)', () => {
	test('the old counterexample is now safe: dying before the barrier does not promote', () => {
		const result = new W9World({ seed: 1, scenario: minimalSyncChange(), trace: true }).run();
		expect(result.violations).toEqual([]);
		expect(result.stats.promotions).toBe(0);
		const trace = result.trace.map((e) => e.text).join('\n');
		expect(trace).toContain('open: sync [], syncState changing');
		expect(trace).toContain('kills the primary inside the open transition');
	});

	test('the 300-schedule normal run has no violations', () => {
		for (let seed = 1; seed <= 300; seed++) {
			const result = new W9World({ seed, scenario: scenarioFor(seed) }).run();
			expect(result.violations.map((v) => `${v.property}/${v.kind}`)).toEqual([]);
		}
	});

	test('checker: the I3 pass is not vacuous', () => {
		const world = new W9World({ seed: 1, scenario: minimalSyncChange() });
		world.forcePrimaryForTest('a', 1);
		world.forcePrimaryForTest('b', 1);
		const violations = world.checkNowForTest();
		expect(violations.some((v) => v.kind === 'two-primary-same-generation')).toBe(true);
	});
});
