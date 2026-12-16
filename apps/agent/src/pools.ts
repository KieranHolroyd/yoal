import {
	poolAgentStateSchema,
	type DesiredState,
	type PoolBenchResult,
	type PoolBenchTask,
	type PoolDesired,
	type PoolStatus,
} from '@yoal/contracts';

/**
 * Disk pools on this node (docs/POOLFS.md §7, D268).
 *
 * Desired state lists the pools this node takes part in only while `DISK_POOLS` is on; when the
 * field is absent the runner does nothing at all, so turning the flag off never stops a pool that
 * apps keep data on. With the field present the runner:
 *
 * - fetches each clustered pool's token from `/api/agent/pool-state` (never in desired state),
 * - hands the pools to the helper's `/v1/pool/apply` whenever they change, and at least once a
 *   minute so a daemon that stopped (or a node that rebooted) comes back once its disks are,
 * - reads each daemon's status for the heartbeat in between,
 * - runs `poolBenchTasks` one at a time, like the disk profiles.
 */

export interface HelperPoolApi {
	applyPools(
		input: { nodeId: string; pools: PoolDesired[]; tokens: Record<string, string> },
		signal?: AbortSignal,
	): Promise<PoolStatus[]>;
	poolStatus(ids: string[], signal?: AbortSignal): Promise<PoolStatus[]>;
	poolBench(
		task: PoolBenchTask,
		token: string | null,
		signal?: AbortSignal,
	): Promise<Omit<PoolBenchResult, 'taskId' | 'status'>>;
}

export interface PoolRunnerOptions {
	helper: HelperPoolApi;
	nodeId: () => string;
	controlUrl: string;
	nodeToken: () => string;
	fetch?: typeof fetch;
	now?: () => number;
	log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/** Re-apply at least this often, so a stopped daemon is started again. */
const REAPPLY_MS = 60_000;
/** Tokens are re-read this often (a rotation, or a pool that gained members). */
const TOKEN_TTL_MS = 10 * 60_000;

export class PoolRunner {
	private readonly fetch: typeof fetch;
	private readonly now: () => number;
	private readonly log: NonNullable<PoolRunnerOptions['log']>;
	private lastKey = '';
	private lastPoolsRef: readonly PoolDesired[] | null = null;
	private lastPoolsKey = '';
	private lastApplyAt = 0;
	private tokens: { at: number; ids: string; value: Record<string, string> } | null = null;
	private current: PoolStatus[] = [];
	private readonly pendingBench = new Map<string, PoolBenchResult>();
	private readonly finishedBench = new Set<string>();
	private benchActive: string | null = null;

	constructor(private readonly options: PoolRunnerOptions) {
		this.fetch = options.fetch ?? fetch;
		this.now = options.now ?? Date.now;
		this.log = options.log ?? (() => undefined);
	}

	/** One round: apply when needed, else refresh status. Never throws. */
	async reconcile(state: DesiredState, signal?: AbortSignal): Promise<void> {
		const pools = state.pools;
		if (pools === undefined) {
			// The flag is off (or the control plane predates pools): hands off, report nothing.
			this.current = [];
			return;
		}
		try {
			let key: string;
			if (this.lastPoolsRef === pools) {
				key = this.lastPoolsKey;
			} else {
				key = JSON.stringify(pools);
				this.lastPoolsRef = pools;
				this.lastPoolsKey = key;
			}
			const due = key !== this.lastKey || this.now() - this.lastApplyAt >= REAPPLY_MS;
			if (due) {
				const tokens = await this.tokensFor(pools, signal);
				this.current = await this.options.helper.applyPools({ nodeId: this.options.nodeId(), pools, tokens }, signal);
				if (key !== this.lastKey) this.log('info', `Applied ${pools.length} disk pool${pools.length === 1 ? '' : 's'}`);
				this.lastKey = key;
				this.lastApplyAt = this.now();
			} else if (pools.length) {
				this.current = await this.options.helper.poolStatus(pools.map((pool) => pool.id), signal);
			} else this.current = [];
		} catch (error) {
			const message = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
			this.log('warn', `Disk pools: ${message}`);
			// Keep reporting each pool, as failed, so the dashboard shows why.
			this.current = pools.map((pool) => failed(pool, message));
			this.lastKey = '';
		}
	}

