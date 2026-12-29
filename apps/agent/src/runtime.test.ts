import { describe, expect, test, afterEach } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	desiredStateSchema,
	type DesiredState,
	type ReleaseSpec,
	type WorkloadActivation,
	type WorkloadDesired,
} from '@yoal/contracts';
import type { HelperApi, HelperLogResult, HelperWorkloadStatus } from './helper-client.ts';
import {
	WorkloadRuntime,
	workloadHeartbeat,
} from './runtime.ts';

const SHA = 'a'.repeat(64);
const ACTIVATION = 'b'.repeat(64);
const directories: string[] = [];

afterEach(async () => {
	await Promise.all(directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function workload(id: string, overrides: Record<string, unknown> = {}): WorkloadDesired {
	return desiredStateSchema.parse({
		version: 1,
		nodeId: 'nod_1',
		agentVersion: '0.1.0',
		generatedAt: '2026-11-03T00:00:00.000Z',
		contentDomain: 'example.com',
		releases: [],
		routes: [],
		workloads: [
			{
				id,
				projectId: `prj_${id}`,
				projectSlug: id,
				deploymentId: `dep_${id}`,
				runtime: 'process',
				status: 'running',
				release: SHA,
				upstream: `unix//run/yoal-workloads/prj_${id}.sock`,
				memoryMb: 256,
				cpus: 1,
				port: 3000,
				healthPath: '/health',
				socketActivation: true,
				activationVersion: ACTIVATION,
				env: { NODE_ENV: 'production' },
				secrets: [],
				dataSizeMb: null,
				...overrides,
			},
		],
	}).workloads[0]!;
}

function state(workloads: WorkloadDesired[], version = 1, releases: ReleaseSpec[] = [release()]): DesiredState {
	return desiredStateSchema.parse({
		version,
		nodeId: 'nod_1',
		agentVersion: '0.1.0',
		generatedAt: '2026-11-03T00:00:00.000Z',
		contentDomain: 'example.com',
		releases,
		routes: [],
		workloads,
	});
}

function release(sha256 = SHA): ReleaseSpec {
	return { sha256, url: 'https://r2.example.com/a.zip', sizeBytes: 1, fileCount: 1, precompressed: false };
}

class FakeHelper implements HelperApi {
	applied = new Map<
		string,
		{
			workload: WorkloadDesired;
			activation: WorkloadActivation;
			function?: { config: string; shim: string; files?: Record<string, string> };
		}
	>();
	removed: string[] = [];
	purged: string[] = [];
	failPurge = new Set<string>();
	sliceCalls: number[] = [];
	statusCalls: string[] = [];
	failApply = new Set<string>();
	failSlice = false;
	statuses = new Map<string, HelperWorkloadStatus>();
	applyCalls: string[] = [];

	async ensureSlice(options: { memoryMb: number; cpuWeight?: number }): Promise<void> {
		if (this.failSlice) throw new Error('ENOENT: helper socket missing');
		this.sliceCalls.push(options.memoryMb);
	}

	async apply(input: {
		workload: WorkloadDesired;
		activation: WorkloadActivation;
		function?: { config: string; shim: string; files?: Record<string, string> };
	}): Promise<HelperWorkloadStatus> {
		if (this.failApply.has(input.workload.id)) throw new Error('systemctl restart failed');
		this.applyCalls.push(input.workload.id);
		this.applied.set(input.workload.id, input);
		return { id: input.workload.id, status: 'running', restarts: 0 };
	}

	async remove(id: string): Promise<void> {
		this.removed.push(id);
		this.applied.delete(id);
	}

	// Scale-to-zero and the watchdog live in function-scheduler.ts; this fake only has to satisfy
	// the shared HelperApi surface.
	async stop(): Promise<void> {}
	async restart(): Promise<void> {}

	async purge(id: string): Promise<void> {
		if (this.failPurge.has(id)) throw new Error('rm: device busy');
		this.purged.push(id);
		this.applied.delete(id);
	}

	async dumpDatabase(): Promise<never> {
		throw new Error('dumpDatabase not used in this test');
	}

	async restoreDatabase(): Promise<void> {}
	async rotateDatabaseRole(): Promise<void> {}
	async applyDatabaseCredential(): Promise<void> {}
	async restartPooler(): Promise<void> {}
	async replicationConfigure(): Promise<void> {}
	async replicationStatus(): Promise<[]> {
		return [];
	}
	async replicaPromote(): Promise<never> {
		throw new Error('replicaPromote not used in this test');
	}
	async syncConfigure(): Promise<never> {
		throw new Error('syncConfigure not used in this test');
	}
	async syncBarrier(): Promise<never> {
		throw new Error('syncBarrier not used in this test');
	}
	async writesStop(): Promise<never> {
		throw new Error('writesStop not used in this test');
	}
	async writesResume(): Promise<never> {
		throw new Error('writesResume not used in this test');
	}

	async checkpoint(): Promise<never> {
		throw new Error('checkpoint not used in this test');
	}
	async memberStatus(): Promise<never> {
		throw new Error('memberStatus not used in this test');
	}
	async fenceWorkload(): Promise<never> {
		throw new Error('fenceWorkload not used in this test');
	}
	async rewindReplica(): Promise<never> {
		throw new Error('rewindReplica not used in this test');
	}
	async pitrConfigure(): Promise<never> {
		throw new Error('pitrConfigure not used in this test');
	}
	async pitrBaseBackup(): Promise<never> {
		throw new Error('pitrBaseBackup not used in this test');
	}
	async pitrRestore(): Promise<never> {
		throw new Error('pitrRestore not used in this test');
	}
	async pitrStatus(): Promise<never> {
		throw new Error('pitrStatus not used in this test');
	}

	async status(id: string): Promise<HelperWorkloadStatus> {
		this.statusCalls.push(id);
		return this.statuses.get(id) ?? { id, status: 'running', restarts: 0 };
	}

	async logs(_id: string, _options: { cursor?: string; lines?: number } = {}): Promise<HelperLogResult> {
		return { entries: [], nextCursor: null };
	}
}

class FakeReleases {
	cached = new Set<string>();
	downloads: string[] = [];

	async hasRelease(sha256: string): Promise<boolean> {
		return this.cached.has(sha256);
	}

	async ensureRelease(spec: ReleaseSpec): Promise<boolean> {
		this.downloads.push(spec.sha256);
		if (this.cached.has(spec.sha256)) return false;
		this.cached.add(spec.sha256);
		return true;
	}

	releasePath(sha256: string): string {
		return `/data/releases/${sha256}`;
	}
}

interface Fixture {
	health: { healthy: boolean };
	runtime: WorkloadRuntime;
	helper: FakeHelper;
	releases: FakeReleases;
	activations: Map<string, WorkloadActivation>;
	activationCalls: string[];
	errors: string[];
}

function fixture(
	options: {
		healthy?: boolean;
		now?: () => number;
		retryDelayMs?: number;
		extraEnv?: (workload: WorkloadDesired, env: Readonly<Record<string, string>>) => Record<string, string>;
	} = {},
): Fixture {
	const helper = new FakeHelper();
	const releases = new FakeReleases();
	const activations = new Map<string, WorkloadActivation>();
	const activationCalls: string[] = [];
	const errors: string[] = [];
	const health = { healthy: options.healthy ?? true };
	const runtime = new WorkloadRuntime({
		helper,
		releases,
		fetchActivation: async (id) => {
			activationCalls.push(id);
			const activation = activations.get(id);
			if (!activation) throw new Error(`no activation for ${id}`);
			return activation;
		},
		sliceMemoryMb: 1024,
		healthTimeoutMs: 5,
		probeHealth: async () => health.healthy,
		sleep: async () => undefined,
		...(options.now ? { now: options.now } : {}),
		...(options.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
		...(options.extraEnv ? { extraEnv: options.extraEnv } : {}),
		log: (level, message) => {
			if (level === 'error') errors.push(message);
		},
	});
	return { runtime, helper, releases, activations, activationCalls, errors, health };
}

function activationFor(workloadId: string, version = ACTIVATION): WorkloadActivation {
	return {
		workloadId,
		activationVersion: version,
		env: { NODE_ENV: 'production', DATABASE_URL: 'postgres://secret' },
		files: {},
	};
}

describe('WorkloadRuntime.converge', () => {
	test('applies the slice, ensures releases and starts workloads', async () => {
		const f = fixture();
		const desired = workload('app');
		f.activations.set('app', activationFor('app'));

		await f.runtime.converge(state([desired]));

		expect(f.helper.sliceCalls).toEqual([1024]);
		expect(f.releases.downloads).toEqual([SHA]);
		expect(f.helper.applyCalls).toEqual(['app']);
		expect(f.activationCalls).toEqual(['app']);
		expect(f.helper.applied.get('app')?.activation.env.DATABASE_URL).toBe('postgres://secret');
		expect(f.runtime.currentReports()).toEqual([{ id: 'app', status: 'running', restarts: 0 }]);
		expect(f.runtime.needsRetry()).toBe(false);
	});

	test('does not re-apply or re-fetch secrets when nothing changed', async () => {
		const f = fixture();
		const desired = workload('app');
		f.activations.set('app', activationFor('app'));

		await f.runtime.converge(state([desired]));
		await f.runtime.converge(state([desired], 2));

		expect(f.helper.applyCalls).toEqual(['app']);
		expect(f.activationCalls).toEqual(['app']);
		expect(f.helper.statusCalls).toEqual(['app']);
		expect(f.helper.sliceCalls).toEqual([1024, 1024]);
	});

	test('removes workloads that leave the node and is a no-op for an empty state', async () => {
		const f = fixture();
		f.activations.set('app', activationFor('app'));
		await f.runtime.converge(state([workload('app')]));
		expect(f.helper.applied.has('app')).toBe(true);

		await f.runtime.converge(state([], 2));
		expect(f.helper.removed).toEqual(['app']);
		expect(f.helper.applied.has('app')).toBe(false);
		expect(f.runtime.currentReports()).toEqual([]);
		// The slice is only applied when there is something to run.
		expect(f.helper.sliceCalls).toEqual([1024]);
	});

	test('HA-PLAN H25: a copy waits drainSeconds after leaving desired state before it is stopped', async () => {
		let clock = 1_000_000;
		const f = fixture({ now: () => clock });
		f.activations.set('app', activationFor('app'));
		await f.runtime.converge(state([workload('app', { drainSeconds: 10 })]));

		// The first version without the copy has already taken it out of every upstream list.
		await f.runtime.converge(state([], 2));
		expect(f.helper.removed).toEqual([]);
		expect(f.runtime.needsRetry(clock)).toBe(false);
		expect(f.runtime.needsRetry(clock + 9_999)).toBe(false);

		clock += 9_999;
		await f.runtime.converge(state([], 2));
		expect(f.helper.removed).toEqual([]);

		clock += 1;
		await f.runtime.converge(state([], 2));
		expect(f.helper.removed).toEqual(['app']);
	});

	test('one bad workload does not stop the others or throw', async () => {
		const f = fixture();
		f.activations.set('good', activationFor('good'));
		f.activations.set('bad', activationFor('bad'));
		f.helper.failApply.add('bad');

		await expect(
			f.runtime.converge(state([workload('good'), workload('bad')])),
		).resolves.toBeUndefined();

		expect(f.helper.applyCalls).toEqual(['good']);
		expect(f.runtime.currentReports()).toEqual([
			{ id: 'bad', status: 'failed', restarts: 0 },
			{ id: 'good', status: 'running', restarts: 0 },
		]);
		expect(f.errors.join('\n')).toContain('Workload bad (bad) failed');
		expect(f.runtime.needsRetry(Date.now() + 120_000)).toBe(true);
	});

	test('persists only the diff cache, so removals survive an agent restart', async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), 'yoal-agent-runtime-'));
		directories.push(dir);
		const statePath = join(dir, 'workloads-state.json');

		const helper = new FakeHelper();
		const activations = new Map<string, WorkloadActivation>([['app', activationFor('app')]]);
		const makeRuntime = () =>
			new WorkloadRuntime({
				helper,
				releases: new FakeReleases(),
				fetchActivation: async (id) => activations.get(id)!,
				sliceMemoryMb: 1024,
				healthTimeoutMs: 5,
				probeHealth: async () => true,
				sleep: async () => undefined,
				statePath,
			});
		const first = makeRuntime();
		await first.converge(state([workload('app')]));
		const persisted = await fs.readFile(statePath, 'utf8');
		expect(persisted).not.toContain('postgres://secret');
		expect(persisted).toContain('"id":"app"');

		const second = makeRuntime();
		await second.converge(state([workload('app')], 2));
		// The second process knows the workload is unchanged and only reconciles status.
		expect(helper.applyCalls).toEqual(['app']);

		await second.converge(state([], 3));
		expect(helper.removed).toEqual(['app']);
	});
	test('after a reboot every workload is applied again (its /run files are gone), and removal still works', async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), 'yoal-agent-runtime-'));
		directories.push(dir);
		const statePath = join(dir, 'workloads-state.json');

		const helper = new FakeHelper();
		const activations = new Map<string, WorkloadActivation>([
			['app', activationFor('app')],
			['old', activationFor('old')],
		]);
		const makeRuntime = (bootId: string | null) =>
			new WorkloadRuntime({
				helper,
				releases: new FakeReleases(),
				fetchActivation: async (id) => activations.get(id)!,
				sliceMemoryMb: 1024,
				healthTimeoutMs: 5,
				probeHealth: async () => true,
				sleep: async () => undefined,
				statePath,
				bootId,
			});
		const BOOT_A = '0f0e0d0c-0b0a-4908-8706-050403020100';
		const BOOT_B = '1f1e1d1c-1b1a-4918-9716-151413121110';
		await makeRuntime(BOOT_A).converge(state([workload('app'), workload('old')]));
		expect(await fs.readFile(statePath, 'utf8')).toContain(`"bootId":"${BOOT_A}"`);
		expect(helper.applyCalls).toEqual(['app', 'old']);

		// Same boot (an agent restart): unchanged workloads are only reconciled.
		await makeRuntime(BOOT_A).converge(state([workload('app'), workload('old')], 2));
		expect(helper.applyCalls).toEqual(['app', 'old']);

		// A new boot: `app` is applied again; `old`, gone from desired state, is still removed.
		const rebooted = makeRuntime(BOOT_B);
		await rebooted.converge(state([workload('app')], 3));
		expect(helper.applyCalls).toEqual(['app', 'old', 'app']);
		expect(helper.removed).toEqual(['old']);
		expect(await fs.readFile(statePath, 'utf8')).toContain(`"bootId":"${BOOT_B}"`);
	});
});

