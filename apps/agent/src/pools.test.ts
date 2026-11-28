import { describe, expect, test } from 'bun:test';
import { desiredStateSchema, type PoolDesired, type PoolStatus } from '@yoal/contracts';
import { PoolRunner, type HelperPoolApi } from './pools.ts';

const ID = 'dpl_0123456789abcdef01234567';

function pool(patch: Partial<PoolDesired> = {}): PoolDesired {
	return {
		id: ID,
		name: 'media',
		role: 'primary',
		generation: 1,
		release: { version: '0.20.0', repo: 'owner/yoal' },
		branches: [{ diskId: 'dsk_fast', tier: 'fast' }],
		tiering: { enabled: true, fastHighWatermark: 0.85, fastLowWatermark: 0.7, promoteAfterHits: 2, minResidencySeconds: 600, moverRateMBps: 200 },
		minFreeGb: 10,
		cluster: null,
		...patch,
	};
}

function state(extra: Record<string, unknown>) {
	return desiredStateSchema.parse({
		version: 1,
		nodeId: 'node_a',
		agentVersion: '0.1.0',
		generatedAt: new Date(0).toISOString(),
		contentDomain: 'sites.test',
		platformOrigin: 'https://control.test',
		sliceMemoryMb: 1024,
		sliceCpuWeight: 200,
		releases: [],
		routes: [],
		...extra,
	});
}

function running(id = ID): PoolStatus {
	return {
		poolId: id,
		generation: 1,
		state: 'running',
		error: null,
		version: '0.20.0',
		mounted: true,
		role: 'single',
		epoch: null,
		passthrough: true,
		openFiles: 0,
		trackedFiles: 0,
		branches: [],
		mover: null,
		replicas: [],
		voters: [],
		degraded: [],
		following: null,
		behindOps: null,
		lastHeardAt: null,
	};
}

function harness() {
	const calls: string[] = [];
	let now = 0;
	let tokenFetches = 0;
	const helper: HelperPoolApi = {
		async applyPools(input) {
			calls.push(`apply:${input.pools.map((p) => p.id).join(',')}:${Object.keys(input.tokens).join(',')}`);
			return input.pools.map((p) => running(p.id));
		},
		async poolStatus(ids) {
			calls.push(`status:${ids.join(',')}`);
			return ids.map((id) => running(id));
		},
		async poolBench(task, token) {
			calls.push(`bench:${task.kind}:${token ?? '-'}`);
			return {
				direct: null,
				seqWriteMBps: 1,
				seqReadMBps: 2,
				randReadIops: 3,
				flushP50Ms: 4,
				flushP99Ms: 5,
				rttP50Ms: null,
				rttP99Ms: null,
				uploadGbps: null,
				downloadGbps: null,
				error: null,
			};
		},
	};
	const runner = new PoolRunner({
		helper,
		nodeId: () => 'node_a',
		controlUrl: 'https://control.test',
		nodeToken: () => 'node-token',
		now: () => now,
		fetch: (async (url: string, init?: RequestInit) => {
			tokenFetches += 1;
			expect(url).toBe('https://control.test/api/agent/pool-state');
			expect((init?.headers as Record<string, string>).authorization).toBe('Bearer node-token');
			return new Response(JSON.stringify({ tokens: { [ID]: 't'.repeat(43) } }));
		}) as unknown as typeof fetch,
	});
	return { runner, calls, tick: (ms: number) => (now += ms), tokenFetches: () => tokenFetches };
}

describe('PoolRunner', () => {
	test('does nothing at all while desired state has no pools field', async () => {
		const { runner, calls } = harness();
		const off = state({});
		expect(off.pools).toBeUndefined();
		await runner.reconcile(off);
		expect(calls).toEqual([]);
		expect(runner.statuses(off)).toBeUndefined();
	});

	test('applies on change and once a minute, and only reads status in between', async () => {
		const { runner, calls, tick } = harness();
		const on = state({ pools: [pool()] });
		await runner.reconcile(on);
		await runner.reconcile(on);
		tick(61_000);
		await runner.reconcile(on);
		await runner.reconcile(state({ pools: [pool({ generation: 2 })] }));
		expect(calls).toEqual([`apply:${ID}:`, `status:${ID}`, `apply:${ID}:`, `apply:${ID}:`]);
		expect(runner.statuses(on)).toHaveLength(1);
		// An empty list still reaches the helper, which stops what it ran.
		await runner.reconcile(state({ pools: [] }));
		expect(calls.at(-1)).toBe('apply::');
	});

	test('fetches tokens only for clustered pools, and caches them', async () => {
		const { runner, calls, tokenFetches, tick } = harness();
		const clustered = pool({
			cluster: { listen: '10.47.0.2:19940', leaseSeconds: 10, syncTimeoutSeconds: 5, peers: [] },
		});
		await runner.reconcile(state({ pools: [clustered] }));
		tick(61_000);
		await runner.reconcile(state({ pools: [clustered] }));
		expect(calls).toEqual([`apply:${ID}:${ID}`, `apply:${ID}:${ID}`]);
		expect(tokenFetches()).toBe(1);
	});

	test('runs speed tests one at a time and reports each once', async () => {
		const { runner, calls } = harness();
		const desired = state({
			pools: [pool()],
			poolBenchTasks: [{ kind: 'disk', id: 'b1', poolId: ID, sizeMb: 512, seconds: 5 }],
		});
		await runner.runBench(desired);
		expect(runner.runBench(desired)).toBeNull();
		const [result] = runner.benchResults();
		expect(result).toMatchObject({ taskId: 'b1', status: 'succeeded', seqReadMBps: 2 });
		runner.acknowledgeBench([result!]);
		expect(runner.benchResults()).toEqual([]);
		expect(calls).toEqual(['bench:disk:-']);
	});
});
