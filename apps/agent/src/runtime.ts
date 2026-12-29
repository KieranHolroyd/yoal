import { promises as fs } from 'node:fs';
import { AI_SERVER_UNIT_REVISION, databaseCapabilities, databaseEngineRegistry, functionIsPython } from '@yoal/contracts';
import type {
	BrokerEngine,
	DatabaseEngine,
	DatabaseMonitor,
	DesiredState,
	ReleaseSpec,
	StorageAdmin,
	WorkloadActivation,
	WorkloadDesired,
	WorkloadStatus,
} from '@yoal/contracts';
import type { DatabaseTarget, DatabaseTargetSource } from './database-stats.ts';
import type { DatabaseEngineCredentials, DatabaseEngineTarget, SampledEngine } from './database-engine-stats.ts';
import { renderWorkerdConfigParts } from './function-config.ts';
import { renderFunctionShim } from './function-shim.ts';
import { renderPythonFunctionShim } from './function-shim-python.ts';
import type { StorageTarget, StorageTargetSource } from './storage-admin.ts';
import type { BrokerStatsTarget, BrokerTargetSource } from './broker-stats.ts';
import { AiModelCache } from './ai-cache.ts';
import { aiFailureReason } from './ai-failure.ts';
import { addHostsFingerprint, assertGatewayHosts } from './gateway-networks.ts';
import type { HelperApi, HelperWorkloadStatus } from './helper-client.ts';
import type { ReleaseManager } from './releases.ts';
import { atomicWriteFile } from './state.ts';

/**
 * Agent-side workload driver (DESIGN §3.4.1). It converges `desiredState.workloads` onto the
 * privileged helper:
 *
 * - releases are ensured with the normal release cache (one artifact feed, no second path),
 * - the node slice budget is applied once per converge,
 * - only changed workloads are re-applied (a fingerprint of the full public spec, not just the
 *   activation hash, so a memory or CPU change restarts the unit),
 * - secret values are fetched just in time and handed straight to the helper; they are never
 *   written to the agent's data dir or the desired-state cache,
 * - a failure is reported per workload and never thrown out of `converge`, so static serving and
 *   Caddy reconciliation continue.
 *
 * Managed databases (D55–D59) are container workloads with a `database` profile. They are probed
 * over TCP instead of HTTP, their activation's `monitor` credentials are kept in memory for the
 * stats sampler (never sent to the helper, never written to disk), and `databasePurges` are
 * handed to the helper's `purge` verb and reported back on the next heartbeat.
 *
 * Storage instances (S1–S8) are container workloads with an `objectStorage` profile and follow the
 * same pattern: HTTP `/health` probe, `storageAdmin` (root and scoped keys) held in memory for the
 * bucket/key reconciler, `storagePurges` through the same helper verb. Bucket and key changes move
 * `objectStorage.keysVersion`, not `activationVersion`: the agent re-fetches activation for the new
 * secrets but never re-applies (restarts) the container for them.
 */

export interface WorkloadRuntimeReport {
	id: string;
	status: WorkloadStatus;
	restarts: number;
	memoryBytes?: number;
	/** Cumulative CPU time the unit has used, in nanoseconds; the control plane turns it into a rate. */
	cpuNanos?: number;
	/** Managed databases only: TLS state from the helper (the CA PEM is public material). */
	tls?: { enabled: boolean; caPem: string | null; error: string | null };
	/** AI servers only: what it is waiting for, or why it is not running (docs/AI.md §4.4). */
	reason?: string;
}

export type WorkloadLogLevel = 'info' | 'warn' | 'error';
export type WorkloadLog = (level: WorkloadLogLevel, message: string) => void;

export interface WorkloadRuntimeOptions {
	helper: HelperApi;
	releases: Pick<ReleaseManager, 'ensureRelease' | 'hasRelease' | 'releasePath'>;
	/** Just-in-time activation fetch; must call the node-authenticated endpoint. */
	fetchActivation: (id: string, signal: AbortSignal) => Promise<WorkloadActivation>;
	/** Node workload-slice memory budget, e.g. 1024 for the default 1 GiB edge slice. */
	sliceMemoryMb: number;
	/** Where socket-activated process workloads expose their socket. */
	socketDir?: string;
	healthTimeoutMs?: number;
	probeHealth?: (workload: WorkloadDesired, signal: AbortSignal) => Promise<boolean>;
	/** May a workload with this run-lease TTL run right now? Defaults to always (no lease clock). */
	runLeaseValid?: (ttlSeconds: number) => boolean;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	/** Clock for drain deadlines (tests inject one); defaults to `Date.now`. */
	now?: () => number;
	log?: WorkloadLog;
	/** Delay before an unchanged desired state is retried after a workload failure. */
	retryDelayMs?: number;
	/** Optional non-secret diff cache (`<dataDir>/workloads-state.json`). */
	statePath?: string | null;
	/**
	 * The kernel's boot id (`/proc/sys/kernel/random/boot_id`), or null when unknown. A diff cache
	 * written under another boot keeps its ids (so removal still works) but no fingerprints: the
	 * helper's files under `/run` (env files, secrets, a function's config and shim, a pooler's
	 * TLS dir) are gone after a reboot, so every workload must be applied once again.
	 */
	bootId?: string | null;
	/** How long after an apply a stopped runner is assumed to be still starting (default 20 s). */
	runnerSettleMs?: number;
	/**
	 * Workload identity (IAM.md I18): remember the token an activation carried. Called before the
	 * helper applies the workload, so the metadata endpoint can serve it immediately.
	 */
	onIdentity?: (workload: WorkloadDesired, identity: WorkloadActivation['identity']) => void | Promise<void>;
	/**
	 * After an agent restart the desired state is unchanged, so no activation is fetched. This
	 * recovers a missing identity token/file for a workload that already has one.
	 */
	ensureIdentity?: (workload: WorkloadDesired, signal: AbortSignal) => Promise<void>;
	/**
	 * Extra activation env the agent adds at apply time (docs/LOGS.md LP7: the OTEL_* variables).
	 * It receives what the workload already gets (public env, then activation env) and returns only
	 * names to add; a name already present is never replaced.
	 */
	extraEnv?: (workload: WorkloadDesired, env: Readonly<Record<string, string>>) => Record<string, string>;
	/**
	 * Lifecycle lines for AI model servers (docs/AI.md §10 "Logs"): why a server is not running
	 * (weights fetch, unit failure, readiness) in words its owner can read next to its output.
	 * The agent's own journal keeps its usual lines too.
	 */
	onAiServerEvent?: (workload: WorkloadDesired, level: 'info' | 'warn' | 'error', message: string) => void;
	/** An AI server's background start changed its report: send it now, not on the next heartbeat. */
	onAiServerReport?: () => void;
}

interface AppliedWorkload {
	fingerprint: string;
	activationVersion: string;
	restarts: number;
}

/** Sampler credentials for one database. `ownerPassword` is dropped once the monitor role exists. */
interface HeldMonitor {
	activationVersion: string;
	monitor: Omit<DatabaseMonitor, 'ownerPassword'> & { ownerPassword: string | null };
	/** Allowlisted extensions to create on first start. */
	extensions: string[];
	/**
	 * Owner credential kept in memory only for the PgBouncer admin console (`SHOW POOLS`/`SHOW
	 * STATS`). It never reaches disk, desired state or the helper, and `ownerPassword` above is
	 * still dropped after the monitor role exists.
	 */
	poolerPassword: string | null;
}

/** Owner credentials the sampler uses on engines other than Postgres (D524, memory only). */
interface HeldEngineLogin {
	activationVersion: string;
	engine: SampledEngine;
	credentials: DatabaseEngineCredentials;
}

/** Root and scoped keys for one storage instance (memory only). */
interface HeldStorageAdmin {
	activationVersion: string;
	admin: StorageAdmin;
}

/** RustFS answers 200 here once the S3 API is up (verified on 1.0.4). */
export const STORAGE_HEALTH_PATH = '/health';

export const DEFAULT_WORKLOAD_SOCKET_DIR = '/run/yoal-workloads';
const DEFAULT_HEALTH_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 60_000;
const HEALTH_PROBE_INTERVAL_MS = 500;
const HEALTH_PROBE_TIMEOUT_MS = 2_000;
const AI_LOADING_REASON = 'Loading the model';
/** A runner reported stopped this soon after its apply may just not have started yet. */
const RUNNER_SETTLE_MS = 20_000;

export class WorkloadRuntime implements DatabaseTargetSource, StorageTargetSource, BrokerTargetSource {
	private readonly helper: HelperApi;
	private readonly releases: WorkloadRuntimeOptions['releases'];
	private readonly fetchActivation: WorkloadRuntimeOptions['fetchActivation'];
	private readonly sliceMemoryMb: number;
	private readonly socketDir: string;
	private readonly healthTimeoutMs: number;
	private readonly probeHealth: (workload: WorkloadDesired, signal: AbortSignal) => Promise<boolean>;
	private readonly runLeaseValid: (ttlSeconds: number) => boolean;
	private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	private readonly log: WorkloadLog;
	private readonly retryDelayMs: number;
	private readonly statePath: string | null;
	private readonly bootId: string | null;
	private readonly runnerSettleMs: number;
	private readonly onIdentity: WorkloadRuntimeOptions['onIdentity'];
	private readonly ensureIdentity: WorkloadRuntimeOptions['ensureIdentity'];
	private readonly extraEnv: WorkloadRuntimeOptions['extraEnv'];
	private readonly onAiServerEvent: WorkloadRuntimeOptions['onAiServerEvent'];
	/** Last lifecycle line per AI server, so a failure retried every minute is said once. */
	private readonly aiServerLastEvent = new Map<string, string>();
	private readonly onAiServerReport: WorkloadRuntimeOptions['onAiServerReport'];
	/** AI servers being started or checked right now, outside the reconcile pass (`startAiServer`). */
	private readonly aiStarts = new Map<string, Promise<void>>();
	private aiPrefetching = false;
	/** The failure reason read from a unit's journal, kept until its restart count moves. */
	private readonly aiReasons = new Map<string, { restarts: number; reason: string | null }>();
	/** Why the last start of an AI server ended before it had a unit (a failed download, say). */
	private readonly aiStartErrors = new Map<string, string>();

