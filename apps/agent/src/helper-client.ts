/** The helper's background Kubernetes component job (docs/KUBERNETES.md K2). */
export interface KubernetesComponentJob {
	running: boolean;
	action: 'install' | 'remove' | null;
	startedAt: string | null;
	finishedAt: string | null;
	error: string | null;
	report: unknown;
}

import {
	databaseReplicationSlotStatusSchema,
	type DatabaseReplicationSlotStatus,
	appVolumeSnapshotMethods,
	type AppVolumeNodeRef,
	type AppVolumeSnapshotMethod,
	volumeInventorySchema,
	type WireguardState,
	type WireguardStatus,
	wireguardStatusSchema,
	type NodeVolumeDesired,
	type VolumeInventory,
	type WorkloadActivation,
	type WorkloadDesired,
	type WorkloadStatus,
	type PlatformLogUnit,
	poolBenchResultSchema,
	poolStatusSchema,
} from '@yoal/contracts';
import type { HelperNodeUpdateApi, HelperNodeUpdateRollback } from './node-update.ts';
import type { HelperMailApi } from './mail-bridge.ts';
import type { HelperShareApi } from './share-mounts.ts';
import type { HelperDiskApi } from './disk-mounts.ts';
import type { HelperVolumeProfileApi } from './volume-profiles.ts';
import type { HelperPoolApi } from './pools.ts';
import type { HelperJobApi, HelperJobStatus } from './jobs.ts';
import type { NodeEnvResult } from './node-env.ts';

/**
 * Client for the privileged helper's fixed verbs. The agent is unprivileged (D26): this is its
 * only way to start, stop or inspect a workload. Transport is a root-only unix socket; there is no
 * TCP fallback and no command passthrough.
 */

export interface HelperWorkloadStatus {
	id: string;
	status: WorkloadStatus;
	restarts: number;
	memoryBytes?: number;
	cpuNanos?: number;
	/** Managed databases only: TLS state derived from the helper's certificate files. */
	tls?: { enabled: boolean; caPem: string | null; error: string | null };
}

export interface HelperLogEntry {
	cursor: string;
	/** Epoch milliseconds. */
	ts: number;
	/** Syslog priority: 0–3 error, 4 warning, 5–6 info, 7 debug. */
	priority: number;
	message: string;
}

export interface HelperLogResult {
	entries: HelperLogEntry[];
	nextCursor: string | null;
}

export interface LogReadOptions {
	cursor?: string;
	lines?: number;
}

export interface HelperApi {
	ensureSlice(options: { memoryMb: number; cpuWeight?: number }): Promise<void>;
	apply(input: {
		workload: WorkloadDesired;
		activation: WorkloadActivation;
		/**
		 * Functions only: the rendered workerd config, shim module and any extra binding-service
		 * modules (FN2, PLAN.md). `files` is omitted when a build needs none.
		 */
		function?: { config: string; shim: string; files?: Record<string, string> };
	}): Promise<HelperWorkloadStatus>;
	remove(id: string): Promise<void>;
	status(id: string): Promise<HelperWorkloadStatus>;
	/** Batched status for many workloads in one helper call (docs/IDLE-COST.md H4). */
	statusBatch?(ids: string[]): Promise<HelperWorkloadStatus[]>;
	/** Stop one workload's service; its `.socket` unit keeps listening (FN4 scale to zero). */
	stop(id: string): Promise<void>;
	/** Restart a socket-activated workload's service, then its socket (FN5 watchdog). */
	restart(id: string): Promise<void>;
	/** Rotate one workload's 0400 identity token file without restarting it (IAM.md I18). */
	setIdentity?(id: string, token: string): Promise<void>;
	logs(id: string, options?: LogReadOptions): Promise<HelperLogResult>;
	/** Batched workload log read in one helper IPC call (docs/IDLE-COST.md H6). */
	logsBatch?(
		cursors: Record<string, string | null>,
		lines?: number,
	): Promise<{ results: Record<string, HelperLogResult>; errors: Record<string, string> }>;
	/** Delete a purged database's unit and data dir (D59). Idempotent. */
	purge(id: string): Promise<void>;
	/** Stream a `pg_dump -Fc` artifact from the helper (docs/DATABASES.md §9). */
	dumpDatabase(id: string): Promise<{ body: ReadableStream<Uint8Array>; sizeBytes: number | null }>;
	/** Stream a dump into a managed database. */
	restoreDatabase(id: string, body: ReadableStream<Uint8Array> | null): Promise<void>;
	/** Apply a rotated owner/monitor password. */
	rotateDatabaseRole(id: string, role: 'owner' | 'monitor', password: string): Promise<void>;
	/** Grant or revoke a named database role (plan 04b). */
	applyDatabaseCredential(
		id: string,
		action: 'grant' | 'revoke',
		role: 'owner' | 'app' | 'monitor' | 'readonly' | 'backup',
		username: string,
		password?: string,
	): Promise<void>;
	/** Restart only the PgBouncer sidecar. */
	restartPooler(id: string): Promise<void>;
	/**
	 * Streaming replication (docs/CLUSTERING.md §9.2, C7): keep a primary's role, `pg_hba` rule and
	 * exactly `slots` (empty tears down); sample its slots; promote a replica and hand it over.
	 */
	replicationConfigure(id: string, input: { slots: string[]; password: string | null }): Promise<void>;
	replicationStatus(id: string): Promise<DatabaseReplicationSlotStatus[]>;
	replicaPromote(replicaId: string, databaseId: string, options?: { inPlace?: boolean }): Promise<{ lsn: string | null; promoted: boolean; error?: string }>;
	/** Set or clear the synchronous set (H23); validated names only. */
	syncConfigure(id: string, members: string[]): Promise<void>;
	/** Write the barrier commit; returns the position the target must replay. */
	syncBarrier(id: string): Promise<string>;
	writesStop(id: string): Promise<void>;
	writesResume(id: string): Promise<void>;
	/** Flush the primary before the switchover drain. */
	checkpoint(id: string): Promise<void>;
	fenceWorkload(id: string, mode: 'stop' | 'readonly'): Promise<void>;
	memberStatus(id: string): Promise<{ inRecovery: boolean; lsn: string | null; streaming: boolean; readOnly: boolean }>;
	/** Rewind an old primary onto the new primary and adopt it as `replicaId` (HA-PLAN W10). */
	rewindReplica(
		replicaId: string,
		input: { databaseId: string; walLogHints: boolean; user: string; password: string },
	): Promise<{ rewound: boolean; fallback: 'rebuild' | null; reason: string | null }>;
	/** Write the 0400 pgBackRest config for PITR (docs/PITR.md); `stanza` belongs to the database. */
	pitrConfigure(
		id: string,
		repo: unknown,
		stanza: string,
	): Promise<{ stanza: string; configPath: string }>;
	/** Run a full or differential base backup in the database's stanza. */
	pitrBaseBackup(id: string, type: string, stanza: string): Promise<{ stanza: string; type: string }>;
	/** Restore to a timestamp into a new database and verify it. */
	pitrRestore(
		id: string,
		input: { targetDatabaseId: string; targetTime: number },
	): Promise<{ targetDatabaseId: string; targetTime: number; verified: true }>;
	/** Credential-free repository/archive status. */
	pitrStatus(id: string): Promise<HelperPitrStatus>;
}

/** The native studio process's fixed verbs (plan 22). Kept apart from `HelperApi` so test fakes need not grow. */
export interface HelperStudioApi {
	/** `systemctl start yoal-studio.service`; no arguments. */
	studioStart(): Promise<void>;
	/** `systemctl stop yoal-studio.service`; no arguments. */
	studioStop(): Promise<void>;
}

/** The read-only studio principal verb (plan 22 track G). Apart from `HelperApi` so test fakes need not grow. */
export interface HelperStudioPrincipalApi {
	/** Create or update `yoal_studio_ro` in a managed database; the helper picks the engine. */
	ensureStudioPrincipal(id: string, user: string, password: string): Promise<void>;
}

