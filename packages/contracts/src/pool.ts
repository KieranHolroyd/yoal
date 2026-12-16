import * as z from 'zod';
import { storageTiers, type StorageTier } from './disk.ts';

/**
 * Disk pools (docs/POOLFS.md §7, D268), behind the opt-in `DISK_POOLS` flag.
 *
 * A **pool** joins disks into one `yoal-pool` FUSE filesystem mounted at
 * `/mnt/yoal-pools/<name>`. Every file is stored whole, as a plain file, on one of its disks
 * (`<disk>/yoal/pool/<poolId>/…`), and hot files move to `fast` disks. A pool has one **primary**
 * node (the one that writes) and may have **replicas** on other nodes, each with its own disks,
 * fed synchronously or asynchronously, plus an optional data-less **witness** node that breaks
 * ties for the lease (D263, D266).
 *
 * The wire never carries a path or a secret: disks are named by id and the helper resolves and
 * verifies them against its own registry (D76); the cluster token comes from
 * `/api/agent/pool-state` like mail's keys do.
 */

/** Agent capability: applies `pools`, runs `poolBenchTasks` and reports `poolStatus`. */
export const POOL_CAPABILITY = 'disk-pools';

/** Ids are `dpl_<24 hex>`. */
export const POOL_ID_PREFIX = 'dpl_';
export const poolIdSchema = z.string().regex(/^dpl_[a-f0-9]{24}$/);

/**
 * A witness that is not a Yoal node (a Raspberry Pi, a small VPS): only its IP address is known.
 * It runs `yoal-pool witness` by hand and listens on the pool's port (D263, POOLFS §5).
 */
export const poolExternalWitnessSchema = z.object({
	name: z
		.string()
		.trim()
		.regex(/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/, 'Use 2–32 lowercase letters, digits and dashes, starting with a letter.'),
	/** An IPv4 or IPv6 address every storage member can reach (no hostname: peers dial IP literals). */
	host: z
		.string()
		.trim()
		.refine((value) => isIpLiteral(value), 'Use the IP address the pool members reach it on.'),
});
export type PoolExternalWitness = z.infer<typeof poolExternalWitnessSchema>;

/** The lease-protocol name of an external witness (its peer id). */
export function externalWitnessPeerId(name: string): string {
	return `witness-${name}`;
}

function isIpLiteral(value: string): boolean {
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return value.split('.').every((octet) => Number(octet) <= 255);
	return value.includes(':') && /^[0-9A-Fa-f:.]+$/.test(value) && value.split('::').length <= 2;
}

/** The mount directory name: `/mnt/yoal-pools/<name>`. */
export const poolNameSchema = z
	.string()
	.trim()
	.regex(/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/, 'Use 3–32 lowercase letters, digits and dashes, starting with a letter.')
	.refine((name) => !name.includes('--'), 'No double dashes.');

export const POOL_MOUNT_ROOT = '/mnt/yoal-pools';
/** The FUSE source the daemon mounts with, so the volume inventory can name the pool (`pool:<id>`). */
export function poolFsName(poolId: string): string {
	return `yoal-pool:${poolId}`;
}
/** The disk `sourceKey` a mounted pool is registered under. */
export function poolSourceKey(poolId: string): string {
	return `pool:${poolId}`;
}
/** What `findmnt` shows for a mounted pool (the kernel drops the `yoal-pool` subtype). */
export const POOL_FS_TYPE = 'fuse';

/** Port range the pool replication and witness listeners use on the cluster address. */
export const POOL_PORT_MIN = 19940;
export const POOL_PORT_MAX = 19999;
/** Ports the network speed test listens on, one test at a time per node. */
export const POOL_BENCH_PORT = 19939;

export const poolMemberRoles = ['primary', 'replica', 'witness'] as const;
export type PoolMemberRole = (typeof poolMemberRoles)[number];