	/** Pool status for the next heartbeat (`poolStatus`), or undefined while pools are off. */
	statuses(state: DesiredState | null): PoolStatus[] | undefined {
		if (!state || state.pools === undefined) return undefined;
		return this.current;
	}

	/** Start the next speed test if none runs. Returns at once; the test runs in the background. */
	runBench(state: DesiredState, signal?: AbortSignal): Promise<void> | null {
		const tasks = state.poolBenchTasks ?? [];
		if (tasks.length === 0 && this.finishedBench.size === 0) return null;
		if (this.finishedBench.size > 0) {
			const present = new Set(tasks.map((task) => task.id));
			for (const id of [...this.finishedBench]) if (!present.has(id)) this.finishedBench.delete(id);
		}
		if (this.benchActive || tasks.length === 0) return null;
		const next = tasks.find((task) => !this.finishedBench.has(task.id));
		if (!next) return null;
		return this.executeBench(next, state, signal);
	}

	benchResults(): PoolBenchResult[] {
		return [...this.pendingBench.values()];
	}

	acknowledgeBench(results: readonly PoolBenchResult[]): void {
		for (const result of results) {
			const current = this.pendingBench.get(result.taskId);
			if (current && current.status === result.status) this.pendingBench.delete(result.taskId);
		}
	}

	private async executeBench(task: PoolBenchTask, state: DesiredState, signal?: AbortSignal): Promise<void> {
		this.benchActive = task.id;
		this.pendingBench.set(task.id, blankBench(task.id, 'running'));
		try {
			let token: string | null = null;
			if (task.kind !== 'disk') {
				const pools = state.pools ?? [];
				token = (await this.tokensFor(pools, signal))[task.poolId] ?? null;
				if (!token) throw new Error('this node has no token for the pool; is it a member?');
			}
			const result = await this.options.helper.poolBench(task, token, signal);
			this.pendingBench.set(task.id, { ...blankBench(task.id, 'succeeded'), ...result, taskId: task.id, status: 'succeeded' });
			this.log('info', `Pool speed test ${task.kind} for ${task.poolId} finished`);
		} catch (error) {
			const detail = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
			this.pendingBench.set(task.id, { ...blankBench(task.id, 'failed'), error: detail });
			this.log('warn', `Pool speed test ${task.kind} for ${task.poolId} failed: ${detail}`);
		} finally {
			this.finishedBench.add(task.id);
			this.benchActive = null;
		}
	}

	/** Tokens for the clustered pools, cached until the set changes or the TTL passes. */
	private async tokensFor(pools: PoolDesired[], signal?: AbortSignal): Promise<Record<string, string>> {
		const clustered = pools.filter((pool) => pool.cluster).map((pool) => pool.id).sort();
		if (!clustered.length) return {};
		const ids = clustered.join(',');
		if (this.tokens && this.tokens.ids === ids && this.now() - this.tokens.at < TOKEN_TTL_MS) return this.tokens.value;
		const response = await this.fetch(`${this.options.controlUrl}/api/agent/pool-state`, {
			headers: { authorization: `Bearer ${this.options.nodeToken()}`, accept: 'application/json' },
			signal,
		});
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new Error(`pool-state -> ${response.status}${text ? `: ${text.slice(0, 300)}` : ''}`);
		}
		const value = poolAgentStateSchema.parse(await response.json()).tokens;
		this.tokens = { at: this.now(), ids, value };
		return value;
	}
}

function failed(pool: PoolDesired, message: string): PoolStatus {
	return {
		poolId: pool.id,
		generation: pool.generation,
		state: 'failed',
		error: message,
		version: null,
		mounted: false,
		role: null,
		epoch: null,
		passthrough: null,
		openFiles: null,
		trackedFiles: null,
		branches: [],
		mover: null,
		replicas: [],
		voters: [],
		degraded: [],
		following: null,
		behindOps: null,
		lastHeardAt: null,
		resync: null,
	};
}

function blankBench(taskId: string, status: PoolBenchResult['status']): PoolBenchResult {
	return {
		taskId,
		status,
		direct: null,
		seqWriteMBps: null,
		seqReadMBps: null,
		randReadIops: null,
		flushP50Ms: null,
		flushP99Ms: null,
		rttP50Ms: null,
		rttP99Ms: null,
		uploadGbps: null,
		downloadGbps: null,
		error: null,
	};
}