/** A minimal phase-1 function manifest: one ESM module, one text module, no bindings yet. */
function functionSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		main: 'index.js',
		modules: [
			{ name: 'index.js', type: 'esm', sha256: SHA },
			{ name: 'theme.css', type: 'text', sha256: SHA },
		],
		compatibilityDate: '2026-10-01',
		compatibilityFlags: ['nodejs_compat'],
		bindings: [{ name: 'GREETING', type: 'text', value: 'hello' }],
		triggers: { crons: [], queues: [] },
		assets: { directory: 'public', runWorkerFirst: ['/api/*'] },
		idleStopSeconds: 300,
		workerdVersion: '1.20261106.1',
		...overrides,
	};
}

function functionWorkload(overrides: Record<string, unknown> = {}): WorkloadDesired {
	return workload('fn', {
		runtime: 'function',
		upstream: 'unix//run/yoal-workloads/fn.sock',
		function: functionSpec(),
		...overrides,
	});
}

describe('functions (phase 1)', () => {
	test('applies a function workload with a rendered workerd config and shim', async () => {
		const f = fixture();
		f.activations.set('fn', activationFor('fn'));

		await f.runtime.converge(state([functionWorkload()]));

		expect(f.releases.downloads).toEqual([SHA]);
		expect(f.helper.applyCalls).toEqual(['fn']);
		const applied = f.helper.applied.get('fn')!;
		expect(applied.function?.config.length).toBeGreaterThan(0);
		expect(applied.function?.shim.length).toBeGreaterThan(0);
		// The shim is a helper credential; modules are embedded from the release by path.
		expect(applied.function?.config).toContain('embed "function-shim"');
		expect(applied.function?.config).toMatch(/embed "\/[a-f0-9]{64}\/index\.js"/);
		expect(applied.function?.shim).toContain('./index.js');
		expect(f.runtime.currentReports()).toEqual([{ id: 'fn', status: 'running', restarts: 0 }]);
	});
});