	private readonly applied = new Map<string, AppliedWorkload>();
	private readonly reports = new Map<string, WorkloadRuntimeReport>();
	/** Workloads whose last health probe failed: systemd may call them active, they are not serving yet. */
	private readonly unhealthy = new Set<string>();
	/** Memory only (D57): database monitor credentials from the last activation fetch. */
	private readonly monitors = new Map<string, HeldMonitor>();
	/** The same for engines other than Postgres (D524). */
	private readonly engineLogins = new Map<string, HeldEngineLogin>();
	/** Desired database workloads from the last converge. */
	private databases = new Map<string, WorkloadDesired>();
	/** Purged database ids not yet acknowledged by a heartbeat. */
	private readonly purgedPending = new Set<string>();
	/** Memory only (S6): storage root and scoped keys from the last activation fetch. */
	private readonly storageAdmins = new Map<string, HeldStorageAdmin>();
	/** Desired storage workloads from the last converge. */
	private storages = new Map<string, WorkloadDesired>();
	/** Purged storage ids not yet acknowledged by a heartbeat. */
	private readonly purgedStoragePending = new Set<string>();
	/** Purged broker ids not yet acknowledged by a heartbeat (D111). */
	private readonly purgedBrokerPending = new Set<string>();
	/** Purged AI server ids not yet acknowledged by a heartbeat (docs/AI.md). */
	private readonly purgedAiServerPending = new Set<string>();
	/** Content-addressed local weight cache for AI model servers (AI6). */
	readonly aiCache: AiModelCache;
	/** Purged Kubernetes machine ids not yet acknowledged by a heartbeat (docs/KUBERNETES.md). */
	private readonly purgedKubernetesPending = new Set<string>();
	private readonly purgedCloudShellPending = new Set<string>();
	private retryAt = 0;
	private pendingFailure = false;
	private readonly now: () => number;
	/**
	 * HA-PLAN H25: when each workload that left desired state may finally be stopped. The prior
	 * desired-state version already removed it from every ingress's upstream list, so the delay is
	 * what lets in-flight requests finish. Empty while `drainSeconds` is absent (flag off).
	 */
	private readonly drainDeadlines = new Map<string, number>();
	/** Desired workloads from the last converge, for the runner recycler (plan 21). */
	private desiredById = new Map<string, WorkloadDesired>();
	/** Runner replicas whose container exited after a job and need a fresh JIT config. */
	private readonly recycleDue = new Set<string>();
	/**
	 * Workloads another runner owns for now (a read replica being promoted, C7): left exactly as
	 * they are, neither re-applied nor restarted, until released or gone from desired state.
	 */
	private readonly held = new Set<string>();
	/** When each runner was last applied; a just-queued `--no-block` start can still read inactive. */
	private readonly runnerAppliedAt = new Map<string, number>();
	private recycling: Promise<void> | null = null;
	/** Serialises converge and recycle so one unit is never applied twice at once. */
	private lock: Promise<void> = Promise.resolve();
	private stateLoaded = false;
	private dirty = false;
	/** Epoch ms of the last successful `refreshReports()` pass, for snapshot reuse (H4). */
	private lastRefreshedAt = 0;

	constructor(options: WorkloadRuntimeOptions) {
		this.helper = options.helper;
		this.releases = options.releases;
		this.fetchActivation = options.fetchActivation;
		this.sliceMemoryMb = options.sliceMemoryMb;
		this.socketDir = options.socketDir ?? DEFAULT_WORKLOAD_SOCKET_DIR;
		this.healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
		this.runLeaseValid = options.runLeaseValid ?? (() => true);
		this.probeHealth =
			options.probeHealth ??
			((workload, signal) => probeWorkloadHealth(workload, this.socketDir, signal));
		this.sleep = options.sleep ?? sleep;
		this.now = options.now ?? Date.now;
		this.log = options.log ?? (() => undefined);
		this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
		this.statePath = options.statePath ?? null;
		this.bootId = options.bootId ?? null;
		this.runnerSettleMs = options.runnerSettleMs ?? RUNNER_SETTLE_MS;
		this.onIdentity = options.onIdentity;
		this.ensureIdentity = options.ensureIdentity;
		this.extraEnv = options.extraEnv;
		this.onAiServerEvent = options.onAiServerEvent;
		this.onAiServerReport = options.onAiServerReport;
		this.aiCache = new AiModelCache();
	}

	/** True when a previous converge left work behind and the retry window has passed. */
	needsRetry(now = Date.now()): boolean {
		return this.pendingFailure && now >= this.retryAt;
	}

	/** Reports for the heartbeat, in stable id order. */
	/** Remember whether a workload's last health probe passed; `refreshReports` re-probes the ones that did not. */
	private noteHealth(id: string, healthy: boolean): void {
		if (healthy) this.unhealthy.delete(id);
		else this.unhealthy.add(id);
	}

	currentReports(): WorkloadRuntimeReport[] {
		return [...this.reports.values()].sort((a, b) => a.id.localeCompare(b.id));
	}

	/**
	 * Cached workload status from the most recent `refreshReports()` pass if newer than `maxAgeMs`,
	 * or null when stale/absent. Lets `FunctionScheduler` reuse heartbeat snapshots instead of
	 * spawning a second `systemctl show` every 5 s (docs/IDLE-COST.md H4).
	 */
	freshStatus(id: string, maxAgeMs: number, now = this.now()): WorkloadStatus | null {
		if (this.lastRefreshedAt <= 0 || now - this.lastRefreshedAt > maxAgeMs) return null;
		return this.reports.get(id)?.status ?? null;
	}

	/** Desired workloads with workload identity enabled, for the token refresh loop. */
	identityWorkloads(): WorkloadDesired[] {
		return [...this.desiredById.values()].filter((workload) => workload.identity);
	}

	/**
	 * Refresh from systemd just before a heartbeat. Uses a single batched helper call when the
	 * helper supports it (`statuses`), falling back to per-id calls otherwise. Best effort: a
	 * helper hiccup keeps the last known report rather than blanking the fleet view.
	 */
	async refreshReports(): Promise<WorkloadRuntimeReport[]> {
		const ids = [...this.reports.keys()];
		if (ids.length === 0) return [];
		const fetched = new Map<string, HelperWorkloadStatus>();
		if (this.helper.statusBatch) {
			try {
				for (const actual of await this.helper.statusBatch(ids)) fetched.set(actual.id, actual);
			} catch {
				// Fall back to best-effort per-id queries if the batched call hiccuped.
			}
		}
		if (fetched.size === 0) {
			await Promise.all(
				ids.map(async (id) => {
					try {
						fetched.set(id, await this.helper.status(id));
					} catch {
						// Keep the previous report; the next heartbeat retries.
					}
				}),
			);
		}
		await Promise.all(
			ids.map(async (id) => {
				const actual = fetched.get(id);
				if (!actual) return;
				// Its start is still running and reports its own progress; the unit may not exist yet.
				if (this.aiStarts.has(id)) return;
				try {
					// An ephemeral runner whose job finished exits cleanly (`stopped`). That is the
					// normal cycle, not an outage: report it as starting and replace it right away.
					// A `failed` runner (bad credential, broken image) takes the normal retry backoff.
					if (actual.status === 'stopped' && this.desiredById.get(id)?.runner) {
						this.reports.set(id, { ...reportFromStatus(actual), status: 'starting' });
						if (Date.now() - (this.runnerAppliedAt.get(id) ?? 0) >= this.runnerSettleMs) this.recycleDue.add(id);
						return;
					}
					// systemd says the unit is up; that is not the app answering. A copy whose health check
					// has not passed yet stays `starting` until it does, so a rolling deploy or a surge
					// move never counts an app that is up but not serving (SCALING §4).
					const desired = this.desiredById.get(id);
					if (actual.status === 'running' && desired && desired.ingress !== 'none' && !desired.runner && this.unhealthy.has(id)) {
						const healthy = await this.probeHealth(desired, new AbortController().signal).catch(() => false);
						this.noteHealth(id, healthy);
						this.reports.set(
							id,
							healthy
								? reportFromStatus(actual)
								: { ...reportFromStatus(actual), status: 'starting', ...(desired.aiServer ? { reason: AI_LOADING_REASON } : {}) },
						);
						return;
					}
					this.reports.set(id, desired?.aiServer ? await this.aiServerReport(desired, actual) : reportFromStatus(actual));
					// A function configured to scale to zero is stopped on purpose: the socket keeps
					// listening and the next request cold-starts it, so this is steady state, not an
					// outage to retry. A failed unit still gets the normal retry.
					if (
						(actual.status === 'failed' || actual.status === 'stopped') &&
						!this.pendingFailure &&
						!(actual.status === 'stopped' && isIdleStoppable(this.desiredById.get(id)))
					) {
						this.scheduleRetry();
					}
				} catch {
					// Keep the previous report; the next heartbeat retries.
				}
			}),
		);
		if (fetched.size > 0) this.lastRefreshedAt = this.now();
		if (this.recycleDue.size > 0) void this.recycleRunners();
		return this.currentReports();
	}

	/**
	 * Re-apply runner replicas that finished a job (D91). Re-applying fetches a new activation,
	 * which carries a fresh single-use JIT config, and recreates the container from a clean image.
	 * Runs outside the reconcile loop so a finished runner is replaced within one heartbeat instead
	 * of waiting for the next desired-state long poll.
	 */
	recycleRunners(signal: AbortSignal = new AbortController().signal): Promise<void> {
		// One pass at a time; a caller during a pass waits for it. Ids added meanwhile stay due and
		// the next heartbeat starts another pass.
		this.recycling ??= this.recyclePass(signal).finally(() => {
			this.recycling = null;
		});
		return this.recycling;
	}

