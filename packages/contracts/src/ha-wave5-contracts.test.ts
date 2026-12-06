import { describe, expect, test } from 'bun:test';
import { OPT_IN_FEATURES } from './features.ts';
import { HA_INIT_FLAGS } from './ha-init.ts';

/** Wave 5 foundation contracts (docs/build-plan/HA-WAVE-5.md, HA-PLAN H26/H27, §8). */

describe('ha init profile plans', () => {
	test('every flag ha init manages is a registered opt-in flag', () => {
		for (const name of HA_INIT_FLAGS) expect(OPT_IN_FEATURES.has(name)).toBe(true);
	});
});