/** App-volume data verbs (docs/VOLUMES.md). Apart from `HelperApi` so test fakes need not grow. */
export interface HelperAppVolumeApi {
	/** Allocated bytes per volume (`du -B1`); null with an error for one the helper could not read. */
	appVolumeUsage(
		volumes: AppVolumeNodeRef[],
		signal?: AbortSignal,
	): Promise<Array<{ id: string; usedBytes: number | null; error?: string }>>;
	/** Delete a trashed volume's directory. Idempotent. */
	purgeAppVolume(volume: AppVolumeNodeRef, signal?: AbortSignal): Promise<void>;
	/** Start a snapshot; the helper pauses `writers` while it copies and streams a gzip tar. */
	snapshotAppVolume(
		input: { volume: AppVolumeNodeRef; snapshotId: string; quiesce: boolean; writers: string[] },
		signal?: AbortSignal,
	): Promise<{ method: AppVolumeSnapshotMethod; body: ReadableStream<Uint8Array> }>;
	/** Stream a snapshot archive into a new, empty volume; the helper empties it again on failure. */
	restoreAppVolume(volume: AppVolumeNodeRef, body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<void>;
}

export interface HelperPitrStatus {
	configured: boolean;
	stanza: string;
	repo: { bucket: string | null; region: string | null; endpoint: string | null; path: string | null };
	archiveStatus: 'ok' | 'failing' | 'unknown';
	/** The recoverable window (epoch ms) and repository state; null/0 from older helpers. */
	recoverableFrom: number | null;
	recoverableTo: number | null;
	backupCount: number;
	newestBackupAt: number | null;
	newestBackupType: 'full' | 'diff' | 'incr' | null;
	lastArchivedAt: number | null;
	repoMessage: string | null;
}

export class HelperError extends Error {
	constructor(
		message: string,
		/** The helper's HTTP status, when it answered at all. */
		readonly status?: number,
	) {
		super(message);
		this.name = 'HelperError';
	}
}

const HEALTH_TIMEOUT_MS = 3_000;
const SLICE_TIMEOUT_MS = 30_000;
const APPLY_TIMEOUT_MS = 90_000;
const REMOVE_TIMEOUT_MS = 60_000;
/** Stopping Postgres (TimeoutStopSec=120) plus deleting a large data dir. */
const PURGE_TIMEOUT_MS = 300_000;
/** Removing many images can take a while; the agent never waits on it during a reconcile. */
const IMAGE_PRUNE_TIMEOUT_MS = 300_000;
const STATUS_TIMEOUT_MS = 2_000;
/** `systemctl stop` waits for the unit's TimeoutStopSec; a restart is the same plus a start. */
const LIFECYCLE_TIMEOUT_MS = 120_000;
const VOLUME_TIMEOUT_MS = 10_000;
/** A mount against an unreachable server waits for the kernel's own timeouts. */
const SHARE_MOUNT_TIMEOUT_MS = 90_000;
const LOG_TIMEOUT_MS = 8_000;
/** Starting or stopping the studio unit is a local systemctl call. */
const STUDIO_TIMEOUT_MS = 30_000;
/** Download plus checksum of the node bundle; the helper bounds the download at 10 minutes. */
const NODE_UPDATE_TIMEOUT_MS = 11 * 60_000;
/** Confirm and guard status are a file read and two systemctl calls. */
const NODE_UPDATE_GUARD_TIMEOUT_MS = 30_000;
/** Kernel WireGuard apply is a handful of local commands. */
const WIREGUARD_TIMEOUT_MS = 30_000;
/** `du` over every app volume on the node. */
const APP_VOLUME_USAGE_TIMEOUT_MS = 5 * 60_000;
const APP_VOLUME_PURGE_TIMEOUT_MS = 10 * 60_000;
/** Whole snapshot or restore stream; the helper bounds a paused copy at 15 minutes itself. */
const APP_VOLUME_STREAM_TIMEOUT_MS = 6 * 60 * 60_000;
const STATUSES: readonly WorkloadStatus[] = ['pending', 'starting', 'running', 'failed', 'stopped'];

export class HelperClient
	implements
		HelperApi,
		HelperStudioApi,
		HelperStudioPrincipalApi,
		HelperNodeUpdateApi,
		HelperMailApi,
		HelperAppVolumeApi,
		HelperShareApi,
		HelperDiskApi,
		HelperVolumeProfileApi,
		HelperPoolApi
{
	constructor(
		readonly socketPath: string,
		private readonly timeouts: { health?: number; apply?: number } = {},
	) {}

	async health(signal?: AbortSignal): Promise<{ ok: boolean; version?: string }> {
		const body = await this.request('GET', '/healthz', undefined, this.timeouts.health ?? HEALTH_TIMEOUT_MS, signal);
		const record = asRecord(body);
		return { ok: record.ok === true, ...(typeof record.version === 'string' ? { version: record.version } : {}) };
	}

	async ensureSlice(options: { memoryMb: number; cpuWeight?: number }): Promise<void> {
		await this.request('POST', '/v1/slice', options, SLICE_TIMEOUT_MS);
	}

	async apply(input: {
		workload: WorkloadDesired;
		activation: WorkloadActivation;
		function?: { config: string; shim: string; files?: Record<string, string> };
	}): Promise<HelperWorkloadStatus> {
		const body = await this.request(
			'POST',
			'/v1/workloads',
			{
				workload: input.workload,
				activation: input.activation,
				// Omitted entirely for non-function workloads, so their request body is unchanged.
				...(input.function ? { function: input.function } : {}),
			},
			this.timeouts.apply ?? APPLY_TIMEOUT_MS,
		);
		return parseStatus(asRecord(body).workload);
	}

	async remove(id: string): Promise<void> {
		await this.request('DELETE', `/v1/workloads/${encodeURIComponent(id)}`, undefined, REMOVE_TIMEOUT_MS);
	}

	async purge(id: string): Promise<void> {
		await this.request('POST', `/v1/workloads/${encodeURIComponent(id)}/purge`, undefined, PURGE_TIMEOUT_MS);
	}

	/** Kubernetes machine status through the helper's fixed `kubectl` reads (docs/KUBERNETES.md). */
	async kubernetesStatus(
		id: string,
		signal?: AbortSignal,
		keep: readonly string[] = [],
	): Promise<{ apiReady: boolean; nodesReady: number; nodesTotal: number; deprecatedApis: string[] }> {
		const payload = (await this.request('POST', `/v1/kubernetes/${encodeURIComponent(id)}/status`, { keep }, 60_000, signal)) as {
			status?: { apiReady?: unknown; nodesReady?: unknown; nodesTotal?: unknown; deprecatedApis?: unknown };
		} | null;
		const status = payload?.status ?? {};
		return {
			apiReady: status.apiReady === true,
			nodesReady: typeof status.nodesReady === 'number' ? status.nodesReady : 0,
			nodesTotal: typeof status.nodesTotal === 'number' ? status.nodesTotal : 0,
			deprecatedApis: Array.isArray(status.deprecatedApis)
				? status.deprecatedApis.filter((entry): entry is string => typeof entry === 'string')
				: [],
		};
	}

	/** Start installing or removing the Kubernetes component (a background job in the helper). */
	async startKubernetesComponent(action: 'install' | 'remove', purge: boolean, signal?: AbortSignal): Promise<KubernetesComponentJob> {
		const payload = (await this.request('POST', '/v1/components/kubernetes', { action, purge }, 30_000, signal)) as { job?: KubernetesComponentJob } | null;
		if (!payload?.job) throw new HelperError('helper returned no component job');
		return payload.job;
	}

	async kubernetesComponentJob(signal?: AbortSignal): Promise<KubernetesComponentJob> {
		const payload = (await this.request('GET', '/v1/components/kubernetes', undefined, 30_000, signal)) as { job?: KubernetesComponentJob } | null;
		if (!payload?.job) throw new HelperError('helper returned no component job');
		return payload.job;
	}

	/** A datastore snapshot as a gzipped tar (K14). */
	async kubernetesSnapshot(id: string, datastore: 'sqlite' | 'etcd'): Promise<ReadableStream<Uint8Array>> {
		const response = await fetch(`http://localhost/v1/kubernetes/${encodeURIComponent(id)}/snapshot?datastore=${datastore}`, {
			method: 'GET',
			unix: this.socketPath,
			signal: AbortSignal.timeout(60 * 60_000),
		});
		if (!response.ok || !response.body) {
			const text = await response.text().catch(() => '');
			throw new HelperError(`helper snapshot ${id} -> ${response.status}${text ? `: ${text}` : ''}`);
		}
		return response.body;
	}

	/** Unpack a snapshot into a machine that has not started yet (K14). */
	async kubernetesRestore(id: string, body: ReadableStream<Uint8Array>): Promise<void> {
		const response = await fetch(`http://localhost/v1/kubernetes/${encodeURIComponent(id)}/restore`, {
			method: 'POST',
			unix: this.socketPath,
			signal: AbortSignal.timeout(60 * 60_000),
			headers: { 'content-type': 'application/gzip' },
			body: body as never,
			duplex: 'half',
		} as RequestInit & { duplex: 'half' });
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new HelperError(`helper restore ${id} -> ${response.status}${text ? `: ${text}` : ''}`);
		}
	}