	private async recyclePass(signal: AbortSignal): Promise<void> {
		try {
			await this.exclusive(async () => {
				for (const id of [...this.recycleDue]) {
					if (signal.aborted) return;
					this.recycleDue.delete(id);
					const workload = this.desiredById.get(id);
					if (!workload?.runner) continue;
					await this.applyOne(workload, new Map(), signal);
					if (this.reports.get(id)?.status === 'failed') this.scheduleRetry();
				}
			});
		} finally {
			if (this.dirty) await this.persistState();
		}
	}

	private exclusive<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.lock.then(fn, fn);
		this.lock = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/**
	 * Workload ids that are ready to be touched by a background task: the desired activation is the
	 * one that was applied, and the last report is `running`. This deliberately does not need a held
	 * database monitor (a read replica has none) and is not limited to the stats sampler's targets.
	 */
	readyWorkloadIds(): Set<string> {
		const ready = new Set<string>();
		for (const [id, applied] of this.applied) {
			const desired = this.desiredById.get(id);
			if (!desired || applied.activationVersion !== desired.activationVersion) continue;
			if (this.reports.get(id)?.status !== 'running') continue;
			ready.add(id);
		}
		return ready;
	}

	/** Running-or-not database workloads the sampler may connect to (credentials in memory only). */
	databaseTargets(): DatabaseTarget[] {
		const targets: DatabaseTarget[] = [];
		for (const [id, workload] of this.databases) {
			const held = this.monitors.get(id);
			if (!held || held.activationVersion !== workload.activationVersion) continue;
			const report = this.reports.get(id);
			targets.push({
				id,
				activationVersion: workload.activationVersion,
				// The port the helper published, which the activation's `monitor.port` mirrors.
				port: workload.port,
				status: report?.status ?? 'pending',
				...(report?.memoryBytes !== undefined ? { memoryBytes: report.memoryBytes } : {}),
				monitor: { ...held.monitor },
				extensions: [...held.extensions],
				...(report?.tls?.enabled
					? { tls: { caPem: report.tls.caPem } }
					: {}),
				...(workload.pooler && held.poolerPassword
					? {
							pooler: {
								port: workload.pooler.port,
								username: held.monitor.ownerUser,
								password: held.poolerPassword,
							},
						}
					: {}),
			});
		}
		return targets.sort((a, b) => a.id.localeCompare(b.id));
	}

	/** The same for engines other than Postgres (D524). */
	databaseEngineTargets(): DatabaseEngineTarget[] {
		const targets: DatabaseEngineTarget[] = [];
		for (const [id, workload] of this.databases) {
			const held = this.engineLogins.get(id);
			if (!held || held.activationVersion !== workload.activationVersion) continue;
			const report = this.reports.get(id);
			targets.push({
				id,
				engine: held.engine,
				activationVersion: workload.activationVersion,
				port: workload.port,
				status: report?.status ?? 'pending',
				...(report?.memoryBytes !== undefined ? { memoryBytes: report.memoryBytes } : {}),
				credentials: { ...held.credentials },
			});
		}
		return targets.sort((a, b) => a.id.localeCompare(b.id));
	}

	/** Storage instances the reconciler and sampler may talk to (keys in memory only). */
	storageTargets(): StorageTarget[] {
		const targets: StorageTarget[] = [];
		for (const [id, workload] of this.storages) {
			const held = this.storageAdmins.get(id);
			if (!held || held.activationVersion !== workload.activationVersion || !workload.objectStorage) continue;
			const report = this.reports.get(id);
			targets.push({
				id,
				activationVersion: workload.activationVersion,
				// The port the helper published; the activation's `storageAdmin.port` mirrors it.
				port: workload.port,
				status: report?.status ?? 'pending',
				...(report?.memoryBytes !== undefined ? { memoryBytes: report.memoryBytes } : {}),
				admin: { ...held.admin, users: { ...held.admin.users } },
				desired: workload.objectStorage,
				notificationsTarget: workload.env.RUSTFS_NOTIFY_ENABLE === 'true',
			});
		}
		return targets.sort((a, b) => a.id.localeCompare(b.id));
	}

	/** Brokers the stats sampler talks to (D123). Credentials come from the activation, on demand. */
	brokerTargets(): BrokerStatsTarget[] {
		const targets: BrokerStatsTarget[] = [];
		for (const [id, workload] of this.desiredById) {
			if (!workload.broker) continue;
			const report = this.reports.get(id);
			targets.push({
				id,
				activationVersion: workload.activationVersion,
				port: workload.port,
				status: report?.status ?? 'pending',
				...(report?.memoryBytes !== undefined ? { memoryBytes: report.memoryBytes } : {}),
				storageMb: workload.broker.storageMb,
			});
		}
		return targets.sort((a, b) => a.id.localeCompare(b.id));
	}

	/** Purged storage ids for the next heartbeat's `purgedStorage`. */
	pendingPurgedStorage(): string[] {
		return [...this.purgedStoragePending].sort();
	}

	/** Call only after the control plane accepted a heartbeat that carried these ids. */
	acknowledgePurgedStorage(ids: readonly string[]): void {
		for (const id of ids) this.purgedStoragePending.delete(id);
	}

	/** The sampler created the monitor role; the owner password is no longer needed (D57). */
	forgetOwnerPassword(id: string, activationVersion: string): void {
		const held = this.monitors.get(id);
		if (held && held.activationVersion === activationVersion) held.monitor.ownerPassword = null;
	}

	/** Purged broker ids for the next heartbeat's `purgedBrokers`. */
	pendingPurgedBrokers(): string[] {
		return [...this.purgedBrokerPending].sort();
	}

	/** Call only after the control plane accepted a heartbeat that carried these ids. */
	acknowledgePurgedBrokers(ids: readonly string[]): void {
		for (const id of ids) this.purgedBrokerPending.delete(id);
	}

	/** Purged AI server ids for the next heartbeat's `purgedAiServers`. */
	pendingPurgedAiServers(): string[] {
		return [...this.purgedAiServerPending].sort();
	}

	acknowledgePurgedAiServers(ids: readonly string[]): void {
		for (const id of ids) this.purgedAiServerPending.delete(id);
	}

	/** Purged Kubernetes machine ids for the next heartbeat's `purgedKubernetes`. */
	pendingPurgedKubernetes(): string[] {
		return [...this.purgedKubernetesPending].sort();
	}

	acknowledgePurgedKubernetes(ids: readonly string[]): void {
		for (const id of ids) this.purgedKubernetesPending.delete(id);
	}

	/** Cloud shells whose home disk was deleted, for the next heartbeat's `purgedCloudShells` (D236). */
	pendingPurgedCloudShells(): string[] {
		return [...this.purgedCloudShellPending].sort();
	}

	acknowledgePurgedCloudShells(ids: readonly string[]): void {
		for (const id of ids) this.purgedCloudShellPending.delete(id);
	}

	/** Purged database ids for the next heartbeat's `purgedDatabases`. */
	pendingPurgedDatabases(): string[] {
		return [...this.purgedPending].sort();
	}

	/** Call only after the control plane accepted a heartbeat that carried these ids. */
	hold(id: string): void {
		this.held.add(id);
	}

	release(id: string): void {
		this.held.delete(id);
	}

	acknowledgePurgedDatabases(ids: readonly string[]): void {
		for (const id of ids) this.purgedPending.delete(id);
	}

	/** Idempotently converge all workloads placed on this node. Never throws. */
	async converge(state: DesiredState, signal: AbortSignal = new AbortController().signal): Promise<void> {
		await this.loadState();
		await this.exclusive(async () => {
			try {
				await this.convergeState(state, signal);
			} finally {
				if (this.dirty) await this.persistState();
			}
		});
	}