export const poolReplicationModes = ['sync', 'async'] as const;
export type PoolReplicationMode = (typeof poolReplicationModes)[number];

/**
 * Which address peers use (the "private networking" choice, D215):
 * - `overlay`: the node's WireGuard overlay address. Encrypted; rides the private underlay when
 *   both nodes name the same private network.
 * - `private`: the node's LAN endpoint on a private network both nodes share. Not encrypted by
 *   Yoal (the pool token still authenticates), faster on a trusted LAN.
 */
export const poolNetworks = ['overlay', 'private'] as const;
export type PoolNetwork = (typeof poolNetworks)[number];

export const poolTieringSchema = z.object({
	enabled: z.boolean().default(true),
	/** Demote from fast disks above this fill (0.5–0.98)… */
	fastHighWatermark: z.number().min(0.5).max(0.98).default(0.85),
	/** …down to this fill (0.3–0.95, below the high mark). */
	fastLowWatermark: z.number().min(0.3).max(0.95).default(0.7),
	/** Opens within an hour that make a file hot. */
	promoteAfterHits: z.number().int().min(1).max(100).default(2),
	/** A file stays put at least this long after a move. */
	minResidencySeconds: z.number().int().min(0).max(86_400).default(600),
	/** Mover bandwidth cap. */
	moverRateMBps: z.number().int().min(1).max(10_000).default(200),
});
export type PoolTiering = z.infer<typeof poolTieringSchema>;

export const DEFAULT_POOL_TIERING: PoolTiering = poolTieringSchema.parse({});

// ------------------------------------------------------------------ desired state (node)

/** The binary a pool runs: a signed release's `yoal-pool` artifact (D268). */
export const poolReleaseSchema = z.object({
	version: z.string().regex(/^\d+\.\d+\.\d+$/),
	repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).max(140),
});
export type PoolRelease = z.infer<typeof poolReleaseSchema>;

export const poolBranchDesiredSchema = z.object({
	/** A registered disk on this node (`volumes`); never a path. */
	diskId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
	tier: z.enum(storageTiers),
	/**
	 * Leaving the pool: the daemon places nothing new on it and moves every file onto the other
	 * disks; the control plane drops it once the daemon reports it empty (POOLFS §3.4.1). Absent
	 * when false, so payloads without a draining disk stay as they were.
	 */
	drain: z.literal(true).optional(),
});

export const poolPeerDesiredSchema = z.object({
	/** The peer's node id (also its name in the pool's lease protocol). */
	nodeId: z.string().min(1).max(100),
	/** `host:port`, an IPv4 or bracketed IPv6 address. */
	address: z.string().min(3).max(64),
	role: z.enum(['storage', 'witness']),
	mode: z.enum(poolReplicationModes),
});

export const poolDesiredSchema = z.object({
	id: poolIdSchema,
	name: poolNameSchema,
	/** This node's part. A witness has no branches and mounts nothing. */
	role: z.enum(poolMemberRoles),
	/** Bumped by the control plane whenever a change needs the daemon restarted. */
	generation: z.number().int().nonnegative(),
	release: poolReleaseSchema,
	branches: z.array(poolBranchDesiredSchema).max(32),
	tiering: poolTieringSchema,
	/** Keep this much free on each disk when placing a new file (GiB). */
	minFreeGb: z.number().int().min(0).max(10_000),
	/** Null for a single-node pool. */
	cluster: z
		.object({
			/** `host:port` this node listens on. */
			listen: z.string().min(3).max(64),
			leaseSeconds: z.number().int().min(2).max(120),
			syncTimeoutSeconds: z.number().int().min(1).max(120),
			peers: z.array(poolPeerDesiredSchema).max(8),
		})
		.nullable(),
});
export type PoolDesired = z.infer<typeof poolDesiredSchema>;

