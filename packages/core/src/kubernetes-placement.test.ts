import { describe, expect, test } from 'bun:test';
import { KubernetesPlacementError, kubernetesRefusals } from './kubernetes.ts';
import { ValidationError } from './errors.ts';

const node = (id: string, extra: Partial<{ problem: string | null; edgeOrControl: boolean; machineSubnet: string | null }> = {}) => ({
	id,
	name: id,
	problem: null,
	edgeOrControl: false,
	machineSubnet: '10.42.0.0/24',
	...extra,
});

describe('kubernetes placement refusals (D470)', () => {
	test('lists a reason for every refused node, not just the first', () => {
		const refusals = kubernetesRefusals(
			[
				node('a', { problem: 'Node "a" does not have the Kubernetes component. Install it from Platform → Kubernetes component.' }),
				node('b', { problem: 'Node "b" is dedicated to another organisation\'s clusters.' }),
				node('c', { edgeOrControl: true }),
				node('d', { machineSubnet: null }),
				node('e'),
			],
			{ multiNode: true, singleNode: false },
		);
		expect(refusals.map((row) => row.nodeId)).toEqual(['a', 'b', 'c', 'd']);
		expect(refusals[0]!.reason).toStartWith('does not have the Kubernetes component');
		expect(refusals[1]!.reason).toBe("is dedicated to another organisation's clusters");
		expect(refusals[2]!.reason).toContain('ingress or control');
		expect(refusals[3]!.reason).toContain('machine subnets');
	});

	test('single-node clusters ignore machine subnets, and a one-node install may use its edge', () => {
		const refusals = kubernetesRefusals([node('edge', { edgeOrControl: true }), node('w', { machineSubnet: null })], {
			multiNode: false,
			singleNode: true,
		});
		expect(refusals).toEqual([]);
	});

	test('the error keeps a short headline and carries every row', () => {
		const error = new KubernetesPlacementError('No node can take this cluster.', [
			{ nodeId: 'a', name: 'a', reason: 'does not offer the userns tier' },
			{ nodeId: 'b', name: 'b', reason: 'is an ingress or control node; name it explicitly to use it' },
		]);
		expect(error).toBeInstanceOf(ValidationError);
		expect(error.headline).toBe('No node can take this cluster.');
		expect(error.message).toContain('a: does not offer the userns tier; b: is an ingress');
		expect(error.issues).toHaveLength(2);
	});
});