	private async convergeState(state: DesiredState, signal: AbortSignal): Promise<void> {
		// A leased workload whose lease has run out is treated as not wanted here: the pass below
		// removes its units like any workload that left the node, and it comes back when the lease does.
		const desired = state.workloads.filter(
			(workload) => workload.status !== 'stopped' && !(workload.runLease && !this.runLeaseValid(workload.runLease.ttlSeconds)),
		);
		const desiredIds = new Set(desired.map((workload) => workload.id));
		// The copy's drain value comes from the last desired state that still listed it: this state
		// has already removed it from the upstreams, which is exactly when the drain begins.
		const drainSecondsOf = new Map(
			[...this.desiredById].map(([id, workload]) => [id, workload.drainSeconds ?? 0] as const),
		);
		this.desiredById = new Map(desired.map((workload) => [workload.id, workload]));
		for (const id of desiredIds) this.drainDeadlines.delete(id);
		for (const id of [...this.recycleDue]) if (!desiredIds.has(id)) this.recycleDue.delete(id);
		for (const id of [...this.runnerAppliedAt.keys()]) if (!desiredIds.has(id)) this.runnerAppliedAt.delete(id);
		// Anything listed at all, stopped included, is never purged.
		const listedIds = new Set(state.workloads.map((workload) => workload.id));
		this.databases = new Map(
			desired.filter((workload) => workload.database).map((workload) => [workload.id, workload]),
		);
		for (const id of [...this.monitors.keys()]) {
			if (!this.databases.has(id)) this.monitors.delete(id);
		}
		for (const id of [...this.engineLogins.keys()]) {
			if (!this.databases.has(id)) this.engineLogins.delete(id);
		}
		this.storages = new Map(
			desired.filter((workload) => workload.objectStorage).map((workload) => [workload.id, workload]),
		);
		for (const id of [...this.storageAdmins.keys()]) {
			if (!this.storages.has(id)) this.storageAdmins.delete(id);
		}

		// Remove workloads that left this node before touching the slice or new units.
		for (const id of [...this.applied.keys()]) {
			if (desiredIds.has(id)) continue;
			// Still starting in the background: that task removes it as soon as it returns.
			if (this.aiStarts.has(id)) continue;
			// HA-PLAN H25: the desired state that dropped this copy has already taken it out of
			// every ingress's upstream list. Keep the unit alive for `drainSeconds` so requests
			// already routed to it finish; only then stop it. Absent or zero means today's stop.
			const existing = this.drainDeadlines.get(id);
			if (existing !== undefined) {
				if (this.now() < existing) {
					this.scheduleRetryAt(existing);
					continue;
				}
			} else {
				const drainMs = (drainSecondsOf.get(id) ?? 0) * 1_000;
				if (drainMs > 0) {
					const until = this.now() + drainMs;
					this.drainDeadlines.set(id, until);
					this.scheduleRetryAt(until);
					continue;
				}
			}
			try {
				await this.helper.remove(id);
				this.applied.delete(id);
				this.reports.delete(id);
				this.unhealthy.delete(id);
				this.drainDeadlines.delete(id);
				this.dirty = true;
				this.log('info', `Removed workload ${id}`);
			} catch (error) {
				this.log('warn', `Could not remove workload ${id}: ${errorText(error)}`);
			}
		}

		const databasePurgeFailed = await this.purgeManaged('database', state.databasePurges ?? [], listedIds, signal);
		const storagePurgeFailed = await this.purgeManaged('storage', state.storagePurges ?? [], listedIds, signal);
		const brokerPurgeFailed = await this.purgeManaged('broker', state.brokerPurges ?? [], listedIds, signal);
		const aiServerPurgeFailed = await this.purgeManaged('ai server', state.aiServerPurges ?? [], listedIds, signal);
		const kubernetesPurgeFailed = await this.purgeManaged('kubernetes', state.kubernetesPurges ?? [], listedIds, signal);
		const cloudShellPurgeFailed = await this.purgeManaged('cloud shell', state.cloudShellPurges ?? [], listedIds, signal);
		const purgeFailed =
			databasePurgeFailed || storagePurgeFailed || brokerPurgeFailed || aiServerPurgeFailed || kubernetesPurgeFailed || cloudShellPurgeFailed;

		// Evict unreferenced cached model revisions once over the local cache cap (AI6).
		const activeModelHashes = new Set(
			[...desired.map((w) => w.aiServer?.manifestHash), ...(state.aiStandby ?? []).map((server) => server.manifestHash)].filter(
				(h): h is string => Boolean(h),
			),
		);
		await this.aiCache.pruneLru(activeModelHashes).catch((err) => {
			this.log('warn', `AI model cache prune failed: ${errorText(err)}`);
		});
		this.prefetchAiStandby(state);

		if (desired.length === 0) {
			if (purgeFailed) this.scheduleRetry();
			else if (this.drainDeadlines.size === 0) this.pendingFailure = false;
			return;
		}
		if (signal.aborted) return;

		try {
			await this.helper.ensureSlice({
				memoryMb: state.sliceMemoryMb ?? this.sliceMemoryMb,
				...(state.sliceCpuWeight ? { cpuWeight: state.sliceCpuWeight } : {}),
			});
		} catch (error) {
			// Without the slice every unit would start beside the platform services. Report each
			// workload as failed, keep static serving untouched, and retry later.
			const detail = errorText(error);
			this.log(
				'error',
				`Workload slice unavailable (${state.sliceMemoryMb ?? this.sliceMemoryMb} MiB); workloads are not running: ${detail}`,
			);
			for (const workload of desired) {
				this.reports.set(workload.id, {
					id: workload.id,
					status: 'failed',
					restarts: this.applied.get(workload.id)?.restarts ?? 0,
				});
			}
			this.scheduleRetry();
			return;
		}

		const releaseSpecs = new Map<string, ReleaseSpec>(
			state.releases.map((release) => [release.sha256, release]),
		);
		for (const workload of desired) {
			if (signal.aborted) break;
			if (this.held.has(workload.id)) continue;
			// Weights and engine images are gigabytes. Nothing else on the node waits for them.
			if (workload.aiServer) this.startAiServer(workload.id, signal);
			else await this.applyOne(workload, releaseSpecs, signal);
		}

		// A background start asks for its own retry when it fails.
		const failed = desired.some(
			(workload) =>
				!workload.aiServer &&
				(!this.applied.has(workload.id) || this.reports.get(workload.id)?.status === 'failed'),
		);
		if (failed || purgeFailed) this.scheduleRetry();
		else if (this.drainDeadlines.size === 0) this.pendingFailure = false;
	}

	/**
	 * Start (or check) one AI server without holding up the reconcile pass: a first start downloads
	 * weights and an engine image, and a crashing engine waits out its health check. One task per
	 * server; it always works from the newest desired state, and goes round again when that changed
	 * while it was busy.
	 */
	private startAiServer(id: string, signal: AbortSignal): void {
		if (this.aiStarts.has(id)) return;
		const wanted = () => {
			const workload = this.desiredById.get(id);
			return workload?.aiServer && !this.held.has(id) ? workload : null;
		};
		const run = (async () => {
			let done: string | null = null;
			for (let workload = wanted(); workload && !signal.aborted; workload = wanted()) {
				const key = `${workloadFingerprint(workload)}:${workload.activationVersion}`;
				if (key === done) break;
				await this.applyOne(workload, new Map(), signal);
				done = key;
			}
			// Deleted or scaled to zero while it was starting. (`applyOne` records it before the unit exists.)
			if (!this.desiredById.has(id) && this.applied.has(id)) {
				await this.helper.remove(id);
				this.applied.delete(id);
				this.dirty = true;
				this.log('info', `Removed workload ${id}`);
			}
		})()
			.catch((error) => this.log('warn', `AI server ${id}: ${errorText(error)}`))
			.finally(async () => {
				this.aiStarts.delete(id);
				if (!this.desiredById.has(id)) {
					this.reports.delete(id);
					this.unhealthy.delete(id);
					this.aiReasons.delete(id);
					this.aiStartErrors.delete(id);
					// The removal above failed: the next pass still has it in `applied` and tries again.
					if (this.applied.has(id)) this.scheduleRetry();
				} else if (this.reports.get(id)?.status === 'failed' || !this.applied.has(id)) this.scheduleRetry();
				if (this.dirty) await this.persistState().catch(() => undefined);
				this.onAiServerReport?.();
			});
		this.aiStarts.set(id, run);
	}

	/** Download the weights of sleeping AI servers that asked for it, one at a time, best effort. */
	private prefetchAiStandby(state: DesiredState): void {
		if (this.aiPrefetching) return;
		const wanted = (state.aiStandby ?? []).filter((server) => server.prefetch && server.source);
		if (wanted.length === 0) return;
		this.aiPrefetching = true;
		void (async () => {
			for (const server of wanted)
				await this.aiCache
					.ensureCached(server.manifestHash, server.source!, server.taskManifest)
					.catch((error) => this.log('warn', `Could not download the weights of ${server.id} ahead of time: ${errorText(error)}`));
		})().finally(() => {
			this.aiPrefetching = false;
		});
	}

	/** Resolves once no AI server is being started (tests and a clean shutdown). */
	async aiServersSettled(): Promise<void> {
		while (this.aiStarts.size > 0) await Promise.all([...this.aiStarts.values()]);
	}

	/** A model server's report, with the reason from its journal when the unit is not running. */
	private async aiServerReport(workload: WorkloadDesired, status: HelperWorkloadStatus): Promise<WorkloadRuntimeReport> {
		const report = reportFromStatus(status);
		if (status.status === 'running') {
			this.aiReasons.delete(workload.id);
			this.aiStartErrors.delete(workload.id);
			return report;
		}
		// No unit was made, so systemd only knows "stopped": the start itself says what went wrong.
		const startError = this.aiStartErrors.get(workload.id);
		if (startError) return { ...report, status: 'failed', reason: startError };
		if (status.status !== 'failed' && status.restarts === 0) return { ...report, reason: AI_LOADING_REASON };
		const known = this.aiReasons.get(workload.id);
		if (known?.restarts === status.restarts && known.reason) return { ...report, reason: known.reason };
		const reason = await this.helper
			.logs?.(workload.id, { lines: 60 })
			.then((result) => aiFailureReason(result.entries, workload.memoryMb))
			.catch(() => null);
		this.aiReasons.set(workload.id, { restarts: status.restarts, reason: reason ?? null });
		return { ...report, reason: reason ?? 'The engine keeps stopping. Its logs say why.' };
	}

	/** Show what a starting server is busy with, right away. */
	private aiServerProgress(workload: WorkloadDesired, restarts: number, reason: string): void {
		if (!workload.aiServer) return;
		this.reports.set(workload.id, { id: workload.id, status: 'starting', restarts, reason });
		this.onAiServerReport?.();
	}

	/**
	 * Hand `databasePurges` / `storagePurges` / `brokerPurges` to the helper (D59, S8, D111). An id that is still listed as
	 * a workload is never purged, whatever the purge list says; an id already purged and awaiting
	 * its heartbeat is not purged twice. Returns true when a purge failed and needs a retry.
	 */
	private async purgeManaged(
		kind: 'database' | 'storage' | 'broker' | 'ai server' | 'kubernetes' | 'cloud shell',
		ids: readonly string[],
		listedIds: ReadonlySet<string>,
		signal: AbortSignal,
	): Promise<boolean> {
		const pending =
			kind === 'database'
				? this.purgedPending
				: kind === 'storage'
					? this.purgedStoragePending
					: kind === 'broker'
						? this.purgedBrokerPending
						: kind === 'ai server'
							? this.purgedAiServerPending
							: kind === 'kubernetes'
								? this.purgedKubernetesPending
								: this.purgedCloudShellPending;
		let failed = false;
		for (const id of new Set(ids)) {
			if (signal.aborted) return true;
			if (pending.has(id)) continue;
			if (listedIds.has(id)) {
				this.log('warn', `Not purging ${kind} ${id}: it is still a desired workload`);
				continue;
			}
			try {
				await this.helper.purge(id);
				pending.add(id);
				if (this.applied.delete(id)) this.dirty = true;
				this.reports.delete(id);
				this.unhealthy.delete(id);
				this.monitors.delete(id);
				this.engineLogins.delete(id);
				this.storageAdmins.delete(id);
				this.log('info', `Purged ${kind} ${id}`);
			} catch (error) {
				failed = true;
				this.log('error', `Could not purge ${kind} ${id}: ${errorText(error)}`);
			}
		}
		return failed;
	}