const DB_ID = 'db_0123456789abcdef0123456789abcdef';
const OWNER_PASSWORD = 'owner-secret-1';
const MONITOR_PASSWORD = 'monitor-secret-2';

function databaseWorkload(overrides: Record<string, unknown> = {}): WorkloadDesired {
	return workload(DB_ID, {
		projectId: DB_ID,
		projectSlug: 'orders',
		deploymentId: DB_ID,
		runtime: 'container',
		release: null,
		image: 'docker.io/library/postgres:17-alpine',
		upstream: '127.0.0.1:15432',
		port: 15432,
		healthPath: '/',
		socketActivation: false,
		env: { POSTGRES_USER: 'orders', POSTGRES_DB: 'orders', PGDATA: '/data/pgdata' },
		database: { engine: 'postgres', version: '17' },
		...overrides,
	});
}

function databaseActivation(version = ACTIVATION): WorkloadActivation {
	return {
		workloadId: DB_ID,
		activationVersion: version,
		env: { POSTGRES_PASSWORD: OWNER_PASSWORD },
		files: {},
		monitor: {
			databaseName: 'orders',
			ownerUser: 'orders',
			ownerPassword: OWNER_PASSWORD,
			monitorUser: 'yoal_monitor',
			monitorPassword: MONITOR_PASSWORD,
			port: 15432,
		},
	};
}

