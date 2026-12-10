import { describe, expect, test } from 'bun:test';
import { planReplicas } from './replicas.ts';

const node = (id: string, zone: string, freeMemoryMb: number, status = 'online') => ({
	id,
	name: id,
	zone,
	status,
	freeMemoryMb,
});

describe('replica planner', () => {
	test('existing copies keep their node and index; only the missing ones are placed', () => {
		const decision = planReplicas({
			count: 3,
			memoryMb: 256,
			spread: 'node',
			reason: 'scale',
			existing: [
				{ index: 0, nodeId: 'c' },
				{ index: 1, nodeId: 'a' },
			],
			candidates: [node('a', 'cloud', 1024), node('b', 'home', 2048), node('c', 'home', 512)],
		});
		expect(decision.ok).toBe(true);
		if (!decision.ok) return;
		expect(decision.plan.assignments.map((item) => [item.index, item.nodeId])).toEqual([[0, 'c'], [1, 'a'], [2, 'b']]);
		expect(decision.kept).toEqual([0, 1]);
		expect(decision.placed).toEqual([2]);
		expect(decision.plan.assignments[2]!.reason).toStartWith('scale');
	});

	test('a copy on an offline node is re-placed, and a scale-down keeps the lowest indices', () => {
		const replaced = planReplicas({
			count: 2,
			memoryMb: 128,
			spread: 'node',
			existing: [
				{ index: 0, nodeId: 'a' },
				{ index: 1, nodeId: 'gone' },
			],
			candidates: [node('a', 'cloud', 1024), node('b', 'home', 512), node('gone', 'home', 512, 'offline')],
		});
		expect(replaced.ok && replaced.plan.assignments.map((item) => [item.index, item.nodeId])).toEqual([[0, 'a'], [1, 'b']]);

		const fewer = planReplicas({
			count: 1,
			memoryMb: 128,
			spread: 'node',
			existing: [
				{ index: 1, nodeId: 'b' },
				{ index: 0, nodeId: 'a' },
			],
			candidates: [node('a', 'cloud', 1024), node('b', 'home', 512)],
		});
		expect(fewer.ok && fewer.plan.assignments.map((item) => item.index)).toEqual([0]);
	});
});

describe('replica planner refusals', () => {
	test('nodes the caller left out are named with their reason', () => {
		const decision = planReplicas({
			count: 2,
			memoryMb: 128,
			spread: 'node',
			candidates: [node('a', 'z1', 1024)],
			excluded: [{ nodeId: 'b', name: 'b', reason: 'port 3000 is used by "web"' }],
		});
		expect(decision.ok).toBe(false);
		if (decision.ok) return;
		expect(decision.message).toContain('b: port 3000 is used by "web"');
		expect(decision.refusals.map((row) => row.nodeId)).toEqual(['b', 'a']);
	});
});