	/** Keep a storage instance's keys in memory; they never reach the helper or the disk. */
	private holdStorageAdmin(workload: WorkloadDesired, admin: StorageAdmin | undefined): void {
		if (!workload.objectStorage || !admin) {
			this.storageAdmins.delete(workload.id);
			return;
		}
		this.storageAdmins.set(workload.id, {
			activationVersion: workload.activationVersion,
			admin: { ...admin, users: { ...admin.users } },
		});
	}

	/**
	 * Fetch a storage instance's keys without re-applying it: after an agent restart (the diff cache
	 * says unchanged) and whenever `objectStorage.keysVersion` moved (an attach, detach or rotation).
	 */
	private async recoverStorageAdmin(workload: WorkloadDesired, signal: AbortSignal): Promise<void> {
		const held = this.storageAdmins.get(workload.id);
		if (
			held &&
			held.activationVersion === workload.activationVersion &&
			held.admin.keysVersion === workload.objectStorage?.keysVersion
		)
			return;
		try {
			const activation = await this.fetchActivation(workload.id, signal);
			if (activation.workloadId !== workload.id || activation.activationVersion !== workload.activationVersion)
				return;
			if (!activation.storageAdmin) {
				this.log('warn', `Storage ${workload.id}: activation carried no storageAdmin`);
				return;
			}
			this.holdStorageAdmin(workload, activation.storageAdmin);
		} catch (error) {
			this.log('warn', `Could not fetch keys for storage ${workload.id}: ${errorText(error)}`);
		}
	}

	/** Keep the sampler's credentials in memory; anything else in the activation goes to the helper. */
	private holdMonitor(workload: WorkloadDesired, activation: WorkloadActivation): void {
		this.holdEngineLogin(workload, activation);
		const { monitor } = activation;
		if (!workload.database || !monitor) {
			this.monitors.delete(workload.id);
			return;
		}
		this.monitors.set(workload.id, {
			activationVersion: workload.activationVersion,
			monitor: { ...monitor },
			extensions: [...(activation.databaseSetup?.extensions ?? [])],
			poolerPassword: monitor.ownerPassword,
		});
	}

	/**
	 * Engines other than Postgres are sampled as the owner, whose credentials the activation env
	 * already carries for the container (D524); a control plane of any version sends them.
	 */
	private holdEngineLogin(workload: WorkloadDesired, activation: WorkloadActivation): void {
		const engine = workload.database?.engine;
		if (!engine || engine === 'postgres' || !databaseCapabilities(engine).metrics) {
			this.engineLogins.delete(workload.id);
			return;
		}
		const names = databaseEngineRegistry[engine].containerEnv;
		const env = { ...workload.env, ...activation.env };
		const username = env[names.user];
		const password = env[names.password];
		const database = names.database === null ? '0' : env[names.database];
		if (!username || !password || !database) {
			this.engineLogins.delete(workload.id);
			this.log('warn', `Database ${workload.id}: the activation has no owner credentials, so it is not sampled`);
			return;
		}
		this.engineLogins.set(workload.id, {
			activationVersion: workload.activationVersion,
			engine,
			credentials: { username, password, database },
		});
	}

	/**
	 * After an agent restart the diff cache says a database is unchanged, so its activation is not
	 * re-fetched for the helper. Fetch it once for the sampler's credentials only.
	 */
	private async recoverMonitor(workload: WorkloadDesired, signal: AbortSignal): Promise<void> {
		// Only engines with the stats sampler need credentials here (D57, D524).
		if (!workload.database || !databaseCapabilities(workload.database.engine).metrics) return;
		// A read replica has no sampler credentials (C7): nothing to recover.
		if (workload.database.replica) return;
		const held = (workload.database.engine === 'postgres' ? this.monitors : this.engineLogins).get(workload.id);
		if (held && held.activationVersion === workload.activationVersion) return;
		try {
			const activation = await this.fetchActivation(workload.id, signal);
			if (activation.workloadId !== workload.id || activation.activationVersion !== workload.activationVersion)
				return;
			this.holdMonitor(workload, activation);
		} catch (error) {
			this.log('warn', `Could not fetch monitor credentials for database ${workload.id}: ${errorText(error)}`);
		}
	}

	/** Add the agent's own env (`extraEnv`) without replacing anything the workload already sets. */
	private withExtraEnv<T extends { env: Record<string, string> }>(workload: WorkloadDesired, activation: T): T {
		if (!this.extraEnv) return activation;
		let extra: Record<string, string>;
		try {
			extra = this.extraEnv(workload, { ...workload.env, ...activation.env });
		} catch (error) {
			this.log('warn', `Workload ${workload.id}: extra env skipped: ${errorText(error)}`);
			return activation;
		}
		const env = { ...activation.env };
		let added = false;
		for (const [name, value] of Object.entries(extra)) {
			if (name in env || name in workload.env) continue;
			env[name] = value;
			added = true;
		}
		return added ? { ...activation, env } : activation;
	}

	private async applyOne(
		workload: WorkloadDesired,
		releaseSpecs: Map<string, ReleaseSpec>,
		signal: AbortSignal,
	): Promise<void> {
		const id = workload.id;
		const previous = this.applied.get(id);
		const fingerprint = workloadFingerprint(workload);
		let restarts = previous?.restarts ?? 0;

		try {
			// A function is rendered from its spec and release, so refuse an incomplete desired
			// state before fetching activation or sending half a request to the helper.
			if (workload.runtime === 'function') {
				if (!workload.function)
					throw new Error('a function workload needs a resolved function spec');
				if (!workload.release) throw new Error('a function workload needs a release');
			}

			assertGatewayHosts(workload);
			await this.ensureRelease(workload, releaseSpecs, signal);

			if (previous && previous.fingerprint === fingerprint && previous.activationVersion === workload.activationVersion) {
				// Unchanged: reconcile the actual status instead of restarting a healthy unit.
				if (workload.identity) await this.ensureIdentity?.(workload, signal);
				if (workload.database) await this.recoverMonitor(workload, signal);
				if (workload.objectStorage) await this.recoverStorageAdmin(workload, signal);
				const status = await this.helper.status(id);
				restarts = status.restarts;
				// A crash-looping model server reports `starting` and returns below, so the cache-hit
				// repair in ensureCached (old 0750/0640 entries the sandboxed container cannot read)
				// would otherwise wait for the unit to give up. The applied state outlives an agent
				// upgrade, so this is the only path an existing entry takes.
				if (workload.aiServer?.source && status.status !== 'running') {
					await this.aiCache.ensureCached(
						workload.aiServer.manifestHash,
						workload.aiServer.source,
						workload.aiServer.taskManifest,
					);
				}
				if (status.status === 'running') {
					const healthy = await this.probeHealth(workload, signal);
					this.noteHealth(id, healthy);
					this.reports.set(id, {
						id,
						status: healthy ? 'running' : 'starting',
						restarts: status.restarts,
						...(!healthy && workload.aiServer ? { reason: AI_LOADING_REASON } : {}),
						...(status.memoryBytes !== undefined ? { memoryBytes: status.memoryBytes } : {}),
						...(status.cpuNanos !== undefined ? { cpuNanos: status.cpuNanos } : {}),
						...(status.tls ? { tls: status.tls } : {}),
					});
					return;
				}
				if (status.status === 'starting' || status.status === 'pending') {
					this.reports.set(id, workload.aiServer ? await this.aiServerReport(workload, status) : reportFromStatus(status));
					return;
				}
				if (status.status === 'stopped' && isIdleStoppable(workload)) {
					// Scale-to-zero: the socket unit is still listening; do not restart the host
					// just because it is idle. A new request starts it through socket activation.
					this.reports.set(id, reportFromStatus(status));
					return;
				}
				// Stopped or failed: fall through and apply again. A crash loop or an operator
				// `systemctl stop` must recover on the next retry without a new deployment.
				this.aiServerEvent(
					workload,
					'warn',
					`The model server's unit is ${status.status} (${status.restarts} restarts); starting it again.`,
				);
			}

			// Download and verify model weights on the host before starting the offline container (AI6).
			if (workload.aiServer?.source) {
				this.log('info', `Ensuring AI model cache for ${workload.id} (${workload.aiServer.modelName})`);
				this.aiServerProgress(workload, restarts, 'Downloading the model');
				try {
					await this.aiCache.ensureCached(
						workload.aiServer.manifestHash,
						workload.aiServer.source,
						workload.aiServer.taskManifest,
					);
				} catch (error) {
					throw new Error(`could not fetch the weights for ${workload.aiServer.modelName}: ${errorText(error)}`);
				}
			}

			this.aiServerProgress(workload, restarts, 'Starting the engine (the first start downloads its image)');

			// Secret values exist only in this variable and the helper's runtime dir.
			const activation = await this.fetchActivation(id, signal);
			if (activation.workloadId !== id)
				throw new Error(`activation is for workload ${activation.workloadId}, not ${id}`);
			if (activation.activationVersion !== workload.activationVersion)
				throw new Error('activation version does not match the desired workload');

			// Remember the token before the helper applies the unit, so the metadata endpoint can
			// serve it as soon as the workload starts. The helper writes the 0400 file itself.
			if (activation.identity) await this.onIdentity?.(workload, activation.identity);

			// `monitor`, `databaseSetup` and `storageAdmin` are for this process only: the helper
			// never sees them.
			const { monitor: _monitor, databaseSetup: _databaseSetup, storageAdmin, ...helperActivation } = activation;
			// Recorded first, with a fingerprint nothing matches: a start that throws halfway leaves a unit
			// behind, and only ids in this map are ever removed.
			if (workload.aiServer)
				this.applied.set(id, { fingerprint: '', activationVersion: workload.activationVersion, restarts });
			const applied = await this.helper.apply({
				workload: withOptionalSpec(workload),
				activation: this.withExtraEnv(workload, helperActivation),
				// Only a function gets the rendered workerd config and shim (FN2); every other
				// runtime keeps the original two-field body. The activation env is only used for
				// bindings whose config must carry credentials (Hyperdrive).
				...(workload.runtime === 'function'
					? { function: this.renderFunction(workload, activation.env) }
					: {}),
			});
			this.aiStartErrors.delete(id);
			this.holdMonitor(workload, activation);
			this.holdStorageAdmin(workload, storageAdmin);
			if (workload.runner) this.runnerAppliedAt.set(id, Date.now());
			this.applied.set(id, {
				fingerprint,
				activationVersion: workload.activationVersion,
				restarts: applied.restarts,
			});
			this.dirty = true;

			if (applied.status === 'failed') {
				this.reports.set(id, workload.aiServer ? await this.aiServerReport(workload, applied) : reportFromStatus(applied));
				this.log('error', `Workload ${id} (${workload.projectSlug}) failed to start`);
				this.aiServerEvent(
					workload,
					'error',
					'The model server failed to start. Its output above usually says why (image pull, out of memory, a bad engine option).',
				);
				return;
			}

			// A worker has nothing to probe: it is running once systemd says so. Runners restart with
			// --no-block (the first start pulls a large image), so they may still be activating here.
			const healthy =
				workload.ingress === 'none' ? applied.status === 'running' : await this.waitForHealth(workload, signal);
			const status: WorkloadStatus = healthy ? 'running' : 'starting';
			this.noteHealth(id, healthy);
			this.reports.set(id, {
				id,
				status,
				restarts: applied.restarts,
				...(!healthy && workload.aiServer ? { reason: AI_LOADING_REASON } : {}),
				...(applied.memoryBytes !== undefined ? { memoryBytes: applied.memoryBytes } : {}),
				...(applied.cpuNanos !== undefined ? { cpuNanos: applied.cpuNanos } : {}),
				...(applied.tls ? { tls: applied.tls } : {}),
			});
			if (healthy) {
				this.log('info', `Workload ${id} (${workload.projectSlug}) is running`);
				this.aiServerEvent(workload, 'info', `The model server is running and answers ${workload.readinessPath ?? workload.healthPath}.`);
			} else if (workload.ingress !== 'none') {
				this.aiServerEvent(
					workload,
					'warn',
					`The model server started but does not answer ${workload.readinessPath ?? workload.healthPath} yet (large models can take minutes to load).`,
				);
				this.log(
					'warn',
					`Workload ${id} (${workload.projectSlug}) did not answer ${workload.database || workload.broker ? `on 127.0.0.1:${workload.port}` : workload.objectStorage ? STORAGE_HEALTH_PATH : (workload.readinessPath ?? workload.healthPath)} yet; reporting starting`,
				);
			}
		} catch (error) {
			const reason = workload.aiServer ? errorText(error).slice(0, 300) : undefined;
			if (reason) this.aiStartErrors.set(id, reason);
			this.reports.set(id, { id, status: 'failed', restarts, ...(reason ? { reason } : {}) });
			this.log('error', `Workload ${id} (${workload.projectSlug}) failed: ${errorText(error)}`);
			this.aiServerEvent(workload, 'error', `The model server could not start: ${errorText(error)}`);
		}
	}

