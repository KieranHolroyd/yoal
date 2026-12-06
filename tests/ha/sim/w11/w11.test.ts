import { describe, expect, test } from 'bun:test';
import { W11World } from './model.ts';
import { generateScenario, powerOffSync, syncNamedDeadRefused } from './schedules.ts';
import { FAMILIES, type Family } from './spec.ts';

function scenarioFor(seed: number, family?: Family) {
	return generateScenario(seed, family ?? (FAMILIES[seed % FAMILIES.length] as Family));
}

describe('W11 automatic promotion (W11-SPEC §4-§5)', () => {
	test('sync names b, b and the primary die: a (unnamed) must not promote', () => {
		const result = new W11World({ seed: 1, scenario: syncNamedDeadRefused(), trace: true }).run();
		expect(result.violations).toEqual([]);
		expect(result.stats.promotions).toBe(0);
		expect(result.stats.candidateAttempts).toBe(0);
		expect(result.trace.some((e) => e.actor === 'a' && e.text.includes('candidate'))).toBe(false);
	});
});

describe('W11 broad sweep', () => {
	test('the 300-schedule sweep has no I3/I11/I12/I13 violation', () => {
		const latencies: number[] = [];
		for (let seed = 1; seed <= 300; seed++) {
			const result = new W11World({ seed, scenario: scenarioFor(seed) }).run();
			const other = result.violations.filter((v) => v.kind !== 'time-to-writable-exceeded');
			expect(other.map((v) => `${v.property}/${v.kind}`)).toEqual([]);
			latencies.push(...result.failoverLatenciesMs);
		}
		const sorted = [...latencies].sort((a, b) => a - b);
		const median = sorted[Math.floor((sorted.length - 1) / 2)] as number;
		expect(median).toBeLessThanOrEqual(25_000);
	});
});

describe('W11 checker validation (deliberately wrong variants)', () => {
	test('I3: the checker is not vacuous', () => {
		const world = new W11World({ seed: 1, scenario: powerOffSync() });
		world.forcePrimaryForTest('a', 1);
		world.forcePrimaryForTest('b', 1);
		const violations = world.checkNowForTest();
		expect(violations.some((v) => v.kind === 'two-primary-same-generation')).toBe(true);
	});
});