/** A speed test this node runs for a pool (D264). */
export const poolBenchTaskSchema = z.discriminatedUnion('kind', [
	/** Sequential, random-read and flush tests through the pool's own mount (primary only). */
	z.object({
		kind: z.literal('disk'),
		id: z.string().min(1).max(100),
		poolId: poolIdSchema,
		sizeMb: z.number().int().min(64).max(4096),
		seconds: z.number().int().min(1).max(30),
	}),
	/** Listen for one network test on the pool's cluster address. */
	z.object({
		kind: z.literal('net-serve'),
		id: z.string().min(1).max(100),
		poolId: poolIdSchema,
		/** `host:port` to listen on. */
		listen: z.string().min(3).max(64),
		/** Stop listening after this long. */
		seconds: z.number().int().min(5).max(120),
	}),
	/** Measure round trips and throughput against a peer's `net-serve`. */
	z.object({
		kind: z.literal('net-run'),
		id: z.string().min(1).max(100),
		poolId: poolIdSchema,
		/** `host:port` of the listener. */
		target: z.string().min(3).max(64),
		streams: z.number().int().min(1).max(16),
		seconds: z.number().int().min(1).max(30),
	}),
]);
export type PoolBenchTask = z.infer<typeof poolBenchTaskSchema>;

// ------------------------------------------------------------------ heartbeat (node → control)

const count = z.number().int().nonnegative();
const metric = z.number().nonnegative().nullable().default(null);

export const poolDrainSchema = z.object({
	/** Files, links and special files still on the disk. */
	remainingEntries: count,
	remainingBytes: count,
	/** Nothing left: the disk can leave the pool. */
	done: z.boolean(),
	/** Why some entries could not move yet (open files are retried on their own). */
	blocked: z.array(z.string().max(300)).max(20).default([]),
});
export type PoolDrain = z.infer<typeof poolDrainSchema>;

export const poolDaemonRoles = ['single', 'primary', 'replica', 'fenced', 'witness'] as const;
export type PoolDaemonRole = (typeof poolDaemonRoles)[number];

export const poolStatusSchema = z.object({
	poolId: poolIdSchema,
	/** The generation the daemon runs, so the control plane knows a restart happened. */
	generation: count,
	state: z.enum(['starting', 'running', 'stopped', 'failed']),
	error: z.string().max(2_000).nullable().default(null),
	/** The installed `yoal-pool` version. */
	version: z.string().max(40).nullable().default(null),
	mounted: z.boolean(),
	role: z.enum(poolDaemonRoles).nullable().default(null),
	epoch: count.nullable().default(null),
	passthrough: z.boolean().nullable().default(null),
	openFiles: count.nullable().default(null),
	trackedFiles: count.nullable().default(null),
	branches: z
		.array(
			z.object({
				diskId: z.string().max(100),
				tier: z.enum(storageTiers),
				totalBytes: count,
				freeBytes: count,
				/** A disk leaving the pool, and how far it is from empty (POOLFS §3.4.1). */
				draining: z.boolean().default(false),
				drain: poolDrainSchema.nullable().default(null),
			}),
		)
		.max(32)
		.default([]),
	mover: z
		.object({
			promoted: count,
			demoted: count,
			aborted: count,
			failed: count,
			bytes: count,
			lastRunAt: z.string().max(40).nullable(),
			lastError: z.string().max(500).nullable(),
		})
		.nullable()
		.default(null),
	/** On a primary: each replica's acknowledged position. */
	replicas: z
		.array(
			z.object({
				nodeId: z.string().max(100),
				ackedOps: count,
				behindOps: count,
				/** The position the replica has flushed to disk (a restart resumes from here). */
				durableOps: count.nullable().default(null),
			}),
		)
		.max(8)
		.default([]),
	/** On a primary: the lease voters it polls (members, the witness) and when each last answered. */
	voters: z
		.array(
			z.object({
				nodeId: z.string().max(100),
				lastOkAt: z.string().max(40).nullable(),
				error: z.string().max(300).nullable(),
			}),
		)
		.max(9)
		.default([]),
	/** On a primary: sync replicas demoted to async because they fell behind. */
	degraded: z.array(z.string().max(100)).max(8).default([]),
	/** On a replica: the primary it follows, how far behind it is and when it last heard from it. */
	following: z.string().max(100).nullable().default(null),
	behindOps: count.nullable().default(null),
	lastHeardAt: z.string().max(40).nullable().default(null),
	/**
	 * On a replica: a full resync from the primary under way ("Rebuilding from primary", D477).
	 * Remaining counts are null when the primary is too old to send its totals.
	 */
	resync: z
		.object({
			entriesDone: count,
			bytesDone: count,
			entriesRemaining: count.nullable(),
			bytesRemaining: count.nullable(),
		})
		.nullable()
		.default(null),
});
export type PoolStatus = z.infer<typeof poolStatusSchema>;