	/** Replace the helper-owned manifests in a server machine's auto-deploy directory. */
	async kubernetesManifests(id: string, files: Record<string, string>, signal?: AbortSignal): Promise<void> {
		await this.request('POST', `/v1/kubernetes/${encodeURIComponent(id)}/manifests`, { files }, 120_000, signal);
	}

	async dumpDatabase(id: string): Promise<{ body: ReadableStream<Uint8Array>; sizeBytes: number | null }> {
		const response = await fetch(`http://localhost/v1/workloads/${encodeURIComponent(id)}/dump`, {
			method: 'GET',
			unix: this.socketPath,
			signal: AbortSignal.timeout(10 * 60_000),
		});
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new HelperError(`helper dump ${id} -> ${response.status}${text ? `: ${text}` : ''}`);
		}
		if (!response.body) throw new HelperError(`helper dump ${id} returned no body`);
		const length = Number(response.headers.get('content-length') ?? '');
		return { body: response.body, sizeBytes: Number.isFinite(length) ? length : null };
	}

	async restartPooler(id: string): Promise<void> {
		await this.request(
			'POST',
			`/v1/workloads/${encodeURIComponent(id)}/pooler/restart`,
			undefined,
			30_000,
		);
	}

	async replicationConfigure(id: string, input: { slots: string[]; password: string | null }): Promise<void> {
		await this.request('POST', `/v1/workloads/${encodeURIComponent(id)}/replication/configure`, input, 60_000);
	}

	async replicationStatus(id: string): Promise<DatabaseReplicationSlotStatus[]> {
		const body = (await this.request(
			'GET',
			`/v1/workloads/${encodeURIComponent(id)}/replication/status`,
			undefined,
			30_000,
		)) as { slots?: unknown };
		return databaseReplicationSlotStatusSchema.array().max(32).parse(body.slots ?? []);
	}

	async replicaPromote(
		replicaId: string,
		databaseId: string,
		options?: { inPlace?: boolean },
	): Promise<{ lsn: string | null; promoted: boolean; error?: string }> {
		// pg_ctl promote waits up to 60 s, then a checkpoint and (unless inPlace) a clean stop.
		const body = (await this.request(
			'POST',
			`/v1/workloads/${encodeURIComponent(replicaId)}/replica/promote`,
			{ databaseId, ...(options?.inPlace ? { inPlace: true } : {}) },
			240_000,
		)) as { lsn?: unknown; promoted?: unknown; error?: unknown };
		return {
			lsn: typeof body.lsn === 'string' ? body.lsn : null,
			promoted: body.promoted === true,
			...(typeof body.error === 'string' ? { error: body.error } : {}),
		};
	}

	async syncConfigure(id: string, members: string[]): Promise<void> {
		await this.request('POST', `/v1/workloads/${encodeURIComponent(id)}/sync/configure`, { members }, 30_000);
	}

	async syncBarrier(id: string): Promise<string> {
		const body = (await this.request('POST', `/v1/workloads/${encodeURIComponent(id)}/sync/barrier`, undefined, 30_000)) as {
			lsn?: unknown;
		};
		if (typeof body.lsn !== 'string') throw new Error('The barrier write did not report a WAL position.');
		return body.lsn;
	}

	async writesStop(id: string): Promise<void> {
		await this.request('POST', `/v1/workloads/${encodeURIComponent(id)}/writes/stop`, undefined, 30_000);
	}

	async writesResume(id: string): Promise<void> {
		await this.request('POST', `/v1/workloads/${encodeURIComponent(id)}/writes/resume`, undefined, 30_000);
	}

	async checkpoint(id: string): Promise<void> {
		await this.request('POST', `/v1/workloads/${encodeURIComponent(id)}/checkpoint`, undefined, 60_000);
	}

	async fenceWorkload(id: string, mode: 'stop' | 'readonly'): Promise<void> {
		await this.request('POST', `/v1/workloads/${encodeURIComponent(id)}/fence`, { mode }, 60_000);
	}

	async memberStatus(id: string): Promise<{ inRecovery: boolean; lsn: string | null; streaming: boolean; readOnly: boolean }> {
		const body = (await this.request('GET', `/v1/workloads/${encodeURIComponent(id)}/member`, undefined, 15_000)) as {
			inRecovery?: unknown;
			lsn?: unknown;
			streaming?: unknown;
			readOnly?: unknown;
		};
		return {
			inRecovery: body.inRecovery === true,
			lsn: typeof body.lsn === 'string' ? body.lsn : null,
			streaming: body.streaming === true,
			readOnly: body.readOnly === true,
		};
	}

	async rewindReplica(
		replicaId: string,
		input: { databaseId: string; walLogHints: boolean; user: string; password: string },
	): Promise<{ rewound: boolean; fallback: 'rebuild' | null; reason: string | null }> {
		// pg_rewind copies only the diverged blocks, but a large data dir can still take minutes.
		const body = (await this.request(
			'POST',
			`/v1/workloads/${encodeURIComponent(replicaId)}/replica/rewind`,
			input,
			600_000,
		)) as { rewound?: unknown; fallback?: unknown; reason?: unknown };
		return {
			rewound: body.rewound === true,
			fallback: body.fallback === 'rebuild' ? 'rebuild' : null,
			reason: typeof body.reason === 'string' ? body.reason : null,
		};
	}

	async studioStart(): Promise<void> {
		await this.request('POST', '/v1/studio/start', undefined, STUDIO_TIMEOUT_MS);
	}

	async studioStop(): Promise<void> {
		await this.request('POST', '/v1/studio/stop', undefined, STUDIO_TIMEOUT_MS);
	}

	/** `systemctl start yoal-mail.service` on the mail node (docs/EMAIL.md). */
	async mailStart(): Promise<void> {
		await this.request('POST', '/v1/mail/start', undefined, STUDIO_TIMEOUT_MS);
	}

	async mailStop(): Promise<void> {
		await this.request('POST', '/v1/mail/stop', undefined, STUDIO_TIMEOUT_MS);
	}

	/** Start the spam filter beside yoal-mail (docs/EMAIL.md §6.2). A helper without it answers 404. */
	async mailFilterStart(): Promise<void> {
		await this.request('POST', '/v1/mail/filter/start', undefined, STUDIO_TIMEOUT_MS);
	}

	async mailFilterStop(): Promise<void> {
		await this.request('POST', '/v1/mail/filter/stop', undefined, STUDIO_TIMEOUT_MS);
	}

	/** Copy the submission certificate out of Caddy's storage into yoal-mail's TLS dir. */
	async mailTls(host: string): Promise<{ found: boolean; changed: boolean }> {
		const result = (await this.request('POST', '/v1/mail/tls', { host }, STUDIO_TIMEOUT_MS)) as { found?: unknown; changed?: unknown };
		return { found: result.found === true, changed: result.changed === true };
	}

	/** `systemctl start yoal-identity.service` (and its Litestream unit) on the identity node. */
	/** Write and start `yoal-ai-gateway.service` on an ingress node (docs/AI.md §7.1). */
	async aiGatewayStart(): Promise<void> {
		await this.request('POST', '/v1/ai-gateway/start', undefined, STUDIO_TIMEOUT_MS);
	}

	async aiGatewayStop(): Promise<void> {
		await this.request('POST', '/v1/ai-gateway/stop', undefined, STUDIO_TIMEOUT_MS);
	}

	/** Write, enable and start `yoal-dataplane.service` (docs/HA-PLANES.md H30). */
	async dataplaneStart(): Promise<void> {
		await this.request('POST', '/v1/dataplane/start', undefined, STUDIO_TIMEOUT_MS);
	}

	async dataplaneStop(): Promise<void> {
		await this.request('POST', '/v1/dataplane/stop', undefined, STUDIO_TIMEOUT_MS);
	}

	async dataplaneRestart(): Promise<void> {
		await this.request('POST', '/v1/dataplane/restart', undefined, STUDIO_TIMEOUT_MS);
	}

	async identityStart(): Promise<void> {
		await this.request('POST', '/v1/identity/start', undefined, STUDIO_TIMEOUT_MS);
	}

	async identityStop(): Promise<void> {
		await this.request('POST', '/v1/identity/stop', undefined, STUDIO_TIMEOUT_MS);
	}

	/**
	 * Install a signed release's agent and helper (D99). Downloads and verifies on the node, so it
	 * may take minutes on a slow link. The helper restarts both services after it answers.
	 */
	async updateNode(input: { version: string; repo: string }, signal?: AbortSignal): Promise<{ version: string }> {
		const body = asRecord(await this.request('POST', '/v1/node/update', input, NODE_UPDATE_TIMEOUT_MS, signal));
		if (typeof body.version !== 'string') throw new HelperError('helper node update returned no version');
		return { version: body.version };
	}

	/**
	 * Start `yoal-update-self rollback` on this control-plane host (D450). The helper answers once the
	 * transient unit is started; the rollback itself restarts the control plane and this agent.
	 */
	async rollbackControlPlane(
		input: { toVersion: string; database: 'keep' | 'restore' },
		signal?: AbortSignal,
	): Promise<{ unit: string }> {
		const body = asRecord(await this.request('POST', '/v1/control/rollback', input, NODE_UPDATE_GUARD_TIMEOUT_MS, signal));
		if (typeof body.unit !== 'string') throw new HelperError('helper control rollback returned no unit');
		return { unit: body.unit };
	}

	/**
	 * Tell the helper this release runs and reached the control plane, disarming its rollback guard.
	 * A 404 (a helper process still on the old release) throws, so the caller retries.
	 */
	async confirmNodeUpdate(version: string, signal?: AbortSignal): Promise<{ confirmed: boolean }> {
		const body = asRecord(await this.request('POST', '/v1/node/update/confirm', { version }, NODE_UPDATE_GUARD_TIMEOUT_MS, signal));
		return { confirmed: body.confirmed === true };
	}

	/** The rollback the helper's guard last performed; null when none, or the helper predates the guard. */
	async nodeUpdateRollback(signal?: AbortSignal): Promise<HelperNodeUpdateRollback | null> {
		let body: Record<string, unknown>;
		try {
			body = asRecord(await this.request('GET', '/v1/node/update/guard', undefined, NODE_UPDATE_GUARD_TIMEOUT_MS, signal));
		} catch (error) {
			if (error instanceof HelperError && error.status === 404) return null;
			throw error;
		}
		const rollback = body.rollback;
		if (typeof rollback !== 'object' || rollback === null) return null;
		const record = rollback as Record<string, unknown>;
		if (typeof record.from !== 'string' || typeof record.to !== 'string') return null;
		return {
			from: record.from,
			to: record.to,
			afterSeconds: typeof record.afterSeconds === 'number' ? record.afterSeconds : 600,
			rolledBackAt: typeof record.rolledBackAt === 'string' ? record.rolledBackAt : '',
		};
	}

	/** Generate or read the node's WireGuard key pair; only the public key returns (C1). */
	async wireguardKeygen(): Promise<{ publicKey: string }> {
		const body = asRecord(await this.request('POST', '/v1/wireguard/keygen', undefined, WIREGUARD_TIMEOUT_MS));
		if (typeof body.publicKey !== 'string') throw new HelperError('helper keygen returned no public key');
		return { publicKey: body.publicKey };
	}

	/**
	 * Install the endpoint guard (HA-PLAN H24): an nftables table that drops new connections to the
	 * endpoint port ranges unless they arrive on loopback or on the interface that owns the
	 * destination address, so a gateway listener is reachable only from its own container bridge.
	 * Idempotent; takes no input.
	 */
	async endpointGuard(): Promise<void> {
		await this.request('POST', '/v1/endpoints/guard', undefined, WIREGUARD_TIMEOUT_MS);
	}

	/**
	 * The gateway address of each managed container network the endpoint forwarder may bind (D522).
	 * Networks that do not exist yet are created; one that cannot be served is left out. Null when the
	 * helper has no such verb (an older node).
	 */
	async endpointNetworks(networks: string[]): Promise<Array<{ name: string; gateway: string }> | null> {
		try {
			const body = asRecord(await this.request('POST', '/v1/endpoints/networks', { networks }, STUDIO_TIMEOUT_MS));
			return (Array.isArray(body.networks) ? body.networks : []).flatMap((item) => {
				const entry = asRecord(item);
				return typeof entry.name === 'string' && typeof entry.gateway === 'string' ? [{ name: entry.name, gateway: entry.gateway }] : [];
			});
		} catch (error) {
			if (error instanceof HelperError && (error.status === 404 || error.status === 501)) return null;
			throw error;
		}
	}

	/**
	 * Public database access (D241): replace the `inet yoal-public-db` table with these per-port
	 * allowlists (the rest of 24000–24999 is dropped). Null when the helper has no such verb (an
	 * older node), so the caller reports `helper-outdated` and binds nothing.
	 */
	async publicDbFirewall(ports: Array<{ port: number; allow: string[] }>): Promise<{ table: string; ports: number } | null> {
		try {
			const body = asRecord(await this.request('POST', '/v1/public-db/firewall', { ports }, WIREGUARD_TIMEOUT_MS));
			return { table: typeof body.table === 'string' ? body.table : '', ports: typeof body.ports === 'number' ? body.ports : 0 };
		} catch (error) {
			if (error instanceof HelperError && (error.status === 404 || error.status === 501)) return null;
			throw error;
		}
	}

	/**
	 * Copy `*.db.<domain>` / `<label>.db.<domain>` certificates out of Caddy's storage (D241). Null
	 * on an older helper. Each result names the files the agent may read when `found`.
	 */
	async publicDbTls(names: string[]): Promise<Array<{ name: string; found: boolean; changed: boolean; certPath: string | null; keyPath: string | null }> | null> {
		try {
			const body = asRecord(await this.request('POST', '/v1/public-db/tls', { names }, STUDIO_TIMEOUT_MS));
			const results = Array.isArray(body.results) ? body.results : [];
			return results.map((item) => {
				const entry = asRecord(item);
				return {
					name: typeof entry.name === 'string' ? entry.name : '',
					found: entry.found === true,
					changed: entry.changed === true,
					certPath: typeof entry.certPath === 'string' ? entry.certPath : null,
					keyPath: typeof entry.keyPath === 'string' ? entry.keyPath : null,
				};
			});
		} catch (error) {
			if (error instanceof HelperError && (error.status === 404 || error.status === 501)) return null;
			throw error;
		}
	}

	/** Apply the control plane's overlay state to the kernel interface (C1). */
	async wireguardApply(state: WireguardState): Promise<{ peers: number }> {
		const body = asRecord(
			await this.request('POST', '/v1/wireguard/apply', { state }, WIREGUARD_TIMEOUT_MS),
		);
		return { peers: typeof body.peers === 'number' ? body.peers : 0 };
	}

	/** Latest handshakes and counters, for the node's heartbeat and dashboard (C1). */
	async wireguardStatus(): Promise<WireguardStatus> {
		const body = await this.request('GET', '/v1/wireguard/status', undefined, WIREGUARD_TIMEOUT_MS);
		return wireguardStatusSchema.parse(body);
	}

	async ensureStudioPrincipal(id: string, user: string, password: string): Promise<void> {
		// Two podman execs (apply, then a login check), each bounded by the helper.
		await this.request('POST', `/v1/workloads/${encodeURIComponent(id)}/studio-principal`, { user, password }, 150_000);
	}

	async rotateDatabaseRole(id: string, role: 'owner' | 'monitor', password: string): Promise<void> {
		await this.request(
			'POST',
			`/v1/workloads/${encodeURIComponent(id)}/rotate`,
			{ role, password },
			60_000,
		);
	}

	async applyDatabaseCredential(
		id: string,
		action: 'grant' | 'revoke',
		role: 'owner' | 'app' | 'monitor' | 'readonly' | 'backup',
		username: string,
		password?: string,
	): Promise<void> {
		await this.request(
			'POST',
			`/v1/workloads/${encodeURIComponent(id)}/credential`,
			{ action, role, username, ...(password ? { password } : {}) },
			60_000,
		);
	}

	async restoreDatabase(id: string, body: ReadableStream<Uint8Array> | null): Promise<void> {
		const response = await fetch(`http://localhost/v1/workloads/${encodeURIComponent(id)}/restore`, {
			method: 'POST',
			unix: this.socketPath,
			signal: AbortSignal.timeout(30 * 60_000),
			headers: { 'content-type': 'application/octet-stream' },
			body: body as never,
			duplex: 'half',
		} as RequestInit & { duplex: 'half' });
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new HelperError(`helper restore ${id} -> ${response.status}${text ? `: ${text}` : ''}`);
		}
	}

	async pitrConfigure(id: string, repo: unknown, stanza: string): Promise<{ stanza: string; configPath: string }> {
		const body = await this.request(
			'POST',
			`/v1/workloads/${encodeURIComponent(id)}/pitr/configure`,
			{ repo, stanza },
			60_000,
		);
		const record = asRecord(body);
		return {
			stanza: String(record.stanza ?? ''),
			configPath: String(record.configPath ?? ''),
		};
	}

	async pitrBaseBackup(id: string, type: string, stanza: string): Promise<{ stanza: string; type: string }> {
		const body = await this.request(
			'POST',
			`/v1/workloads/${encodeURIComponent(id)}/pitr/basebackup`,
			{ type, stanza },
			60 * 60_000,
		);
		const record = asRecord(body);
		return { stanza: String(record.stanza ?? ''), type: String(record.type ?? '') };
	}

	async pitrRestore(
		id: string,
		input: { targetDatabaseId: string; targetTime: number },
	): Promise<{ targetDatabaseId: string; targetTime: number; verified: true }> {
		const body = await this.request(
			'POST',
			`/v1/workloads/${encodeURIComponent(id)}/pitr/restore`,
			input,
			2 * 60 * 60_000,
		);
		const record = asRecord(body);
		if (record.verified !== true) throw new HelperError('helper PITR restore did not verify');
		return {
			targetDatabaseId: String(record.targetDatabaseId ?? ''),
			targetTime: Number(record.targetTime),
			verified: true,
		};
	}

	async pitrStatus(id: string): Promise<HelperPitrStatus> {
		const body = await this.request(
			'GET',
			`/v1/workloads/${encodeURIComponent(id)}/pitr/status`,
			undefined,
			// `pgbackrest info` lists the repository over S3.
			120_000,
		);
		const record = asRecord(body);
		const repo = asRecord(record.repo);
		return {
			configured: record.configured === true,
			stanza: String(record.stanza ?? ''),
			repo: {
				bucket: typeof repo.bucket === 'string' ? repo.bucket : null,
				region: typeof repo.region === 'string' ? repo.region : null,
				endpoint: typeof repo.endpoint === 'string' ? repo.endpoint : null,
				path: typeof repo.path === 'string' ? repo.path : null,
			},
			archiveStatus:
				record.archiveStatus === 'ok' || record.archiveStatus === 'failing'
					? record.archiveStatus
					: 'unknown',
			recoverableFrom: epochOrNull(record.recoverableFrom),
			recoverableTo: epochOrNull(record.recoverableTo),
			backupCount: typeof record.backupCount === 'number' && record.backupCount >= 0 ? Math.floor(record.backupCount) : 0,
			newestBackupAt: epochOrNull(record.newestBackupAt),
			newestBackupType:
				record.newestBackupType === 'full' || record.newestBackupType === 'diff' || record.newestBackupType === 'incr'
					? record.newestBackupType
					: null,
			lastArchivedAt: epochOrNull(record.lastArchivedAt),
			repoMessage: typeof record.repoMessage === 'string' ? record.repoMessage.slice(0, 500) : null,
		};
	}

	/** Read-only mount/device inventory for the volume wizard (D72). */
	async volumes(signal?: AbortSignal): Promise<VolumeInventory> {
		const body = await this.request('GET', '/v1/volumes', undefined, VOLUME_TIMEOUT_MS, signal);
		return volumeInventorySchema.parse(asRecord(body).inventory);
	}

	/** Which shares are mounted at `/mnt/yoal-shares/<id>` (docs/STORAGE.md §3). No credentials. */
	async shareStatus(ids: string[], signal?: AbortSignal): Promise<Array<{ id: string; mounted: boolean }>> {
		const body = asRecord(await this.request('POST', '/v1/shares/status', { ids }, VOLUME_TIMEOUT_MS, signal));
		const shares = Array.isArray(body.shares) ? body.shares : [];
		return shares.map((item) => {
			const record = asRecord(item);
			return { id: String(record.id), mounted: record.mounted === true };
		});
	}

	/** Mount one share. SMB credentials pass through to the helper for this call only. */
	async mountShare(
		share: Parameters<HelperShareApi['mountShare']>[0],
		signal?: AbortSignal,
	): Promise<{ id: string; mounted: boolean; error: string | null; encrypted?: boolean }> {
		const body = asRecord(await this.request('POST', '/v1/shares/mount', { share }, SHARE_MOUNT_TIMEOUT_MS, signal));
		const record = asRecord(body.share);
		return {
			id: String(record.id),
			mounted: record.mounted === true,
			error: typeof record.error === 'string' ? record.error : null,
			// Absent from a helper before D291; the share runner treats that as "not encrypted".
			...(typeof record.encrypted === 'boolean' ? { encrypted: record.encrypted } : {}),
		};
	}

	/** Unmount one share; a busy mount is reported as still mounted, never forced. */
	async unmountShare(id: string, signal?: AbortSignal): Promise<{ id: string; mounted: boolean; error: string | null }> {
		const body = asRecord(await this.request('POST', '/v1/shares/unmount', { id }, SHARE_MOUNT_TIMEOUT_MS, signal));
		return {
			id: String(body.id ?? id),
			mounted: body.mounted === true,
			error: typeof body.error === 'string' ? body.error : null,
		};
	}

	/** Which of the disks Yoal mounts are up at `/mnt/yoal-disks/<id>` (docs/STORAGE.md §3.1). */
	async diskStatus(ids: string[], signal?: AbortSignal): Promise<Array<{ id: string; mounted: boolean }>> {
		const body = asRecord(await this.request('POST', '/v1/disks/status', { ids }, VOLUME_TIMEOUT_MS, signal));
		const disks = Array.isArray(body.disks) ? body.disks : [];
		return disks.map((item) => {
			const record = asRecord(item);
			return { id: String(record.id), mounted: record.mounted === true };
		});
	}

	/** Mount one partition by filesystem UUID; the helper re-checks it is free first. */
	async mountDisk(
		disk: Parameters<HelperDiskApi['mountDisk']>[0],
		signal?: AbortSignal,
	): Promise<{ id: string; mounted: boolean; error: string | null }> {
		const body = asRecord(await this.request('POST', '/v1/disks/mount', { disk }, SHARE_MOUNT_TIMEOUT_MS, signal));
		const record = asRecord(body.disk);
		return {
			id: String(record.id),
			mounted: record.mounted === true,
			error: typeof record.error === 'string' ? record.error : null,
		};
	}

	/** Unmount one partition; a busy mount is reported as still mounted, never forced. */
	async unmountDisk(id: string, signal?: AbortSignal): Promise<{ id: string; mounted: boolean; error: string | null }> {
		const body = asRecord(await this.request('POST', '/v1/disks/unmount', { id }, SHARE_MOUNT_TIMEOUT_MS, signal));
		return {
			id: String(body.id ?? id),
			mounted: body.mounted === true,
			error: typeof body.error === 'string' ? body.error : null,
		};
	}

	/** Benchmark one disk (docs/STORAGE.md §5.1); the helper resolves the path. */
	async profileVolume(
		input: { volumeId: string; sizeMb: number; runtimeSeconds: number },
		signal?: AbortSignal,
	): Promise<Awaited<ReturnType<HelperVolumeProfileApi['profileVolume']>>> {
		// Five fio jobs of `runtimeSeconds` each, plus laying out the scratch file.
		const timeoutMs = Math.min(15 * 60_000, (input.runtimeSeconds + 2) * 5 * 1000 + 5 * 60_000);
		const body = asRecord(await this.request('POST', '/v1/volumes/profile', input, timeoutMs, signal));
		if (body.ok !== true) throw new Error(typeof body.error === 'string' ? body.error : 'volume profile failed');
		const profile = asRecord(body.profile);
		const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
		return {
			method: profile.method === 'fio' || profile.method === 'dd' ? profile.method : null,
			seqReadMBps: num(profile.seqReadMBps),
			seqWriteMBps: num(profile.seqWriteMBps),
			randReadIops: num(profile.randReadIops),
			randWriteIops: num(profile.randWriteIops),
			syncWriteIops: num(profile.syncWriteIops),
			syncWriteLatencyUs: num(profile.syncWriteLatencyUs),
			direct: typeof profile.direct === 'boolean' ? profile.direct : null,
			notes: Array.isArray(profile.notes) ? profile.notes.filter((note): note is string => typeof note === 'string').map((note) => note.slice(0, 300)).slice(0, 10) : [],
		};
	}

	/**
	 * Converge this node's disk pools (docs/POOLFS.md §7). The first apply of a new release
	 * downloads and verifies `yoal-pool`, and a restart waits for the daemon to unmount.
	 */
	async applyPools(
		input: Parameters<HelperPoolApi['applyPools']>[0],
		signal?: AbortSignal,
	): Promise<Awaited<ReturnType<HelperPoolApi['applyPools']>>> {
		const body = asRecord(await this.request('POST', '/v1/pool/apply', input, 10 * 60_000, signal));
		return poolStatusSchema.array().parse(body.pools ?? []);
	}

	/** The dashboard's agent.env settings; the helper restarts this agent after answering. */
	async applyAgentEnv(input: { digest: string; values: Record<string, string>; files: Record<string, string> }): Promise<NodeEnvResult> {
		const body = asRecord(await this.request('POST', '/v1/agent-env', input, 30_000));
		return nodeEnvResult(body.result);
	}

	async agentEnvStatus(): Promise<NodeEnvResult | null> {
		const body = asRecord(await this.request('GET', '/v1/agent-env/status', undefined, 10_000));
		return body.result ? nodeEnvResult(body.result) : null;
	}

	async poolStatus(ids: string[], signal?: AbortSignal): Promise<Awaited<ReturnType<HelperPoolApi['poolStatus']>>> {
		const body = asRecord(await this.request('POST', '/v1/pool/status', { ids }, 60_000, signal));
		return poolStatusSchema.array().parse(body.pools ?? []);
	}

	/** One pool speed test (D264); a network listener runs for its whole window. */
	async poolBench(
		task: Parameters<HelperPoolApi['poolBench']>[0],
		token: string | null,
		signal?: AbortSignal,
	): Promise<Awaited<ReturnType<HelperPoolApi['poolBench']>>> {
		const seconds = task.seconds;
		const timeoutMs = (task.kind === 'disk' ? seconds * 6 + 180 : seconds * 3 + 60) * 1000;
		const body = asRecord(
			await this.request('POST', '/v1/pool/bench', token ? { task, token } : { task }, timeoutMs, signal),
		);
		if (body.ok !== true) throw new Error(typeof body.error === 'string' ? body.error : 'pool speed test failed');
		const parsed = poolBenchResultSchema.parse({ ...asRecord(body.result), taskId: task.id, status: 'succeeded' });
		const { taskId: _taskId, status: _status, ...result } = parsed;
		return result;
	}

	/** Replace the helper's disk registry (`volumes`) from desired state (D76). */
	async syncVolumes(volumes: NodeVolumeDesired[], signal?: AbortSignal): Promise<void> {
		await this.request('POST', '/v1/volumes/registry', { volumes }, VOLUME_TIMEOUT_MS, signal);
	}

	/** Prove a registered volume is mounted before a workload references it (D76). */
	async verifyVolume(
		mountPath: string,
		sourceKey: string,
		signal?: AbortSignal,
	): Promise<{ ok: boolean; message: string | null }> {
		const body = await this.request(
			'POST',
			'/v1/volumes/verify',
			{ mountPath, sourceKey },
			VOLUME_TIMEOUT_MS,
			signal,
		);
		const record = asRecord(body);
		return {
			ok: record.ok === true,
			message: typeof record.message === 'string' ? record.message : null,
		};
	}

	async appVolumeUsage(
		volumes: AppVolumeNodeRef[],
		signal?: AbortSignal,
	): Promise<Array<{ id: string; usedBytes: number | null; error?: string }>> {
		const body = await this.request('POST', '/v1/app-volumes/usage', { volumes }, APP_VOLUME_USAGE_TIMEOUT_MS, signal);
		const usage = asRecord(body).usage;
		if (!Array.isArray(usage)) throw new HelperError('helper app-volume usage is not a list');
		return usage.map((item) => {
			const record = asRecord(item);
			if (typeof record.id !== 'string') throw new HelperError('helper app-volume usage entry has no id');
			const used = record.usedBytes;
			return {
				id: record.id,
				usedBytes: typeof used === 'number' && Number.isSafeInteger(used) && used >= 0 ? used : null,
				...(typeof record.error === 'string' ? { error: record.error } : {}),
			};
		});
	}

	async purgeAppVolume(volume: AppVolumeNodeRef, signal?: AbortSignal): Promise<void> {
		await this.request('POST', '/v1/app-volumes/purge', { volume }, APP_VOLUME_PURGE_TIMEOUT_MS, signal);
	}

	async snapshotAppVolume(
		input: { volume: AppVolumeNodeRef; snapshotId: string; quiesce: boolean; writers: string[] },
		signal?: AbortSignal,
	): Promise<{ method: AppVolumeSnapshotMethod; body: ReadableStream<Uint8Array> }> {
		const timeout = AbortSignal.timeout(APP_VOLUME_STREAM_TIMEOUT_MS);
		const response = await fetch('http://localhost/v1/app-volumes/snapshot', {
			method: 'POST',
			unix: this.socketPath,
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(input),
		});
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new HelperError(`helper snapshot ${input.volume.id} -> ${response.status}${text ? `: ${text.slice(0, 500)}` : ''}`);
		}
		if (!response.body) throw new HelperError(`helper snapshot ${input.volume.id} returned no body`);
		const method = response.headers.get('x-yoal-snapshot-method');
		if (!method || !(appVolumeSnapshotMethods as readonly string[]).includes(method)) {
			await response.body.cancel().catch(() => undefined);
			throw new HelperError(`helper snapshot ${input.volume.id} did not say how it copied (${method ?? 'no header'})`);
		}
		return { method: method as AppVolumeSnapshotMethod, body: response.body };
	}

	async restoreAppVolume(volume: AppVolumeNodeRef, body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<void> {
		const query = new URLSearchParams({ id: volume.id, projectId: volume.projectId, backing: volume.backing });
		if (volume.nodeVolumeId) query.set('nodeVolumeId', volume.nodeVolumeId);
		const timeout = AbortSignal.timeout(APP_VOLUME_STREAM_TIMEOUT_MS);
		const response = await fetch(`http://localhost/v1/app-volumes/restore?${query}`, {
			method: 'POST',
			unix: this.socketPath,
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			headers: { 'content-type': 'application/gzip' },
			body: body as never,
			duplex: 'half',
		} as RequestInit & { duplex: 'half' });
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new HelperError(`helper restore ${volume.id} -> ${response.status}${text ? `: ${text.slice(0, 500)}` : ''}`);
		}
	}

	/** Point Podman's mirrors at the platform registry, or remove them with no upstreams (G4). */
	async applyRegistryMirror(request: { host: string; upstreams: string[]; username: string; password: string }): Promise<void> {
		await this.request('POST', '/v1/registry/mirror', request, SLICE_TIMEOUT_MS);
	}

	/** Remove images no unit or container needs (docs/REGISTRY.md R3). Local images are kept. */
	async pruneImages(keep: readonly string[] = []): Promise<{ removed: number; kept: number; reclaimedBytes: number; failed: number }> {
		const body = asRecord(await this.request('POST', '/v1/images/prune', keep.length > 0 ? { keep } : {}, IMAGE_PRUNE_TIMEOUT_MS));
		const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);
		const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
		return {
			removed: count(body.removed),
			kept: number(body.kept),
			reclaimedBytes: number(body.reclaimedBytes),
			failed: count(body.failed),
		};
	}

	async status(id: string): Promise<HelperWorkloadStatus> {
		const body = await this.request(
			'GET',
			`/v1/workloads/${encodeURIComponent(id)}`,
			undefined,
			STATUS_TIMEOUT_MS,
		);
		return parseStatus(asRecord(body).workload);
	}

	/**
	 * Query many workloads in a single helper request (one `systemctl show` spawn). Falls back to
	 * per-id `status` if talking to an older helper that answers 404.
	 */
	async statusBatch(ids: string[]): Promise<HelperWorkloadStatus[]> {
		if (ids.length === 0) return [];
		try {
			const body = asRecord(await this.request('POST', '/v1/workloads/status', { ids }, STATUS_TIMEOUT_MS));
			const items = Array.isArray(body.workloads) ? body.workloads : [];
			return items.map((item) => parseStatus(item));
		} catch (error) {
			if (error instanceof HelperError && error.status === 404) {
				return Promise.all(ids.map((id) => this.status(id)));
			}
			throw error;
		}
	}

	async logs(id: string, options: LogReadOptions = {}): Promise<HelperLogResult> {
		const params = new URLSearchParams({ lines: String(options.lines ?? 200) });
		if (options.cursor) params.set('cursor', options.cursor);
		const body = await this.request(
			'GET',
			`/v1/workloads/${encodeURIComponent(id)}/logs?${params.toString()}`,
			undefined,
			LOG_TIMEOUT_MS,
		);
		const record = asRecord(body);
		const entries = Array.isArray(record.entries) ? record.entries : [];
		return {
			entries: entries.map((value) => parseLogEntry(value)),
			nextCursor: typeof record.nextCursor === 'string' ? record.nextCursor : null,
		};
	}

	/**
	 * Journald for one of Yoal's own units, by allow-list key (docs/LOGS.md §5, LP5). The helper
	 * maps the key to fixed unit matches; an older helper answers 404.
	 */
	async platformLogs(unit: PlatformLogUnit, options: LogReadOptions = {}): Promise<HelperLogResult> {
		const params = new URLSearchParams({ lines: String(options.lines ?? 200) });
		if (options.cursor) params.set('cursor', options.cursor);
		const body = await this.request(
			'GET',
			`/v1/platform-logs/${encodeURIComponent(unit)}?${params.toString()}`,
			undefined,
			LOG_TIMEOUT_MS,
		);
		const record = asRecord(body);
		const entries = Array.isArray(record.entries) ? record.entries : [];
		return {
			entries: entries.map((value) => parseLogEntry(value)),
			nextCursor: typeof record.nextCursor === 'string' ? record.nextCursor : null,
		};
	}

	/** Batched workload log read in a single IPC call (docs/IDLE-COST.md H6). */
	async logsBatch(
		cursors: Record<string, string | null>,
		lines = 200,
	): Promise<{ results: Record<string, HelperLogResult>; errors: Record<string, string> }> {
		const body = asRecord(await this.request('POST', '/v1/workloads/logs/batch', { cursors, lines }, LOG_TIMEOUT_MS));
		const rawResults = asRecord(body.results ?? {});
		const rawErrors = asRecord(body.errors ?? {});
		const results: Record<string, HelperLogResult> = {};
		for (const [id, value] of Object.entries(rawResults)) {
			const record = asRecord(value);
			const entries = Array.isArray(record.entries) ? record.entries : [];
			results[id] = {
				entries: entries.map((item) => parseLogEntry(item)),
				nextCursor: typeof record.nextCursor === 'string' ? record.nextCursor : null,
			};
		}
		const errors: Record<string, string> = {};
		for (const [id, value] of Object.entries(rawErrors)) {
			if (typeof value === 'string') errors[id] = value;
		}
		return { results, errors };
	}

	/** Batched platform log read in a single IPC call (docs/IDLE-COST.md H6). */
	async platformLogsBatch(
		cursors: Record<string, string | null>,
		lines = 200,
	): Promise<Record<string, HelperLogResult>> {
		const body = asRecord(await this.request('POST', '/v1/platform-logs/batch', { cursors, lines }, LOG_TIMEOUT_MS));
		const rawResults = asRecord(body.results ?? {});
		const results: Record<string, HelperLogResult> = {};
		for (const [unit, value] of Object.entries(rawResults)) {
			const record = asRecord(value);
			const entries = Array.isArray(record.entries) ? record.entries : [];
			results[unit] = {
				entries: entries.map((item) => parseLogEntry(item)),
				nextCursor: typeof record.nextCursor === 'string' ? record.nextCursor : null,
			};
		}
		return results;
	}

	/**
	 * Stop a workload's service. Its socket unit keeps listening, so the next connection starts the
	 * host again through socket activation (FN4 scale to zero). Idempotent on the helper side.
	 */
	async stop(id: string): Promise<void> {
		await this.request(
			'POST',
			`/v1/workloads/${encodeURIComponent(id)}/stop`,
			undefined,
			LIFECYCLE_TIMEOUT_MS,
		);
	}

	/** Restart the service and then its socket, used by the runaway watchdog (FN5). */
	async restart(id: string): Promise<void> {
		await this.request(
			'POST',
			`/v1/workloads/${encodeURIComponent(id)}/restart`,
			undefined,
			LIFECYCLE_TIMEOUT_MS,
		);
	}

	async setIdentity(id: string, token: string): Promise<void> {
		await this.request(
			'POST',
			`/v1/workloads/${encodeURIComponent(id)}/identity`,
			{ token },
			LIFECYCLE_TIMEOUT_MS,
		);
	}

	// --- job runs (plan 09): one transient unit per run --------------------------------------

	async startJob(input: Parameters<HelperJobApi['startJob']>[0]): Promise<HelperJobStatus> {
		const body = await this.request('POST', '/v1/jobs', input, this.timeouts.apply ?? APPLY_TIMEOUT_MS);
		return parseJobStatus(asRecord(body).job);
	}

	async jobStatus(runId: string, timeoutSeconds?: number): Promise<HelperJobStatus> {
		const query = timeoutSeconds === undefined ? '' : `?timeout=${timeoutSeconds}`;
		const body = await this.request('GET', `/v1/jobs/${encodeURIComponent(runId)}${query}`, undefined, LOG_TIMEOUT_MS);
		return parseJobStatus(asRecord(body).job);
	}

	async jobLogs(runId: string, options: LogReadOptions = {}): Promise<HelperLogResult> {
		const params = new URLSearchParams({ lines: String(options.lines ?? 200) });
		if (options.cursor) params.set('cursor', options.cursor);
		const body = await this.request('GET', `/v1/jobs/${encodeURIComponent(runId)}/logs?${params.toString()}`, undefined, LOG_TIMEOUT_MS);
		const record = asRecord(body);
		const entries = Array.isArray(record.entries) ? record.entries : [];
		return {
			entries: entries.map((value) => parseLogEntry(value)),
			nextCursor: typeof record.nextCursor === 'string' ? record.nextCursor : null,
		};
	}

	async stopJob(runId: string, force = false): Promise<void> {
		await this.request('POST', `/v1/jobs/${encodeURIComponent(runId)}/stop`, force ? { force: true } : undefined, LIFECYCLE_TIMEOUT_MS);
	}

	async removeJob(runId: string): Promise<void> {
		await this.request('DELETE', `/v1/jobs/${encodeURIComponent(runId)}`, undefined, LIFECYCLE_TIMEOUT_MS);
	}

	/**
	 * One container-console call (D127), passed through untouched so streams (shell output, file
	 * downloads) are never buffered here. Only `/v1/containers/…` paths; the caller sets timeouts.
	 */
	async containerConsole(
		path: string,
		init: { method?: string; body?: string | Uint8Array | ReadableStream<Uint8Array> | null; contentType?: string; lastEventId?: string; signal?: AbortSignal } = {},
	): Promise<Response> {
		if (!path.startsWith('/v1/containers/')) throw new HelperError('not a container console path');
		try {
			return await fetch(`http://localhost${path}`, {
				method: init.method ?? 'GET',
				unix: this.socketPath,
				...(init.signal ? { signal: init.signal } : {}),
				headers: {
					...(init.contentType ? { 'content-type': init.contentType } : {}),
					...(init.lastEventId ? { 'last-event-id': init.lastEventId } : {}),
				},
				...(init.body === undefined ? {} : { body: init.body }),
			});
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new HelperError(`helper unavailable on ${this.socketPath}: ${detail}`);
		}
	}

	private async request(
		method: string,
		path: string,
		body: unknown,
		timeoutMs: number,
		outerSignal?: AbortSignal,
	): Promise<unknown> {
		const timeout = AbortSignal.timeout(timeoutMs);
		const signal = outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
		let response: Response;
		try {
			response = await fetch(`http://localhost${path}`, {
				method,
				unix: this.socketPath,
				signal,
				headers: body === undefined ? {} : { 'content-type': 'application/json' },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new HelperError(`helper unavailable on ${this.socketPath}: ${detail}`);
		}

		const text = await response.text().catch(() => '');
		let payload: unknown = null;
		if (text) {
			try {
				payload = JSON.parse(text) as unknown;
			} catch {
				payload = null;
			}
		}
		if (!response.ok) {
			const message =
				payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string'
					? String((payload as { error: string }).error)
					: text.slice(0, 500);
			throw new HelperError(`helper ${method} ${path} -> ${response.status}${message ? `: ${message}` : ''}`, response.status);
		}
		return payload;
	}
}

const JOB_OUTCOMES: readonly HelperJobStatus['outcome'][] = ['running', 'succeeded', 'failed', 'timeout', 'killed', 'not-found'];

function parseJobStatus(value: unknown): HelperJobStatus {
	const record = asRecord(value);
	if (typeof record.runId !== 'string') throw new HelperError('helper job status is missing runId');
	if (typeof record.outcome !== 'string' || !JOB_OUTCOMES.includes(record.outcome as HelperJobStatus['outcome']))
		throw new HelperError(`helper job status is invalid: ${String(record.outcome)}`);
	const int = (field: unknown) => (typeof field === 'number' && Number.isInteger(field) ? field : null);
	return {
		runId: record.runId,
		outcome: record.outcome as HelperJobStatus['outcome'],
		exitCode: int(record.exitCode),
		signal: int(record.signal),
		startedAt: int(record.startedAt),
		finishedAt: int(record.finishedAt),
	};
}

function asRecord(value: unknown): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		throw new HelperError('helper returned an invalid JSON body');
	return value as Record<string, unknown>;
}

