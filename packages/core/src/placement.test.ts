import { describe, expect, test } from 'bun:test';
import { resolvePlacement, type PlacementCandidate } from './placement.ts';

const node = (overrides: Partial<PlacementCandidate> & { id: string }): PlacementCandidate => ({
	mode: 'worker',
	status: 'online',
	sliceMemoryMb: 1024,
	reservedMemoryMb: 0,
	name: overrides.id,
	...overrides,
});

describe('resolvePlacement', () => {
	const edge = node({ id: 'nod_edge', name: 'edge', mode: 'edge', sliceMemoryMb: 1024 });
	const homelab = node({ id: 'nod_home', name: 'homelab', sliceMemoryMb: 4096 });
	const small = node({ id: 'nod_small', name: 'small', sliceMemoryMb: 512, reservedMemoryMb: 256 });

	test('auto prefers the worker with the most free budget', () => {
		const decision = resolvePlacement({
			runtime: 'process',
			requested: 'auto',
			memoryMb: 256,
			edgeNodeId: edge.id,
			candidates: [edge, homelab, small],
		});
		expect(decision).toMatchObject({ ok: true, nodeId: homelab.id, mode: 'worker' });
	});

	test('rejects a deploy that would exceed the node budget', () => {
		const decision = resolvePlacement({
			runtime: 'process',
			requested: homelab.id,
			memoryMb: 5000,
			edgeNodeId: edge.id,
			candidates: [edge, homelab],
		});
		expect(decision.ok).toBe(false);
		if (!decision.ok) expect(decision.message).toContain('5000 MB');
	});

	test('never places an app on a draining node', () => {
		const decision = resolvePlacement({
			runtime: 'process',
			requested: homelab.id,
			memoryMb: 128,
			edgeNodeId: edge.id,
			candidates: [edge, { ...homelab, status: 'draining' }],
		});
		expect(decision.ok).toBe(false);
	});
});

describe('placement spec', () => {
	const edge = node({ id: 'nod_edge', name: 'edge', mode: 'edge', zone: 'cloud-a', roles: ['ingress', 'control', 'compute', 'data'], labels: { 'yoal.io/arch': 'arm64' } });
	const cloud = node({ id: 'nod_cloud', name: 'cloud-b', zone: 'cloud-b', roles: ['compute', 'data'], labels: { tier: 'critical' }, volumeClasses: ['fast'] });
	const home = node({ id: 'nod_home', name: 'home', zone: 'home', roles: ['compute', 'data', 'build'], labels: { tier: 'bulk' }, volumeClasses: ['bulk', 'remote'], sliceMemoryMb: 4096 });

	const base = {
		runtime: 'process' as const,
		requested: 'auto',
		memoryMb: 128,
		edgeNodeId: edge.id,
		candidates: [edge, cloud, home],
	};

	test('spread zones rejects a zone that already holds a replica', () => {
		expect(resolvePlacement({ ...base, spec: { spread: 'zone' }, replicaZones: ['cloud-b'] })).toMatchObject({
			ok: true,
			nodeId: home.id,
		});
	});
});