	/** One lifecycle line for an AI server, unless it repeats the last one (retries every minute). */
	private aiServerEvent(workload: WorkloadDesired, level: 'info' | 'warn' | 'error', message: string): void {
		if (!workload.aiServer || !this.onAiServerEvent) return;
		if (this.aiServerLastEvent.get(workload.id) === message) return;
		this.aiServerLastEvent.set(workload.id, message);
		try {
			this.onAiServerEvent(workload, level, message);
		} catch {
			// A log hook never fails an apply.
		}
	}

	/**
	 * FN2: a function is a process workload whose unit runs the pinned workerd binary. The helper
	 * writes `config` and `shim` beside the workload and embeds them as `function-config` and
	 * `function-shim`; the modules are embedded straight from the release directory by absolute
	 * path (`/<release>/<module>`, resolved against the helper's `--import-path`). Phase-2 binding services add extra embedded modules (`files`) under their own
	 * credential names. Rendering is pure, so an unchanged desired state is caught by the
	 * fingerprint before this runs; the activation env only feeds bindings that embed credentials
	 * (Hyperdrive), never the phase-1 output.
	 */
	private renderFunction(
		workload: WorkloadDesired,
		env: Record<string, string>,
	): { config: string; shim: string; files?: Record<string, string> } {
		const spec = workload.function;
		if (!spec || !workload.release)
			throw new Error('a function workload needs a resolved function spec and a release');
		const releaseDir = this.releases.releasePath(workload.release);
		const rendered = renderWorkerdConfigParts({ workload, releaseDir, env });
		return {
			config: rendered.config,
			// A Python Worker gets the binding-based shim in a Worker of its own (D121).
			shim: functionIsPython(spec) ? renderPythonFunctionShim() : renderFunctionShim({ main: spec.main }),
			// Binding-service modules are omitted entirely when empty, so phase-1 requests keep
			// their original two-field `function` body.
			...(Object.keys(rendered.files).length > 0 ? { files: rendered.files } : {}),
		};
	}

	private async ensureRelease(
		workload: WorkloadDesired,
		releaseSpecs: Map<string, ReleaseSpec>,
		signal: AbortSignal,
	): Promise<void> {
		// Container workloads pull an image; process and function workloads run from a release
		// directory (a function's config embeds its modules from there).
		if (workload.runtime === 'container' || !workload.release) return;
		if (await this.releases.hasRelease(workload.release)) return;
		const spec = releaseSpecs.get(workload.release);
		if (!spec)
			throw new Error(
				`route release ${workload.release.slice(0, 12)} is missing from desired state`,
			);
		await this.releases.ensureRelease(spec, signal);
	}

	private async waitForHealth(workload: WorkloadDesired, signal: AbortSignal): Promise<boolean> {
		const { timeoutMs, intervalMs } = healthWaitSettings(workload, this.healthTimeoutMs);
		const deadline = Date.now() + timeoutMs;
		while (!signal.aborted) {
			if (await this.probeHealth(workload, signal)) return true;
			if (Date.now() >= deadline) return false;
			await this.sleep(intervalMs, signal);
		}
		return false;
	}

	private scheduleRetry(): void {
		this.scheduleRetryAt(Date.now() + this.retryDelayMs);
	}

	/** Retry once the drain deadline passes, without tightening a failure backoff already sooner. */
	private scheduleRetryAt(at: number): void {
		this.pendingFailure = true;
		// Only tighten a live backoff; a stale deadline from before the last success must not
		// make the next converge spin (a drain then retried every loop instead of at its deadline).
		this.retryAt = this.retryAt > Date.now() ? Math.min(this.retryAt, at) : at;
	}

	/**
	 * The applied map is a *diff cache*, not state the control plane relies on. It contains only
	 * public spec fingerprints and activation versions — never secret values — and makes removal
	 * work after an agent restart.
	 */
	private async loadState(): Promise<void> {
		if (this.stateLoaded) return;
		this.stateLoaded = true;
		if (!this.statePath) return;
		let text: string;
		try {
			text = await fs.readFile(this.statePath, 'utf8');
		} catch (error) {
			if (isNotFound(error)) return;
			this.log('warn', `Could not read workload diff cache: ${errorText(error)}`);
			return;
		}
		try {
			const parsed = JSON.parse(text) as { applied?: unknown; bootId?: unknown };
			if (!Array.isArray(parsed.applied)) return;
			// Another boot (or a cache from before boot ids were recorded): keep every id for removal,
			// but drop the fingerprints so each workload is applied again and the helper rewrites
			// what lived under /run.
			const sameBoot = this.bootId === null || parsed.bootId === this.bootId;
			if (!sameBoot) this.log('info', 'The node rebooted since the last apply; every workload is applied again');
			for (const entry of parsed.applied) {
				if (typeof entry !== 'object' || entry === null) continue;
				const record = entry as Record<string, unknown>;
				if (typeof record.id !== 'string' || typeof record.fingerprint !== 'string') continue;
				if (typeof record.activationVersion !== 'string') continue;
				const restarts =
					typeof record.restarts === 'number' && Number.isInteger(record.restarts) && record.restarts >= 0
						? record.restarts
						: 0;
				this.applied.set(record.id, {
					fingerprint: sameBoot ? record.fingerprint : '',
					activationVersion: record.activationVersion,
					restarts,
				});
			}
		} catch {
			this.log('warn', 'Ignoring an unreadable workload diff cache');
		}
	}

	private async persistState(): Promise<void> {
		if (!this.statePath) {
			this.dirty = false;
			return;
		}
		this.dirty = false;
		try {
			await atomicWriteFile(
				this.statePath,
				`${JSON.stringify({
					version: 1,
					...(this.bootId ? { bootId: this.bootId } : {}),
					applied: [...this.applied.entries()].map(([id, entry]) => ({ id, ...entry })),
				})}\n`,
			);
		} catch (error) {
			// A read-only data dir must not take the agent down; the next converge retries.
			this.dirty = true;
			this.log('warn', `Could not persist the workload diff cache: ${errorText(error)}`);
		}
	}
}