function purgeState(workloads: WorkloadDesired[], databasePurges: string[], version = 1): DesiredState {
	return desiredStateSchema.parse({ ...state(workloads, version, []), databasePurges });
}

describe('managed databases', () => {
	test('forwards the database profile and keeps monitor credentials away from the helper', async () => {
		const f = fixture();
		f.activations.set(DB_ID, databaseActivation());
		await f.runtime.converge(state([databaseWorkload()], 1, []));

		const applied = f.helper.applied.get(DB_ID);
		expect(applied?.workload.database).toEqual({ engine: 'postgres', version: '17' });
		expect(applied?.workload.image).toBe('docker.io/library/postgres:17-alpine');
		expect(applied?.activation.env.POSTGRES_PASSWORD).toBe(OWNER_PASSWORD);
		expect('monitor' in (applied?.activation ?? {})).toBe(false);
		expect(JSON.stringify(applied)).not.toContain(MONITOR_PASSWORD);

		const [target] = f.runtime.databaseTargets();
		expect(target).toMatchObject({
			id: DB_ID,
			port: 15432,
			status: 'running',
			activationVersion: ACTIVATION,
			monitor: { monitorUser: 'yoal_monitor', monitorPassword: MONITOR_PASSWORD, ownerPassword: OWNER_PASSWORD },
		});

		f.runtime.forgetOwnerPassword(DB_ID, 'c'.repeat(64));
		expect(f.runtime.databaseTargets()[0]?.monitor.ownerPassword).toBe(OWNER_PASSWORD);
		f.runtime.forgetOwnerPassword(DB_ID, ACTIVATION);
		expect(f.runtime.databaseTargets()[0]?.monitor.ownerPassword).toBeNull();
		// Targets are copies: a caller cannot resurrect the password in the runtime.
		f.runtime.databaseTargets()[0]!.monitor.ownerPassword = 'x';
		expect(f.runtime.databaseTargets()[0]?.monitor.ownerPassword).toBeNull();
	});

	test('credentials never reach the diff cache, and a restart re-fetches them without re-applying', async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), 'yoal-agent-runtime-db-'));
		directories.push(dir);
		const statePath = join(dir, 'workloads-state.json');
		const helper = new FakeHelper();
		const fetches: string[] = [];
		const makeRuntime = () =>
			new WorkloadRuntime({
				helper,
				releases: new FakeReleases(),
				fetchActivation: async (id) => {
					fetches.push(id);
					return databaseActivation();
				},
				sliceMemoryMb: 1024,
				healthTimeoutMs: 5,
				probeHealth: async () => true,
				sleep: async () => undefined,
				statePath,
			});

		await makeRuntime().converge(state([databaseWorkload()], 1, []));
		const persisted = await fs.readFile(statePath, 'utf8');
		expect(persisted).not.toContain(OWNER_PASSWORD);
		expect(persisted).not.toContain(MONITOR_PASSWORD);
		expect(persisted).toContain(DB_ID);

		const restarted = makeRuntime();
		await restarted.converge(state([databaseWorkload()], 2, []));
		expect(helper.applyCalls).toEqual([DB_ID]);
		expect(fetches).toEqual([DB_ID, DB_ID]);
		expect(restarted.databaseTargets()[0]?.monitor.monitorPassword).toBe(MONITOR_PASSWORD);

		// Already held: no third fetch.
		await restarted.converge(state([databaseWorkload()], 3, []));
		expect(fetches).toHaveLength(2);
		expect(await fs.readFile(statePath, 'utf8')).not.toContain(MONITOR_PASSWORD);
	});

	test('samples another engine as the owner, from the activation env alone', async () => {
		const f = fixture();
		const valkey = databaseWorkload({
			image: 'docker.io/valkey/valkey:9.1-alpine',
			env: { VALKEY_USER: 'orders' },
			database: { engine: 'valkey', version: '9.1' },
		});
		f.activations.set(DB_ID, { workloadId: DB_ID, activationVersion: ACTIVATION, env: { VALKEY_PASSWORD: OWNER_PASSWORD }, files: {} });
		await f.runtime.converge(state([valkey], 1, []));
		expect(f.runtime.databaseTargets()).toEqual([]);
		expect(f.runtime.databaseEngineTargets()).toMatchObject([
			{ id: DB_ID, engine: 'valkey', port: 15432, status: 'running', credentials: { username: 'orders', password: OWNER_PASSWORD, database: '0' } },
		]);
		await f.runtime.converge(state([], 2, []));
		expect(f.runtime.databaseEngineTargets()).toEqual([]);
	});

	test('removing a database drops its credentials but never purges it', async () => {
		const f = fixture();
		f.activations.set(DB_ID, databaseActivation());
		await f.runtime.converge(state([databaseWorkload()], 1, []));
		await f.runtime.converge(state([], 2, []));
		expect(f.helper.removed).toEqual([DB_ID]);
		expect(f.helper.purged).toEqual([]);
		expect(f.runtime.databaseTargets()).toEqual([]);
	});

	test('never purges an id that is still desired, even when stopped', async () => {
		const f = fixture();
		f.activations.set(DB_ID, databaseActivation());
		const warnings: string[] = [];
		const runtime = new WorkloadRuntime({
			helper: f.helper,
			releases: f.releases,
			fetchActivation: async () => databaseActivation(),
			sliceMemoryMb: 1024,
			healthTimeoutMs: 5,
			probeHealth: async () => true,
			sleep: async () => undefined,
			log: (level, message) => {
				if (level === 'warn') warnings.push(message);
			},
		});
		await runtime.converge(purgeState([databaseWorkload()], [DB_ID]));
		await runtime.converge(purgeState([databaseWorkload({ status: 'stopped' })], [DB_ID], 2));
		expect(f.helper.purged).toEqual([]);
		expect(runtime.pendingPurgedDatabases()).toEqual([]);
		expect(warnings.join('\n')).toContain('still a desired workload');
	});
});

