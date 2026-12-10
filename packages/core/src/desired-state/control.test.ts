import { describe, expect, test } from 'bun:test';
import type { CoreContext } from '../context.ts';
import { ControlState } from './control.ts';

const flagsOff = { CONTROL_STANDBY: false } as never;
const flagsOn = { CONTROL_STANDBY: true } as never;

function context(options: {
	enabled: boolean;
	controlNodeId?: string;
	addresses?: Array<{ nodeId: string; url: string }>;
	holder?: string | null;
	epoch?: number;
}) {
	return {
		config: {
			features: options.enabled ? flagsOn : flagsOff,
			platformOrigin: 'https://control.example.com',
			controlAddresses: options.addresses,
		},
		controlPlane: {
			snapshot: () => (options.holder === undefined ? null : { lease: { holderNodeId: options.holder } }),
			epochForDesiredState: async () => options.epoch ?? 0,
		},
	} as unknown as CoreContext;
}

function part(ctx: CoreContext, allNodes: Array<{ id: string; status: string; rolesJson: string; mode: string; publicAddress: string | null; privateAddress: string | null }>) {
	return new ControlState({
		ctx,
		node: allNodes[0]!,
		allNodes,
	} as never);
}

const nodes = [
	{ id: 'nod_b', status: 'online', rolesJson: '["control"]', mode: 'worker', publicAddress: 'b.test', privateAddress: '10.0.0.2' },
	{ id: 'nod_a', status: 'online', rolesJson: '["control"]', mode: 'edge', publicAddress: 'a.test', privateAddress: '10.0.0.1' },
];

describe('control-plane desired state (W9-SPEC §4.4)', () => {
	test('on: the lease holder is first and the epoch comes from the control plane', async () => {
		const desired = await part(
			context({ enabled: true, holder: 'nod_b', epoch: 7, addresses: [
				{ nodeId: 'nod_a', url: 'https://a.example.com' },
				{ nodeId: 'nod_b', url: 'https://b.example.com' },
			] }),
			nodes,
		).desired();
		expect(desired).toEqual({
			epoch: 7,
			nodes: [
				{ nodeId: 'nod_b', url: 'https://b.example.com', zone: 'default' },
				{ nodeId: 'nod_a', url: 'https://a.example.com', zone: 'default' },
			],
		});
	});

	test('an edge with no stored roles still counts as a control node', async () => {
		const desired = await part(context({ enabled: true, holder: 'nod_a' }), [
			{ id: 'nod_a', status: 'online', rolesJson: null as unknown as string, mode: 'edge', publicAddress: 'a.test', privateAddress: '10.0.0.1' },
			{ id: 'nod_c', status: 'online', rolesJson: '["ingress","compute"]', mode: 'worker', publicAddress: 'c.test', privateAddress: '10.0.0.3' },
		]).desired();
		expect(desired?.nodes.map((entry) => entry.nodeId)).toEqual(['nod_a']);
	});
});