/** Heartbeat `workloads[]` with only the fields the protocol accepts. */
export function workloadHeartbeat(reports: WorkloadRuntimeReport[]): Array<{
	id: string;
	status: WorkloadStatus;
	restarts: number;
	memoryBytes?: number;
	cpuNanos?: number;
	reason?: string;
}> {
	return reports.map((report) => ({
		id: report.id,
		status: report.status,
		restarts: report.restarts,
		...(report.memoryBytes !== undefined ? { memoryBytes: report.memoryBytes } : {}),
		...(report.cpuNanos !== undefined ? { cpuNanos: report.cpuNanos } : {}),
		// The protocol caps the text; one long journal line must not get the whole heartbeat refused.
		...(report.reason ? { reason: report.reason.slice(0, 500) } : {}),
	}));
}

/** TLS state for the heartbeat; the CA PEM is public and the private key stays on the node. */
export function databaseTlsHeartbeat(
	reports: WorkloadRuntimeReport[],
): Array<{ id: string; enabled: boolean; caPem: string | null; error: string | null }> {
	return reports
		.filter((report) => report.tls)
		.map((report) => ({
			id: report.id,
			enabled: report.tls?.enabled ?? false,
			caPem: report.tls?.caPem ?? null,
			error: report.tls?.error ?? null,
		}));
}

/**
 * One health probe. Socket-activated processes are reached through their socket (Caddy does the
 * same); databases get a TCP probe on their loopback port; everything else answers HTTP on
 * loopback.
 */
export async function probeWorkloadHealth(
	workload: WorkloadDesired,
	socketDir: string,
	signal: AbortSignal,
	// Injection point for tests: the default is the global fetch, which does not accept `unix:`.
	fetcher: typeof fetch = fetch,
): Promise<boolean> {
	// Workers (plan 21) listen on nothing; the caller only probes a unit systemd reports active.
	if (workload.ingress === 'none') return true;
	if (workload.database) return probeDatabasePort(workload.port, signal, { engine: workload.database.engine });
	if (workload.broker)
		return probeDatabasePort(workload.port, signal, { handshake: brokerProbeHandshake(workload.broker.engine) });
	// Agent machines publish nothing; on another node the server's port is not theirs to probe.
	if (workload.kubernetes?.role === 'agent') return true;
	if (workload.kubernetes) return probeKubernetesApi(workload.port, signal, fetcher);
	// HA-PLAN H25: `readinessPath` gates traffic and is what the copy reports ready on;
	// `healthPath` stays liveness (systemd restarts on exit, never on a failed HTTP probe).
	const healthPath = workload.objectStorage
		? STORAGE_HEALTH_PATH
		: (workload.readinessPath ?? workload.healthPath);
	// A function host is socket-activated like a process app, but its socket is named after the
	// desired-state id: the workload id for replica 0, `<id>-r<n>` for the rest (phase 4). A process
	// app keeps the project socket the helper has always created.
	const socketName = workload.runtime === 'function' ? workload.id : workload.projectId;
	const socketPath =
		(workload.runtime === 'process' || workload.runtime === 'function') && workload.socketActivation
			? `${socketDir}/${socketName}.sock`
			: null;
	const url = socketPath
		? `http://localhost${healthPath}`
		: `http://127.0.0.1:${workload.port}${healthPath}`;
	try {
		const response = await fetcher(url, {
			method: 'GET',
			redirect: 'manual',
			headers: { 'user-agent': 'yoal-agent-health' },
			signal: AbortSignal.any([signal, AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS)]),
			...(socketPath ? { unix: socketPath } : {}),
		});
		return response.status >= 200 && response.status < 400;
	} catch {
		return false;
	}
}

/** Postgres `SSLRequest`: length 8, code 80877103. The server answers one byte, `S` or `N`. */
const POSTGRES_SSL_REQUEST = new Uint8Array([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);

/**
 * MongoDB `OP_MSG` (opCode 2013) carrying `{ hello: 1, $db: "admin" }`. `hello` needs no
 * authentication; only a running `mongod` answers it.
 */
const MONGODB_HELLO = new Uint8Array([
	0x34, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xdd, 0x07, 0x00, 0x00,
	0x00, 0x00, 0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00, 0x10, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x00,
	0x01, 0x00, 0x00, 0x00, 0x02, 0x24, 0x64, 0x62, 0x00, 0x06, 0x00, 0x00, 0x00, 0x61, 0x64, 0x6d,
	0x69, 0x6e, 0x00, 0x00,
]);

/** RESP inline `PING`. Without credentials Valkey/Redis answer `-NOAUTH`, which still proves it is up. */
const RESP_PING = new TextEncoder().encode('PING\r\n');

/** ClickHouse's unauthenticated HTTP liveness endpoint; the server answers `200 Ok.`. */
const CLICKHOUSE_PING = new TextEncoder().encode('GET /ping HTTP/1.0\r\nHost: localhost\r\n\r\n');

/**
 * Per-engine handshake: what the probe sends after connecting (null: the server speaks first) and
 * whether the first bytes it gets back come from the real server, not Podman's port forwarder.
 */
export interface ProbeHandshake {
	send: Uint8Array | null;
	accept(data: Uint8Array): boolean;
}

export function probeHandshake(engine: DatabaseEngine): ProbeHandshake {
	switch (engine) {
		case 'postgres':
			return { send: POSTGRES_SSL_REQUEST, accept: (data) => data[0] === 0x53 || data[0] === 0x4e };
		case 'mysql':
		case 'mariadb':
			// The server greets first: a protocol-10 handshake (byte 4 is 0x0a), or an error packet
			// (0xff) when it is up but refusing, which still means it is running.
			return { send: null, accept: (data) => data.length >= 5 && (data[4] === 0x0a || data[4] === 0xff) };
		case 'mongodb':
			// Any reply header whose opCode is OP_MSG (2013) or the legacy OP_REPLY (1).
			return {
				send: MONGODB_HELLO,
				accept: (data) => {
					if (data.length < 16) return false;
					const opCode = data[12]! | (data[13]! << 8) | (data[14]! << 16) | (data[15]! << 24);
					return opCode === 2013 || opCode === 1;
				},
			};
		case 'valkey':
		case 'redis': {
			return {
				send: RESP_PING,
				accept: (data) => {
					const text = new TextDecoder().decode(data.subarray(0, 16));
					// `-LOADING` means the dataset is still being read from disk: not ready yet.
					return (text.startsWith('+') || text.startsWith('-')) && !text.startsWith('-LOADING');
				},
			};
		}
		case 'clickhouse':
			// Only a running server sends a status line. During the entrypoint's first-start init the
			// server listens on its own loopback only, so the probe stays down until it is done.
			return {
				send: CLICKHOUSE_PING,
				accept: (data) => /^HTTP\/1\.[01] 200 /.test(new TextDecoder().decode(data.subarray(0, 16))),
			};
	}
}

/**
 * A Kubernetes machine is up when its API server answers HTTP on the loopback port (docs/KUBERNETES.md
 * §5.3). Podman's forwarder accepts a TCP connect before k3s listens, so a bare connect proves nothing.
 * `/livez` is open to anonymous callers; a 401 (anonymous auth off on a plain-http dev install) still
 * means the server is serving. Agent machines probe their server's port too.
 */
export async function probeKubernetesApi(port: number, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<boolean> {
	if (signal.aborted) return false;
	try {
		const response = await fetcher(`https://127.0.0.1:${port}/livez`, {
			signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
			// The machine's CA is its own; this is a loopback liveness check, not a trust decision.
			tls: { rejectUnauthorized: false },
		} as RequestInit);
		await response.body?.cancel().catch(() => undefined);
		return response.status < 500;
	} catch {
		return false;
	}
}

/**
 * Broker handshake (D111). A NATS server greets every connection with `INFO {…}` before the client
 * says anything; Podman's forwarder accepts the TCP connect but never sends that line.
 */
export function brokerProbeHandshake(engine: BrokerEngine): ProbeHandshake {
	switch (engine) {
		case 'nats':
			return { send: null, accept: (data) => new TextDecoder().decode(data.subarray(0, 5)) === 'INFO ' };
	}
}

/**
 * TCP health probe for a database on `127.0.0.1:<port>`. A bare connect can succeed against a
 * port forwarder before the server is up, so the probe performs the engine's smallest handshake
 * (Postgres `SSLRequest`, the MySQL greeting, MongoDB `hello`, RESP `PING`, ClickHouse `GET /ping`)
 * and waits for an answer
 * only the server itself gives. No credentials are ever sent.
 */
export function probeDatabasePort(
	port: number,
	signal: AbortSignal,
	options: {
		engine?: DatabaseEngine;
		/** An explicit handshake (brokers); wins over `engine`. */
		handshake?: ProbeHandshake;
		postgres?: boolean;
		timeoutMs?: number;
		hostname?: string;
	} = {},
): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);
	// `postgres: false` (older callers) means "a bare TCP connect is enough".
	const handshake =
		options.handshake ??
		(options.postgres === false && !options.engine ? null : probeHandshake(options.engine ?? 'postgres'));
	return new Promise<boolean>((resolve) => {
		let settled = false;
		let socket: { end(): void } | null = null;
		const finish = (ok: boolean): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
			try {
				socket?.end();
			} catch {
				// Already closed.
			}
			resolve(ok);
		};
		const onAbort = (): void => finish(false);
		const timer = setTimeout(() => finish(false), options.timeoutMs ?? HEALTH_PROBE_TIMEOUT_MS);
		signal.addEventListener('abort', onAbort, { once: true });
		Bun.connect({
			hostname: options.hostname ?? '127.0.0.1',
			port,
			socket: {
				open(opened) {
					socket = opened;
					if (!handshake) finish(true);
					else if (handshake.send) opened.write(handshake.send);
				},
				data(_socket, data) {
					finish(handshake ? handshake.accept(data) : true);
				},
				end() {
					finish(false);
				},
				close() {
					finish(false);
				},
				error() {
					finish(false);
				},
				connectError() {
					finish(false);
				},
			},
		}).then(
			(connected) => {
				socket = connected;
				if (settled) connected.end();
			},
			() => finish(false),
		);
	});
}

