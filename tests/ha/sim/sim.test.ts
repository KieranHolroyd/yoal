import { describe, expect, test } from 'bun:test';
import { MUTANTS } from './fixtures/mutants.ts';
import { loadModule, profileNamed, runBatch } from './harness.ts';
import { type Violation } from './world.ts';

// A fixed seed range. run.ts defaults to 500 runs; ha-sim CI runs 2000. The planted bug is first
// caught at seed 8 and in 201 of seeds 1–2000, so 200 seeds is a safe in-test margin.
const SEEDS = { firstSeed: 1, runs: 200 };
const profile = profileNamed('default');

/**
 * Each mutant of ha-lease.ts (fixtures/mutants.ts), the first default-profile seed that catches it
 * and the property it breaks. `bun tests/ha/sim/run.ts --module mutant:<name> --runs 2000` gives the
 * full catch rate (README). Only the search up to the first catch runs here, to keep the suite fast.
 */
const CAUGHT: Record<string, { firstSeed: number; property: Violation['property'] }> = {
	'no-observe-wait': { firstSeed: 169, property: 'I1s' },
	'fence-29s': { firstSeed: 2, property: 'I13' },
	'holds-ignores-fence': { firstSeed: 40, property: 'I13' },
	'fence-wall-clock': { firstSeed: 27, property: 'I13' },
};

describe('lease simulator (HA-PLAN W1, CLUSTERING §19.1)', () => {
	test('the real ha-lease.ts holds I1, I2 and I13 on the default profile', async () => {
		const { module } = await loadModule('real');
		const batch = await runBatch({ module, profile, ...SEEDS });
		expect(batch.runs).toBe(SEEDS.runs);
		expect(batch.failures.map((f) => `${f.seed}: ${f.violation?.property} ${f.violation?.message}`)).toEqual([]);
		expect(batch.takeovers).toBeGreaterThan(50); // the schedules really move the lease around
	});

	for (const [name, expected] of Object.entries(CAUGHT)) {
		test(`mutant ${name} (${MUTANTS[name]?.description}) is caught`, async () => {
			const { module } = await loadModule(`mutant:${name}`);
			const batch = await runBatch({ module, profile, firstSeed: 1, runs: expected.firstSeed, stopAfterFailures: 1 });
			expect(batch.failures.map((f) => `${f.seed} ${f.violation?.property}`)).toEqual([`${expected.firstSeed} ${expected.property}`]);
		});
	}
});
