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

	test('auto never falls back to an offline or draining edge', () => {
		const full = { ...homelab, reservedMemoryMb: homelab.sliceMemoryMb };
		for (const status of ['offline', 'draining'] as const) {
			const decision = resolvePlacement({
				runtime: 'process',
				requested: 'auto',
				memoryMb: 256,
				edgeNodeId: edge.id,
				candidates: [{ ...edge, status }, full],
			});
			expect(decision.ok).toBe(false);
		}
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

describe('taints, tolerations and maintenance (D452, D454)', () => {
	const edge = node({ id: 'nod_edge', name: 'edge', mode: 'edge', sliceMemoryMb: 1024 });
	const gpu = node({
		id: 'nod_gpu',
		name: 'gpu-box',
		sliceMemoryMb: 8192,
		taints: [{ key: 'gpu', value: 'true', effect: 'NoSchedule' }],
	});
	const plain = node({ id: 'nod_plain', name: 'plain', sliceMemoryMb: 2048 });
	const base = {
		runtime: 'process' as const,
		requested: 'auto',
		memoryMb: 128,
		edgeNodeId: edge.id,
	};

	test('auto skips a NoSchedule-tainted node, even when it has the most room', () => {
		const decision = resolvePlacement({ ...base, candidates: [edge, gpu, plain] });
		expect(decision).toMatchObject({ ok: true, nodeId: plain.id });
		// A refusal lists the tainted node with the taint as its reason.
		const refused = resolvePlacement({ ...base, memoryMb: 4096, candidates: [edge, gpu, plain] });
		expect(refused.ok).toBe(false);
		if (!refused.ok) {
			expect(refused.rejections).toEqual([{ nodeId: gpu.id, name: 'gpu-box', reason: 'has taint gpu=true:NoSchedule, which this workload does not tolerate' }]);
			expect(refused.message).toContain('Not offered: gpu-box has taint gpu=true:NoSchedule');
		}
	});

	test('a matching toleration admits the tainted node (on the request or in the spec)', () => {
		expect(resolvePlacement({ ...base, candidates: [edge, gpu, plain], tolerations: [{ key: 'gpu', value: 'true' }] })).toMatchObject({
			ok: true,
			nodeId: gpu.id,
		});
		// A key-only toleration tolerates any value.
		expect(resolvePlacement({ ...base, candidates: [edge, gpu, plain], spec: { tolerations: [{ key: 'gpu' }] } })).toMatchObject({
			ok: true,
			nodeId: gpu.id,
		});
		// A different value does not.
		expect(resolvePlacement({ ...base, candidates: [edge, gpu, plain], tolerations: [{ key: 'gpu', value: 'false' }] })).toMatchObject({
			ok: true,
			nodeId: plain.id,
		});
	});

	test('pinning a tainted node is refused with the taint in the message', () => {
		const decision = resolvePlacement({ ...base, requested: gpu.id, candidates: [edge, gpu, plain] });
		expect(decision.ok).toBe(false);
		if (!decision.ok) expect(decision.message).toBe('Node "gpu-box" has taint gpu=true:NoSchedule, which this workload does not tolerate.');
	});

	test('PreferNoSchedule only lowers the preference', () => {
		const soft = { ...gpu, taints: [{ key: 'gpu', value: 'true', effect: 'PreferNoSchedule' as const }] };
		expect(resolvePlacement({ ...base, candidates: [edge, soft, plain] })).toMatchObject({ ok: true, nodeId: plain.id });
		// The only worker with room is still used.
		expect(resolvePlacement({ ...base, memoryMb: 4096, candidates: [edge, soft, plain] })).toMatchObject({ ok: true, nodeId: soft.id });
	});

	test('maintenance refuses new work and names the reason', () => {
		const resting = { ...plain, maintenance: 'kernel upgrade' };
		const decision = resolvePlacement({ ...base, requested: plain.id, candidates: [edge, resting] });
		expect(decision.ok).toBe(false);
		if (!decision.ok) expect(decision.message).toBe('Node "plain" is in maintenance (kernel upgrade).');
		// No toleration overrides maintenance.
		expect(resolvePlacement({ ...base, candidates: [edge, resting], tolerations: [{ key: 'gpu' }] })).toMatchObject({ ok: true, nodeId: edge.id });
	});

	test('a workload already on the node stays there (maintenance moves nothing)', () => {
		const resting = { ...plain, maintenance: 'disk swap' };
		expect(resolvePlacement({ ...base, requested: plain.id, stayNodeId: plain.id, candidates: [edge, resting] })).toMatchObject({
			ok: true,
			nodeId: plain.id,
		});
	});

	test('when every node is blocked the refusal lists each node and why', () => {
		const edgeTainted = { ...edge, taints: [{ key: 'edge-only', effect: 'NoSchedule' as const }] };
		const decision = resolvePlacement({ ...base, candidates: [edgeTainted, gpu, { ...plain, maintenance: 'moving racks' }] });
		expect(decision.ok).toBe(false);
		if (!decision.ok) {
			expect(decision.message).toStartWith('No node can take new work:');
			expect(decision.message).toContain('gpu-box has taint gpu=true:NoSchedule');
			expect(decision.message).toContain('plain is in maintenance (moving racks)');
		}
	});
});