function reportFromStatus(status: HelperWorkloadStatus): WorkloadRuntimeReport {
	return {
		id: status.id,
		status: status.status,
		restarts: status.restarts,
		...(status.memoryBytes !== undefined ? { memoryBytes: status.memoryBytes } : {}),
		...(status.cpuNanos !== undefined ? { cpuNanos: status.cpuNanos } : {}),
		...(status.tls ? { tls: status.tls } : {}),
	};
}

/**
 * Everything that affects the rendered unit, not just activation. `activationVersion` in the
 * contract hashes env/secrets/command/image/port, so resource or health changes must be part of
 * the agent's own diff or they would never restart the unit.
 */
/**
 * True when this workload is stopped on purpose when idle: a function host (phase 3, FN4) or a
 * socket-activated process app with `idleStopSeconds` (D121). Its socket keeps listening.
 */
export function isIdleStoppable(workload: WorkloadDesired | undefined): boolean {
	if (workload?.runtime === 'function') return (workload.function?.idleStopSeconds ?? 0) > 0;
	return workload?.runtime === 'process' && workload.socketActivation && (workload.idleStopSeconds ?? 0) > 0;
}

/**
 * D381: how long a new copy may take to answer its health path, and how often it is probed. The
 * app's own settings win; otherwise the node's `YOAL_WORKLOAD_HEALTH_TIMEOUT_MS` and the fixed
 * 500 ms interval. Neither is in the fingerprint: changing them never restarts a copy.
 */
export function healthWaitSettings(
	workload: Pick<WorkloadDesired, 'healthTimeoutSeconds' | 'healthIntervalSeconds'>,
	nodeTimeoutMs: number,
): { timeoutMs: number; intervalMs: number } {
	return {
		timeoutMs: workload.healthTimeoutSeconds !== undefined ? workload.healthTimeoutSeconds * 1000 : nodeTimeoutMs,
		intervalMs: workload.healthIntervalSeconds !== undefined ? workload.healthIntervalSeconds * 1000 : HEALTH_PROBE_INTERVAL_MS,
	};
}

export function workloadFingerprint(workload: WorkloadDesired): string {
	return JSON.stringify({
		id: workload.id,
		projectId: workload.projectId,
		runtime: workload.runtime,
		release: workload.release,
		memoryMb: workload.memoryMb,
		cpus: workload.cpus,
		port: workload.port,
		healthPath: workload.healthPath,
		socketActivation: workload.socketActivation,
		dataSizeMb: workload.dataSizeMb,
		// Worker and runner profiles change the unit; only present when set (no restart on upgrade).
		...(workload.ingress ? { ingress: workload.ingress } : {}),
		// Node.js apps (D125) get a different default command and the fd-3 preload.
		...(workload.engine ? { engine: workload.engine } : {}),
		...(workload.runner ? { runner: workload.runner.provider } : {}),
		// Turning workload identity on changes the rendered unit (mount/credential), so it must
		// re-apply even though the activation version did not move.
		...(workload.identity ? { identity: true } : {}),
		...addHostsFingerprint(workload),
		// A disk move must re-render the unit and restart the container (D169).
		...(workload.volumeId ? { volumeId: workload.volumeId } : {}),
		// Only present for databases, so existing app fingerprints (and units) stay unchanged.
		...(workload.database
			? {
					database: {
						engine: workload.database.engine,
						version: workload.database.version,
						...(workload.database.variant ? { variant: workload.database.variant } : {}),
						...(workload.database.tls ? { tls: true } : {}),
					},
				}
			: {}),
		// Engine + version only: buckets, users and keysVersion are converged over S3 and must never
		// restart the container.
		...(workload.objectStorage
			? { objectStorage: { engine: workload.objectStorage.engine, version: workload.objectStorage.version } }
			: {}),
		// Only present for brokers; the store cap is written into the rendered config.
		...(workload.broker ? { broker: workload.broker } : {}),
		// AI model servers: engine, manifestHash, args and env are rendered into the unit, and the
		// template revision rolls a changed unit out to running servers on upgrade.
		...(workload.aiServer
			? {
					aiServer: {
						unitRevision: AI_SERVER_UNIT_REVISION,
						engine: workload.aiServer.engine,
						engineVersion: workload.aiServer.engineVersion,
						modelName: workload.aiServer.modelName,
						manifestHash: workload.aiServer.manifestHash,
						containerPort: workload.aiServer.containerPort,
						readinessPath: workload.aiServer.readinessPath,
						args: workload.aiServer.args,
						engineEnv: workload.aiServer.engineEnv,
						shmSizeMb: workload.aiServer.shmSizeMb,
					},
				}
			: {}),
		// Kubernetes machines: minor, role, tier and API host are all rendered into the unit.
		...(workload.kubernetes ? { kubernetes: workload.kubernetes } : {}),
		// A cloud shell's disk size is rendered into its mount (D236).
		...(workload.cloudShell ? { cloudShell: workload.cloudShell } : {}),
		// A function's bindings, compatibility date and assets are part of the rendered workerd
		// config, so a change must re-render and restart the host.
		...(workload.function ? { function: workload.function } : {}),
		// Every compose unit and route is rendered from this block; a service change must re-apply.
		...(workload.compose ? { compose: workload.compose } : {}),
		env: Object.entries(workload.env).sort(([a], [b]) => a.localeCompare(b)),
		secrets: workload.secrets
			.map((secret) => ({ name: secret.name, delivery: secret.delivery, version: secret.version ?? null }))
			.sort((a, b) => a.name.localeCompare(b.name)),
	});
}

/**
 * Forward the optional spec fields (`command`, `image`, `database`, `objectStorage`) to the helper
 * in normalised form. Without them the helper uses its `bun run start` default or rejects a
 * container with a clear message; a `database` or `objectStorage` profile switches it to the fixed
 * managed-service unit (D61, S1). The storage profile is cut down to engine + version: bucket names
 * and access key ids are the agent's business, not the privileged helper's.
 */
export function withOptionalSpec(workload: WorkloadDesired): WorkloadDesired {
	const candidate = workload as WorkloadDesired & { command?: unknown; image?: unknown; database?: unknown };
	const extras: {
		command?: string[];
		image?: string;
		database?: WorkloadDesired['database'];
		objectStorage?: WorkloadDesired['objectStorage'];
		broker?: WorkloadDesired['broker'];
		aiServer?: WorkloadDesired['aiServer'];
		compose?: WorkloadDesired['compose'];
	} = {};
	if (Array.isArray(candidate.command) && candidate.command.every((arg) => typeof arg === 'string'))
		extras.command = candidate.command as string[];
	if (typeof candidate.image === 'string') extras.image = candidate.image;
	// Compose services are validated by the control plane; the helper validates the wire shape again.
	if (workload.compose) extras.compose = workload.compose;
	// The helper derives image, user and mounts from this profile (D61).
	const database = candidate.database as { engine?: unknown; version?: unknown; variant?: unknown } | undefined;
	if (database && typeof database.engine === 'string' && typeof database.version === 'string')
		extras.database = {
			engine: database.engine as NonNullable<WorkloadDesired['database']>['engine'],
			version: database.version,
			// Yoal-built Postgres image variants (D126); absent means the engine's own image.
			...(database.variant === 'postgis' || database.variant === 'pg_cron' ? { variant: database.variant } : {}),
			...((candidate.database as { tls?: unknown } | undefined)?.tls === true ? { tls: true } : {}),
			// Point-in-time recovery (docs/PITR.md): without it the helper renders no WAL archiving.
			// The helper validates the stanza and timeout.
			...(() => {
				const pitr = (candidate.database as { pitr?: { stanza?: unknown; archiveTimeoutSeconds?: unknown } }).pitr;
				return pitr && typeof pitr.stanza === 'string' && typeof pitr.archiveTimeoutSeconds === 'number'
					? { pitr: { stanza: pitr.stanza, archiveTimeoutSeconds: pitr.archiveTimeoutSeconds } }
					: {};
			})(),
			// A read replica's standby slot (C7); the helper validates the name.
			...(typeof (candidate.database as { replica?: { slot?: unknown } } | undefined)?.replica?.slot === 'string'
				? { replica: { slot: (candidate.database as { replica: { slot: string } }).replica.slot } }
				: {}),
		};
	if (workload.objectStorage)
		extras.objectStorage = {
			engine: workload.objectStorage.engine,
			version: workload.objectStorage.version,
		} as WorkloadDesired['objectStorage'];
	// The helper derives image, user, config and mounts from the broker profile (D111).
	if (workload.broker)
		extras.broker = {
			engine: workload.broker.engine,
			version: workload.broker.version,
			storageMb: workload.broker.storageMb,
		};
	// Strip agent-only download source/manifest before forwarding AI server profile to the helper.
	if (workload.aiServer)
		extras.aiServer = {
			engine: workload.aiServer.engine,
			engineVersion: workload.aiServer.engineVersion,
			modelName: workload.aiServer.modelName,
			manifestHash: workload.aiServer.manifestHash,
			containerPort: workload.aiServer.containerPort,
			readinessPath: workload.aiServer.readinessPath,
			args: workload.aiServer.args,
			engineEnv: workload.aiServer.engineEnv,
			...(workload.aiServer.shmSizeMb !== undefined ? { shmSizeMb: workload.aiServer.shmSizeMb } : {}),
		};
	// The lease is the agent's rule, not part of the unit: the helper never sees it.
	const { runLease: _lease, ...unit } = workload;
	return { ...unit, ...extras };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const finish = (): void => {
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
			resolve();
		};
		const onAbort = (): void => finish();
		const timer = setTimeout(finish, ms);
		signal.addEventListener('abort', onAbort, { once: true });
	});
}

function errorText(error: unknown): string {
	if (error instanceof Error) return error.name === 'AbortError' ? 'aborted' : error.message;
	return String(error);
}

function isNotFound(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as NodeJS.ErrnoException).code === 'ENOENT'
	);
}