export const poolBenchResultSchema = z.object({
	taskId: z.string().min(1).max(100),
	status: z.enum(['running', 'succeeded', 'failed']),
	// disk
	direct: z.boolean().nullable().default(null),
	seqWriteMBps: metric,
	seqReadMBps: metric,
	randReadIops: metric,
	flushP50Ms: metric,
	flushP99Ms: metric,
	// net
	rttP50Ms: metric,
	rttP99Ms: metric,
	uploadGbps: metric,
	downloadGbps: metric,
	error: z.string().max(2_000).nullable().default(null),
});
export type PoolBenchResult = z.infer<typeof poolBenchResultSchema>;

/** What `/api/agent/pool-state` returns: the cluster token per pool this node is in. */
export const poolAgentStateSchema = z.object({
	tokens: z.record(poolIdSchema, z.string().regex(/^[A-Za-z0-9_-]{32,128}$/)),
});
export type PoolAgentState = z.infer<typeof poolAgentStateSchema>;

// ------------------------------------------------------------------ dashboard API

export const poolMemberInputSchema = z.object({
	nodeId: z.string().min(1).max(100),
	role: z.enum(poolMemberRoles),
	/** Replicas only. */
	mode: z.enum(poolReplicationModes).default('async'),
	network: z.enum(poolNetworks).default('overlay'),
	/** Disks on that node (none for a witness). */
	diskIds: z.array(z.string().min(1).max(100)).max(32).default([]),
});
export type PoolMemberInput = z.infer<typeof poolMemberInputSchema>;

export const poolCreateSchema = z.object({
	name: poolNameSchema,
	/** The tier the pool counts as when it is a storage target. */
	tier: z.enum(storageTiers).default('fast'),
	tiering: poolTieringSchema.default(DEFAULT_POOL_TIERING),
	minFreeGb: z.number().int().min(0).max(10_000).default(10),
	members: z.array(poolMemberInputSchema).min(1).max(9),
	/** A witness outside Yoal, instead of a witness member. */
	externalWitness: poolExternalWitnessSchema.nullable().default(null),
});
export type PoolCreateInput = z.infer<typeof poolCreateSchema>;

export const poolUpdateSchema = z.object({
	tier: z.enum(storageTiers).optional(),
	tiering: poolTieringSchema.optional(),
	minFreeGb: z.number().int().min(0).max(10_000).optional(),
	/**
	 * The whole membership. A disk left out of a member that stays is **drained** first (its files
	 * move to that member's other disks) and leaves once empty; a member left out leaves at once.
	 */
	members: z.array(poolMemberInputSchema).min(1).max(9).optional(),
	/** Set, replace or (null) remove the external witness. */
	externalWitness: poolExternalWitnessSchema.nullable().optional(),
	/** Move the pool to this release's `yoal-pool` (restarts each daemon). */
	upgrade: z.boolean().optional(),
});
export type PoolUpdateInput = z.infer<typeof poolUpdateSchema>;