function parseLogEntry(value: unknown): HelperLogEntry {
	const record = asRecord(value);
	if (typeof record.cursor !== 'string' || typeof record.message !== 'string')
		throw new HelperError('helper log entry is missing cursor or message');
	const ts = Number(record.ts);
	if (!Number.isFinite(ts) || ts < 0) throw new HelperError('helper log entry has an invalid timestamp');
	const priority = Number(record.priority ?? 6);
	return {
		cursor: record.cursor,
		ts: Math.floor(ts),
		priority: Number.isInteger(priority) ? Math.max(0, Math.min(priority, 7)) : 6,
		message: record.message.slice(0, 16_384),
	};
}

function parseStatus(value: unknown): HelperWorkloadStatus {
	const record = asRecord(value);
	if (typeof record.id !== 'string') throw new HelperError('helper status is missing id');
	if (typeof record.status !== 'string' || !STATUSES.includes(record.status as WorkloadStatus))
		throw new HelperError(`helper status is invalid: ${String(record.status)}`);
	if (typeof record.restarts !== 'number' || !Number.isInteger(record.restarts) || record.restarts < 0)
		throw new HelperError('helper status has invalid restarts');
	const status: HelperWorkloadStatus = {
		id: record.id,
		status: record.status as WorkloadStatus,
		restarts: record.restarts,
	};
	if (typeof record.memoryBytes === 'number' && Number.isFinite(record.memoryBytes) && record.memoryBytes >= 0)
		status.memoryBytes = record.memoryBytes;
	if (typeof record.cpuNanos === 'number' && Number.isFinite(record.cpuNanos) && record.cpuNanos >= 0)
		status.cpuNanos = record.cpuNanos;
	const tls = asOptionalRecord(record.tls);
	if (tls && typeof tls.enabled === 'boolean') {
		status.tls = {
			enabled: tls.enabled,
			caPem: typeof tls.caPem === 'string' ? tls.caPem : null,
			error: typeof tls.error === 'string' ? tls.error : null,
		};
	}
	return status;
}

function asOptionalRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** A positive integer epoch-ms value from the helper, or null. */
function epochOrNull(value: unknown): number | null {
	return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function nodeEnvResult(raw: unknown): NodeEnvResult {
	const record = asRecord(raw);
	const outcome = ['applied', 'reverted', 'rejected', 'unchanged', 'pending'].includes(String(record.outcome))
		? (record.outcome as NodeEnvResult['outcome'])
		: 'pending';
	return {
		digest: String(record.digest ?? ''),
		outcome,
		message: typeof record.message === 'string' ? record.message.slice(0, 500) : null,
		at: typeof record.at === 'string' ? record.at : new Date().toISOString(),
	};
}