describe('AI model servers start in the background (D530)', () => {
	const HASH = 'c'.repeat(64);
	const aiServer = (id = 'ais_1') =>
		workload(id, {
			runtime: 'container',
			image: 'ghcr.io/kieranholroyd/yoal-tasks:0.3',
			upstream: '127.0.0.1:14800',
			port: 14800,
			socketActivation: false,
			aiServer: {
				engine: 'yoal-tasks',
				engineVersion: '0.3',
				modelName: 'nsfw',
				manifestHash: HASH,
				containerPort: 8000,
				readinessPath: '/healthz',
				source: { kind: 'url', files: [{ path: 'm.onnx', bytes: 1, url: 'https://example.com/m.onnx' }] },
			},
		});

	/** An AI server whose weights arrive when the test says so. */
	function slowDownload(options: Parameters<typeof fixture>[0] = {}) {
		const fx = fixture(options);
		fx.activations.set('app', activationFor('app'));
		fx.activations.set('ais_1', activationFor('ais_1'));
		let finish!: (error?: Error) => void;
		const downloads: string[] = [];
		const done = new Promise<void>((resolve, reject) => {
			finish = (error) => (error ? reject(error) : resolve());
		});
		fx.runtime.aiCache.ensureCached = (async (hash: string) => {
			downloads.push(hash);
			await done;
		}) as never;
		fx.runtime.aiCache.pruneLru = (async () => []) as never;
		const report = () => fx.runtime.currentReports().find((r) => r.id === 'ais_1');
		return { ...fx, finish, downloads, report };
	}

	test('apps behind it start at once, and its report says what it waits for', async () => {
		const fx = slowDownload();
		await fx.runtime.converge(state([aiServer(), workload('app')]));
		expect(fx.helper.applyCalls).toEqual(['app']);
		await Bun.sleep(1);
		expect(fx.report()).toMatchObject({ status: 'starting', reason: 'Downloading the model' });

		// A second pass while it downloads does not start a second download.
		await fx.runtime.converge(state([aiServer(), workload('app')], 2));
		expect(fx.downloads).toEqual([HASH]);

		fx.finish();
		await fx.runtime.aiServersSettled();
		expect(fx.helper.applyCalls).toContain('ais_1');
		expect(fx.report()?.status).toBe('running');
		expect(fx.report()?.reason).toBeUndefined();
	});

	test('one that is no longer wanted when its download ends is not left running', async () => {
		const fx = slowDownload();
		await fx.runtime.converge(state([aiServer()]));
		await Bun.sleep(1);
		await fx.runtime.converge(state([], 2));
		fx.finish();
		await fx.runtime.aiServersSettled();
		await fx.runtime.converge(state([], 3));
		expect([...fx.helper.applied.keys()]).toEqual([]);
		expect(fx.report()).toBeUndefined();
	});

	test('a failed download is the reason, and only this server is affected', async () => {
		const fx = slowDownload();
		await fx.runtime.converge(state([aiServer(), workload('app')]));
		fx.finish(new Error('HTTP 404 for m.onnx'));
		await fx.runtime.aiServersSettled();
		// What the control plane gets: without the reason the dashboard shows a bare "failed".
		// The heartbeat asks systemd first, which has no unit and so only says "stopped".
		fx.helper.statuses.set('ais_1', { id: 'ais_1', status: 'stopped', restarts: 0 });
		const sent = workloadHeartbeat(await fx.runtime.refreshReports());
		expect(sent.find((r) => r.id === 'ais_1')?.status).toBe('failed');
		expect(sent.find((r) => r.id === 'ais_1')?.reason).toContain('HTTP 404 for m.onnx');
		expect(sent.find((r) => r.id === 'app')).not.toHaveProperty('reason');
		expect(fx.report()).toMatchObject({ status: 'failed', reason: expect.stringContaining('HTTP 404 for m.onnx') });
		expect(fx.runtime.currentReports().find((r) => r.id === 'app')?.status).toBe('running');
	});

	test('a sleeping server has its weights fetched and kept, but is not started', async () => {
		const fx = slowDownload();
		fx.finish();
		let kept: ReadonlySet<string> = new Set();
		fx.runtime.aiCache.pruneLru = (async (keep: Set<string>) => {
			kept = keep;
			return [];
		}) as never;
		const { aiServer: ai, image } = aiServer();
		await fx.runtime.converge({
			...state([]),
			aiStandby: [
				{ id: 'ais_1', image: image!, manifestHash: HASH, prefetch: true, source: ai!.source! },
				{ id: 'ais_2', image: image!, manifestHash: 'd'.repeat(64), prefetch: false, source: ai!.source! },
			],
		});
		await Bun.sleep(1);
		expect(fx.downloads).toEqual([HASH]);
		expect([...kept].sort()).toEqual([HASH, 'd'.repeat(64)]);
		expect(fx.helper.applyCalls).toEqual([]);
	});
});