/** `POST /platform/storage/pools/:id/bench`. */
export const poolBenchRequestSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('disk') }),
	z.object({ kind: z.literal('net'), fromNodeId: z.string().min(1).max(100), toNodeId: z.string().min(1).max(100) }),
]);
export type PoolBenchRequest = z.infer<typeof poolBenchRequestSchema>;

export const poolStates = ['pending', 'ready', 'degraded', 'failed', 'removing'] as const;
export type PoolState = (typeof poolStates)[number];

export interface PoolMemberView {
	nodeId: string;
	nodeName: string;
	role: PoolMemberRole;
	mode: PoolReplicationMode;
	network: PoolNetwork;
	/** `host:port` peers dial, or null while the node has no address on that network. */
	address: string | null;
	disks: Array<{
		id: string;
		name: string;
		tier: StorageTier;
		totalBytes: number | null;
		freeBytes: number | null;
		/** Leaving the pool; `drain` is the daemon's progress report once it has one. */
		draining: boolean;
		drain: PoolDrain | null;
	}>;
	status: PoolStatus | null;
	statusAt: string | null;
	/** The pool's writable copy is on this member right now (after a failover, a replica). */
	acting: boolean;
}

/** An external witness as the dashboard shows it. */
export interface PoolExternalWitnessView {
	name: string;
	host: string;
	/** `host:port` the members dial. */
	address: string;
	/** From the acting primary's lease polls. */
	lastOkAt: string | null;
	error: string | null;
}

/** `GET /platform/storage/pools/:id/witness`: what a person runs on the witness machine. */
export interface PoolWitnessSetup {
	name: string;
	/** `host:port` it must listen on. */
	listen: string;
	version: string;
	/** The release's `yoal-pool` archives; each holds one static binary. */
	downloads: Array<{ arch: 'amd64' | 'arm64'; url: string }>;
	token: string;
	/** A systemd unit that runs the witness. */
	unit: string;
	/** Shell commands that install and start it (the token goes to a root-only file). */
	script: string;
}

export interface PoolBenchView {
	id: string;
	kind: 'disk' | 'net';
	/** Net tests: from → to node ids. */
	fromNodeId: string;
	toNodeId: string | null;
	status: 'queued' | 'running' | 'succeeded' | 'failed';
	result: PoolBenchResult | null;
	error: string | null;
	createdAt: string;
	finishedAt: string | null;
}

export interface PoolView {
	id: string;
	name: string;
	tier: StorageTier;
	state: PoolState;
	message: string | null;
	mountPath: string;
	version: string;
	/** A newer `yoal-pool` this control plane could move the pool to, or null. */
	upgradeTo: string | null;
	tiering: PoolTiering;
	minFreeGb: number;
	members: PoolMemberView[];
	/** The disk the mounted pool is registered as (a storage target), once it is mounted. */
	diskId: string | null;
	/** The node that disk is on: the acting primary's (it follows a failover). */
	diskNodeId: string | null;
	externalWitness: PoolExternalWitnessView | null;
	/**
	 * Another member holds the lease, so the writable copy is there, but the pool's disk and what
	 * is stored on it are still on `from` (which sees it read-only). With automatic failover on the
	 * failover controller moves them; otherwise a person presses **Move apps** (`POST …/follow`).
	 */
	failover: { fromNodeId: string; fromNodeName: string; toNodeId: string; toNodeName: string; automatic: boolean } | null;
	benches: PoolBenchView[];
	createdAt: string;
}

export interface PoolOverview {
	enabled: boolean;
	pools: PoolView[];
	/** Disks that could join a pool, per node (ready, local, not already in one). */
	candidates: Array<{
		nodeId: string;
		nodeName: string;
		capable: boolean;
		privateNetwork: string | null;
		disks: Array<{ id: string; name: string; tier: StorageTier; sizeBytes: number | null; freeBytes: number | null }>;
	}>;
}
