import { describe, expect, test } from 'bun:test';
import { nodeRolloutOptionsSchema, type NodeRolloutOptions } from '@yoal/contracts';
import {
	exposedGroups,
	planRollout,
	resolveRolloutOptions,
	type RolloutFacts,
	type RolloutFleetNode,
} from './node-rollout-plan.ts';

const node = (id: string, extra: Partial<RolloutFleetNode> = {}): RolloutFleetNode => ({
	id,
	name: id,
	zone: null,
	roles: ['compute', 'data'],
	online: true,
	agentVersion: '0.7.0',
	canUpdate: true,
	guarded: true,
	current: false,
	singleCopies: 0,
	...extra,
});

const options = (input: Partial<NodeRolloutOptions> = {}) =>
	resolveRolloutOptions(nodeRolloutOptionsSchema.parse(input));

const waves = (facts: RolloutFacts, input: Partial<NodeRolloutOptions> = {}) =>
	planRollout(facts, options(input)).waves.map((wave) => wave.nodeIds);

describe('fleet rollout planning (CLUSTERING §3.11)', () => {
	test('availability never puts every member of a redundant group in one wave', () => {
		const facts: RolloutFacts = {
			nodes: [
				node('edge-1', { roles: ['ingress', 'compute'] }),
				node('edge-2', { roles: ['ingress', 'compute'] }),
				node('w1'),
				node('w2'),
				node('w3'),
				node('w4'),
			],
			groups: [
				{ key: 'ingress', nodeIds: ['edge-1', 'edge-2'] },
				{ key: 'workload:web', nodeIds: ['w1', 'w2'] },
				{ key: 'database:main', nodeIds: ['w3', 'w4'] },
			],
		};
		const plan = waves(facts, { strategy: 'availability' });
		for (const wave of plan) {
			const set = new Set(wave);
			expect(exposedGroups(set, facts)).toEqual([]);
		}
		expect(plan.flat().sort()).toEqual(['edge-1', 'edge-2', 'w1', 'w2', 'w3', 'w4']);
		// Ingress nodes go last, after the rest of the fleet has proven the release.
		expect(plan.at(-1)).toContain('edge-2');
	});
});
