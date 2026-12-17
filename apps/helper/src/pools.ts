import { spawn } from 'node:child_process';
import type { KeyObject } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import {
	hostPlatform,
	loadTrustedKeys,
	SignatureError,
	verifyManifest,
	type ManifestArtifact,
} from '../../../scripts/update-self/signing.ts';
import { ValidationError } from './validate.ts';
import type { VerifyResult, VolumeRegistry } from './volumes.ts';

/**
 * Disk pools on this node (docs/POOLFS.md §7, D268).
 *
 * The agent hands over the pools desired state lists for this node and each pool's cluster token;
 * everything that decides what runs as root is checked here:
 *
 * - **The binary** is a signed release's `yoal-pool` artifact. The manifest must verify against a
 *   trusted release key, the archive must match its signed size and sha256 and contain exactly
 *   `yoal-pool`, as the node bundle verb does (D99). Versions live side by side under
 *   `/opt/yoal/pool/<version>/`, so moving a pool to a new release never touches a running one.
 * - **Disks** arrive as registered disk ids, never paths. Each is resolved from the helper's own
 *   registry and proven mounted (D76) before its branch directory `<disk>/yoal/pool/<pool id>` is
 *   created, so a disk that failed to mount can never turn into a directory on the system disk.
 * - **The daemon** runs as `yoal-pool@<id>.service` (or `yoal-pool-witness@<id>.service`) from a
 *   fixed template unit. Units are started, never enabled: after a reboot the agent starts them
 *   again once the disks are back, for the same reason.
 *
 * A pool is restarted only when its rendered configuration changes (the control plane bumps
 * `generation` for every change that needs one). A pool that is no longer desired is stopped and
 * its configuration removed; the files on its disks are never touched.
 */

export const POOL_ROOT = '/opt/yoal/pool';
export const POOL_CONFIG_DIR = '/etc/yoal/pools';
export const POOL_STATE_ROOT = '/var/lib/yoal-pool';
export const POOL_MOUNT_DIR = '/mnt/yoal-pools';
export const POOL_UNIT = 'yoal-pool@';
export const POOL_WITNESS_UNIT = 'yoal-pool-witness@';

const POOL_ID = /^dpl_[a-f0-9]{24}$/;
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const METADATA_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const STATUS_TIMEOUT_MS = 15_000;

export interface CommandResult {
	code: number;
	stdout: string;
	stderr: string;
}
export type PoolCommandRunner = (
	argv: string[],
	options?: { env?: Record<string, string>; timeoutMs?: number },
) => Promise<CommandResult>;

export interface PoolPaths {
	root: string;
	configDir: string;
	stateRoot: string;
	mountRoot: string;
	unitDir: string;
	systemctl: string;
}

export const DEFAULT_POOL_PATHS: PoolPaths = {
	root: POOL_ROOT,
	configDir: POOL_CONFIG_DIR,
	stateRoot: POOL_STATE_ROOT,
	mountRoot: POOL_MOUNT_DIR,
	unitDir: '/etc/systemd/system',
	systemctl: '/usr/bin/systemctl',
};

export interface PoolApplyRequest {
	/** This node's id: its name in the pool's lease protocol. */
	nodeId: string;
	pools: PoolDesired[];
	tokens: Record<string, string>;
}

// ------------------------------------------------------------------ the wire (mirrors packages/contracts/src/pool.ts)
//
// Like validate.ts, this module does not import `@yoal/contracts`: the helper validates the wire
// itself, so a wider contract can never widen what root runs. Keep these in step by hand.

export const POOL_PORT_MIN = 19940;
export const POOL_PORT_MAX = 19999;
export const POOL_BENCH_PORT = 19939;

export function poolFsName(poolId: string): string {
	return `yoal-pool:${poolId}`;
}

type Tier = 'fast' | 'bulk';
export interface PoolRelease {
	version: string;
	repo: string;
}
export interface PoolTiering {
	enabled: boolean;
	fastHighWatermark: number;
	fastLowWatermark: number;
	promoteAfterHits: number;
	minResidencySeconds: number;
	moverRateMBps: number;
}
export interface PoolPeer {
	nodeId: string;
	address: string;
	role: 'storage' | 'witness';
	mode: 'sync' | 'async';
}
export interface PoolDesired {
	id: string;
	name: string;
	role: 'primary' | 'replica' | 'witness';
	generation: number;
	release: PoolRelease;
	branches: Array<{ diskId: string; tier: Tier; drain?: true }>;
	tiering: PoolTiering;
	minFreeGb: number;
	cluster: { listen: string; leaseSeconds: number; syncTimeoutSeconds: number; peers: PoolPeer[] } | null;
}
export type PoolBenchTask =
	| { kind: 'disk'; id: string; poolId: string; sizeMb: number; seconds: number }
	| { kind: 'net-serve'; id: string; poolId: string; listen: string; seconds: number }
	| { kind: 'net-run'; id: string; poolId: string; target: string; streams: number; seconds: number };
export interface PoolStatus {
	poolId: string;
	generation: number;
	state: 'starting' | 'running' | 'stopped' | 'failed';
	error: string | null;
	version: string | null;
	mounted: boolean;
	role: 'single' | 'primary' | 'replica' | 'fenced' | 'witness' | null;
	epoch: number | null;
	passthrough: boolean | null;
	openFiles: number | null;
	trackedFiles: number | null;
	branches: Array<{
		diskId: string;
		tier: Tier;
		totalBytes: number;
		freeBytes: number;
		draining: boolean;
		drain: { remainingEntries: number; remainingBytes: number; done: boolean; blocked: string[] } | null;
	}>;
	mover: {
		promoted: number;
		demoted: number;
		aborted: number;
		failed: number;
		bytes: number;
		lastRunAt: string | null;
		lastError: string | null;
	} | null;
	replicas: Array<{ nodeId: string; ackedOps: number; behindOps: number; durableOps: number | null }>;
	voters: Array<{ nodeId: string; lastOkAt: string | null; error: string | null }>;
	degraded: string[];
	following: string | null;
	behindOps: number | null;
	lastHeardAt: string | null;
	resync: { entriesDone: number; bytesDone: number; entriesRemaining: number | null; bytesRemaining: number | null } | null;
}
export interface PoolBenchResult {
	taskId: string;
	status: 'running' | 'succeeded' | 'failed';
	direct: boolean | null;
	seqWriteMBps: number | null;
	seqReadMBps: number | null;
	randReadIops: number | null;
	flushP50Ms: number | null;
	flushP99Ms: number | null;
	rttP50Ms: number | null;
	rttP99Ms: number | null;
	uploadGbps: number | null;
	downloadGbps: number | null;
	error: string | null;
}

const NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const DISK_ID = /^[A-Za-z0-9_-]{1,100}$/;
const NODE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TASK_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** A plain object with exactly the allowed keys (missing optional ones are fine). */
function object(value: unknown, label: string, keys: readonly string[]): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ValidationError(`${label} must be an object`);
	const extra = Object.keys(value).filter((key) => !keys.includes(key));
	if (extra.length) throw new ValidationError(`${label}: unexpected field ${extra[0]}`);
	return value as Record<string, unknown>;
}

function matching(value: unknown, label: string, pattern: RegExp): string {
	if (typeof value !== 'string' || !pattern.test(value)) throw new ValidationError(`${label} is invalid`);
	return value;
}

function oneOf<T extends string>(value: unknown, label: string, allowed: readonly T[]): T {
	if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value))
		throw new ValidationError(`${label} must be one of ${allowed.join(', ')}`);
	return value as T;
}

function integer(value: unknown, label: string, min: number, max: number): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
		throw new ValidationError(`${label} must be a whole number in ${min}–${max}`);
	return value;
}

function decimal(value: unknown, label: string, min: number, max: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
		throw new ValidationError(`${label} must be a number in ${min}–${max}`);
	return value;
}

function boolean(value: unknown, label: string): boolean {
	if (typeof value !== 'boolean') throw new ValidationError(`${label} must be true or false`);
	return value;
}

function list(value: unknown, label: string, max: number): unknown[] {
	if (!Array.isArray(value) || value.length > max) throw new ValidationError(`${label} must be an array of at most ${max}`);
	return value;
}

function parsePoolDesired(raw: unknown, label: string): PoolDesired {
	const record = object(raw, label, ['id', 'name', 'role', 'generation', 'release', 'branches', 'tiering', 'minFreeGb', 'cluster']);
	const name = matching(record.name, `${label}.name`, NAME);
	if (name.includes('--')) throw new ValidationError(`${label}.name is invalid`);
	const release = object(record.release, `${label}.release`, ['version', 'repo']);
	const tiering = object(record.tiering, `${label}.tiering`, [
		'enabled',
		'fastHighWatermark',
		'fastLowWatermark',
		'promoteAfterHits',
		'minResidencySeconds',
		'moverRateMBps',
	]);
	const repo = matching(release.repo, `${label}.release.repo`, /^[\w.-]+\/[\w.-]+$/);
	if (repo.length > 140) throw new ValidationError(`${label}.release.repo is too long`);
	let cluster: PoolDesired['cluster'] = null;
	if (record.cluster !== null) {
		const c = object(record.cluster, `${label}.cluster`, ['listen', 'leaseSeconds', 'syncTimeoutSeconds', 'peers']);
		cluster = {
			listen: matching(c.listen, `${label}.cluster.listen`, /^.{3,64}$/),
			leaseSeconds: integer(c.leaseSeconds, `${label}.cluster.leaseSeconds`, 2, 120),
			syncTimeoutSeconds: integer(c.syncTimeoutSeconds, `${label}.cluster.syncTimeoutSeconds`, 1, 120),
			peers: list(c.peers, `${label}.cluster.peers`, 8).map((value, index) => {
				const peer = object(value, `${label}.cluster.peers[${index}]`, ['nodeId', 'address', 'role', 'mode']);
				return {
					nodeId: matching(peer.nodeId, `${label}.cluster.peers[${index}].nodeId`, NODE_ID),
					address: matching(peer.address, `${label}.cluster.peers[${index}].address`, /^.{3,64}$/),
					role: oneOf(peer.role, `${label}.cluster.peers[${index}].role`, ['storage', 'witness'] as const),
					mode: oneOf(peer.mode, `${label}.cluster.peers[${index}].mode`, ['sync', 'async'] as const),
				};
			}),
		};
	}
	return {
		id: matching(record.id, `${label}.id`, POOL_ID),
		name,
		role: oneOf(record.role, `${label}.role`, ['primary', 'replica', 'witness'] as const),
		generation: integer(record.generation, `${label}.generation`, 0, Number.MAX_SAFE_INTEGER),
		release: { version: matching(release.version, `${label}.release.version`, /^\d+\.\d+\.\d+$/), repo },
		branches: list(record.branches, `${label}.branches`, 32).map((value, index) => {
			const branch = object(value, `${label}.branches[${index}]`, ['diskId', 'tier', 'drain']);
			if (branch.drain !== undefined && branch.drain !== true)
				throw new ValidationError(`${label}.branches[${index}].drain must be true or absent`);
			return {
				diskId: matching(branch.diskId, `${label}.branches[${index}].diskId`, DISK_ID),
				tier: oneOf(branch.tier, `${label}.branches[${index}].tier`, ['fast', 'bulk'] as const),
				...(branch.drain === true ? { drain: true as const } : {}),
			};
		}),
		tiering: {
			enabled: boolean(tiering.enabled, `${label}.tiering.enabled`),
			fastHighWatermark: decimal(tiering.fastHighWatermark, `${label}.tiering.fastHighWatermark`, 0.5, 0.98),
			fastLowWatermark: decimal(tiering.fastLowWatermark, `${label}.tiering.fastLowWatermark`, 0.3, 0.95),
			promoteAfterHits: integer(tiering.promoteAfterHits, `${label}.tiering.promoteAfterHits`, 1, 100),
			minResidencySeconds: integer(tiering.minResidencySeconds, `${label}.tiering.minResidencySeconds`, 0, 86_400),
			moverRateMBps: integer(tiering.moverRateMBps, `${label}.tiering.moverRateMBps`, 1, 10_000),
		},
		minFreeGb: integer(record.minFreeGb, `${label}.minFreeGb`, 0, 10_000),
		cluster,
	};
}

function parseBenchTask(raw: unknown): PoolBenchTask {
	const kind = oneOf(object(raw, 'task', ['kind', 'id', 'poolId', 'sizeMb', 'seconds', 'listen', 'target', 'streams']).kind, 'task.kind', [
		'disk',
		'net-serve',
		'net-run',
	] as const);
	const id = (record: Record<string, unknown>) => matching(record.id, 'task.id', TASK_ID);
	const poolId = (record: Record<string, unknown>) => matching(record.poolId, 'task.poolId', POOL_ID);
	if (kind === 'disk') {
		const record = object(raw, 'task', ['kind', 'id', 'poolId', 'sizeMb', 'seconds']);
		return { kind, id: id(record), poolId: poolId(record), sizeMb: integer(record.sizeMb, 'task.sizeMb', 64, 4096), seconds: integer(record.seconds, 'task.seconds', 1, 30) };
	}
	if (kind === 'net-serve') {
		const record = object(raw, 'task', ['kind', 'id', 'poolId', 'listen', 'seconds']);
		return { kind, id: id(record), poolId: poolId(record), listen: matching(record.listen, 'task.listen', /^.{3,64}$/), seconds: integer(record.seconds, 'task.seconds', 5, 120) };
	}
	const record = object(raw, 'task', ['kind', 'id', 'poolId', 'target', 'streams', 'seconds']);
	return {
		kind,
		id: id(record),
		poolId: poolId(record),
		target: matching(record.target, 'task.target', /^.{3,64}$/),
		streams: integer(record.streams, 'task.streams', 1, 16),
		seconds: integer(record.seconds, 'task.seconds', 1, 30),
	};
}

// ------------------------------------------------------------------ request parsing

export function parsePoolApply(body: unknown): PoolApplyRequest {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ValidationError('request must be an object');
	const record = body as Record<string, unknown>;
	const extra = Object.keys(record).filter((key) => !['nodeId', 'pools', 'tokens'].includes(key));
	if (extra.length) throw new ValidationError(`unexpected field ${extra[0]}`);
	if (typeof record.nodeId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(record.nodeId))
		throw new ValidationError('nodeId must be a node id');
	if (!Array.isArray(record.pools) || record.pools.length > 16) throw new ValidationError('pools must be an array of at most 16');
	const pools = record.pools.map((raw, index) => {
		const pool = parsePoolDesired(raw, `pools[${index}]`);
		assertPool(pool, record.nodeId as string, index);
		return pool;
	});
	const names = new Set<string>();
	for (const pool of pools) {
		if (names.has(pool.name)) throw new ValidationError(`pool name ${pool.name} is used twice`);
		names.add(pool.name);
	}
	const tokens: Record<string, string> = {};
	if (record.tokens !== undefined) {
		if (typeof record.tokens !== 'object' || record.tokens === null || Array.isArray(record.tokens))
			throw new ValidationError('tokens must be an object');
		for (const [id, token] of Object.entries(record.tokens as Record<string, unknown>)) {
			if (!POOL_ID.test(id) || typeof token !== 'string' || !TOKEN.test(token)) throw new ValidationError('tokens: invalid entry');
			tokens[id] = token;
		}
	}
	for (const pool of pools)
		if (pool.cluster && !tokens[pool.id]) throw new ValidationError(`pool ${pool.name} is clustered but has no token`);
	return { nodeId: record.nodeId, pools, tokens };
}

function assertPool(pool: PoolDesired, nodeId: string, index: number): void {
	const label = `pools[${index}]`;
	if (pool.role === 'witness') {
		if (pool.branches.length) throw new ValidationError(`${label}: a witness has no disks`);
		if (!pool.cluster) throw new ValidationError(`${label}: a witness needs a cluster`);
	} else if (!pool.branches.length) throw new ValidationError(`${label}: a pool needs at least one disk`);
	else if (pool.branches.every((branch) => branch.drain)) throw new ValidationError(`${label}: at least one disk must not be draining`);
	const disks = new Set<string>();
	for (const branch of pool.branches) {
		if (disks.has(branch.diskId)) throw new ValidationError(`${label}: disk ${branch.diskId} is listed twice`);
		disks.add(branch.diskId);
	}
	if (pool.tiering.fastLowWatermark >= pool.tiering.fastHighWatermark)
		throw new ValidationError(`${label}: the low watermark must be below the high one`);
	if (!pool.cluster) {
		if (pool.role !== 'primary') throw new ValidationError(`${label}: a single-node pool is its own primary`);
		return;
	}
	assertAddress(pool.cluster.listen, `${label}.cluster.listen`, [POOL_PORT_MIN, POOL_PORT_MAX]);
	const nodes = new Set([nodeId]);
	for (const [peerIndex, peer] of pool.cluster.peers.entries()) {
		assertAddress(peer.address, `${label}.cluster.peers[${peerIndex}].address`, [POOL_PORT_MIN, POOL_PORT_MAX]);
		if (nodes.has(peer.nodeId)) throw new ValidationError(`${label}: node ${peer.nodeId} is listed twice`);
		if (!/^[A-Za-z0-9_-]{1,100}$/.test(peer.nodeId)) throw new ValidationError(`${label}: invalid peer node id`);
		nodes.add(peer.nodeId);
	}
}

/** `a.b.c.d:port` or `[v6]:port`, with the port in range. No names: nothing here resolves DNS. */
export function assertAddress(value: string, label: string, ports: [number, number]): { host: string; port: number } {
	const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/.exec(value);
	const v6 = /^\[([0-9A-Fa-f:.]{2,45})\]:(\d{1,5})$/.exec(value);
	let host: string;
	let port: number;
	if (v4) {
		if (v4.slice(1, 5).some((octet) => Number(octet) > 255)) throw new ValidationError(`${label} is not an IPv4 address`);
		host = v4.slice(1, 5).join('.');
		port = Number(v4[5]);
	} else if (v6 && v6[1]!.includes(':')) {
		host = `[${v6[1]}]`;
		port = Number(v6[2]);
	} else throw new ValidationError(`${label} must be an IP address and port`);
	if (port < ports[0] || port > ports[1]) throw new ValidationError(`${label} must use a port in ${ports[0]}–${ports[1]}`);
	return { host, port };
}

export function parsePoolBench(body: unknown): { task: PoolBenchTask; token: string | null } {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ValidationError('request must be an object');
	const record = body as Record<string, unknown>;
	const extra = Object.keys(record).filter((key) => key !== 'task' && key !== 'token');
	if (extra.length) throw new ValidationError(`unexpected field ${extra[0]}`);
	const task = parseBenchTask(record.task);
	if (task.kind === 'net-serve') assertAddress(task.listen, 'task.listen', [POOL_BENCH_PORT, POOL_BENCH_PORT]);
	if (task.kind === 'net-run') assertAddress(task.target, 'task.target', [POOL_BENCH_PORT, POOL_BENCH_PORT]);
	let token: string | null = null;
	if (task.kind !== 'disk') {
		if (typeof record.token !== 'string' || !TOKEN.test(record.token)) throw new ValidationError('a network test needs the pool token');
		token = record.token;
	}
	return { task, token };
}

// ------------------------------------------------------------------ rendering

export interface ResolvedBranch {
	diskId: string;
	tier: 'fast' | 'bulk';
	/** `<disk mount>/yoal/pool/<pool id>`. */
	path: string;
	drain?: true;
}

/** `yoal-pool` reads TOML; JSON string escapes are valid TOML basic strings. */
function str(value: string): string {
	return JSON.stringify(value);
}

export function poolPaths(paths: PoolPaths, pool: Pick<PoolDesired, 'id' | 'name'>) {
	return {
		config: join(paths.configDir, `${pool.id}.toml`),
		token: join(paths.configDir, `${pool.id}.token`),
		state: join(paths.stateRoot, pool.id),
		mount: join(paths.mountRoot, pool.name),
		binary: (version: string) => join(paths.root, version, 'yoal-pool'),
		/** What the unit runs: a symlink to the pool's version, so the unit never names a version. */
		link: join(paths.root, 'by-pool', pool.id, 'yoal-pool'),
	};
}

/** The `pool.toml` for one storage member (docs/POOLFS.md §3.1, §4.4). Pure. */
export function renderPoolConfig(input: { pool: PoolDesired; nodeId: string; branches: ResolvedBranch[]; paths: PoolPaths }): string {
	const { pool, nodeId, branches, paths } = input;
	const files = poolPaths(paths, pool);
	const t = pool.tiering;
	const lines = [
		`# Managed by yoal-helper (docs/POOLFS.md §7); edits are overwritten.`,
		`# pool ${pool.name} (${pool.id}), generation ${pool.generation}, yoal-pool ${pool.release.version}`,
		`mount = ${str(files.mount)}`,
		`fsname = ${str(poolFsName(pool.id))}`,
		`state_dir = ${str(files.state)}`,
		`passthrough = true`,
		`direct_io = "passthrough"`,
		`threads = 4`,
		'',
	];
	for (const branch of branches)
		lines.push(
			'[[branch]]',
			`name = ${str(branch.diskId)}`,
			`path = ${str(branch.path)}`,
			`tier = ${str(branch.tier)}`,
			...(branch.drain ? ['drain = true'] : []),
			'',
		);
	lines.push('[placement]', `min_free = "${pool.minFreeGb}GiB"`, '');
	lines.push(
		'[tiering]',
		`enabled = ${t.enabled}`,
		`fast_high_watermark = ${t.fastHighWatermark}`,
		`fast_low_watermark = ${t.fastLowWatermark}`,
		`promote_after_hits = ${t.promoteAfterHits}`,
		`min_residency = "${t.minResidencySeconds}s"`,
		`mover_rate = "${t.moverRateMBps}MiB"`,
		'',
	);
	if (pool.cluster) {
		const c = pool.cluster;
		lines.push(
			'[cluster]',
			`node = ${str(nodeId)}`,
			`listen = ${str(c.listen)}`,
			`token_file = ${str(files.token)}`,
			`role = ${str(pool.role === 'replica' ? 'replica' : 'primary')}`,
			`lease = "${c.leaseSeconds}s"`,
			`sync_timeout = "${c.syncTimeoutSeconds}s"`,
			'',
		);
		for (const peer of c.peers)
			lines.push(
				'[[cluster.peer]]',
				`node = ${str(peer.nodeId)}`,
				`addr = ${str(peer.address)}`,
				`role = ${str(peer.role)}`,
				`mode = ${str(peer.mode)}`,
				'',
			);
	}
	return `${lines.join('\n').trimEnd()}\n`;
}

/** The witness's arguments: listen address, state, token file, name (docs/POOLFS.md §5). */
export function renderWitnessEnv(input: { pool: PoolDesired; nodeId: string; paths: PoolPaths }): string {
	const files = poolPaths(input.paths, input.pool);
	return [
		`# Managed by yoal-helper (docs/POOLFS.md §5); edits are overwritten.`,
		`# pool ${input.pool.name} (${input.pool.id}), generation ${input.pool.generation}, yoal-pool ${input.pool.release.version}`,
		`YOAL_POOL_LISTEN=${input.pool.cluster!.listen}`,
		`YOAL_POOL_STATE=${files.state}`,
		`YOAL_POOL_TOKEN_FILE=${files.token}`,
		`YOAL_POOL_NAME=${input.nodeId}`,
		'',
	].join('\n');
}

/** Fixed template units. Nothing in them comes from the wire; the instance is a validated pool id. */
export function renderPoolUnit(paths: PoolPaths): string {
	return `# Managed by yoal-helper (docs/POOLFS.md §7).
[Unit]
Description=Yoal disk pool %i
Documentation=https://github.com/kieranholroyd/yoal/blob/main/docs/POOLFS.md
After=local-fs.target network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${paths.root}/by-pool/%i/yoal-pool mount -c ${paths.configDir}/%i.toml
# SIGTERM unmounts cleanly and saves the heat map; a big pool needs time to flush.
KillSignal=SIGTERM
TimeoutStopSec=60
Restart=on-failure
RestartSec=5
LimitNOFILE=1048576
Environment=RUST_LOG=info
`;
}

export function renderWitnessUnit(paths: PoolPaths): string {
	return `# Managed by yoal-helper (docs/POOLFS.md §5).
[Unit]
Description=Yoal disk pool witness %i
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${paths.configDir}/%i.env
ExecStart=${paths.root}/by-pool/%i/yoal-pool witness \${YOAL_POOL_LISTEN} --state-dir \${YOAL_POOL_STATE} --token-file \${YOAL_POOL_TOKEN_FILE} --name \${YOAL_POOL_NAME}
Restart=on-failure
RestartSec=5
MemoryMax=64M
Environment=RUST_LOG=info
`;
}

// ------------------------------------------------------------------ the binary

export interface PoolInstallerDeps {
	root: string;
	fetch?: typeof fetch;
	trustedKeys?: () => Map<string, KeyObject>;
	platform?: () => string;
	/** List an archive's entries (`tar -tzf`). */
	list?: (archive: string) => Promise<string[]>;
	/** Unpack `yoal-pool` from an archive into a directory. */
	extract?: (archive: string, dest: string) => Promise<void>;
	/** A local binary to use instead of downloading (`YOAL_HELPER_POOL_BINARY`, dev and lab nodes). */
	override?: string | null;
	log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export class PoolInstallError extends Error {}

/** Installs a signed release's `yoal-pool` under `<root>/<version>/` (D268). */
export class PoolInstaller {
	private readonly inflight = new Map<string, Promise<string>>();
	private readonly fetch: typeof fetch;

	constructor(private readonly deps: PoolInstallerDeps) {
		this.fetch = deps.fetch ?? fetch;
	}

	binaryPath(version: string): string {
		return join(this.deps.root, version, 'yoal-pool');
	}

	/** The binary for this release, downloading and verifying it on first use. */
	async ensure(release: PoolRelease): Promise<string> {
		const dest = this.binaryPath(release.version);
		if (this.deps.override) {
			// A lab node: link the configured binary into place so units look the same everywhere.
			if (!(await isFile(this.deps.override))) throw new PoolInstallError(`YOAL_HELPER_POOL_BINARY ${this.deps.override} is not a file`);
			if ((await fs.readlink(dest).catch(() => null)) !== this.deps.override) {
				await fs.mkdir(dirname(dest), { recursive: true, mode: 0o755 });
				await fs.rm(dest, { force: true });
				await fs.symlink(this.deps.override, dest);
			}
			return dest;
		}
		if (await isFile(dest)) return dest;
		const running = this.inflight.get(release.version);
		if (running) return running;
		const job = this.install(release, dest).finally(() => this.inflight.delete(release.version));
		this.inflight.set(release.version, job);
		return job;
	}

	/** Versions under the root that no pool uses any more (kept: the newest unused one). */
	async prune(keep: ReadonlySet<string>): Promise<void> {
		const entries = await fs.readdir(this.deps.root).catch(() => [] as string[]);
		// Version directories only (`by-pool/` holds the per-pool links).
		const unused = entries.filter((name) => /^\d+\.\d+\.\d+$/.test(name) && !keep.has(name)).sort(compareVersions);
		for (const version of unused.slice(0, -1)) await fs.rm(join(this.deps.root, version), { recursive: true, force: true });
	}

	private async install({ version, repo }: PoolRelease, dest: string): Promise<string> {
		const base = `https://github.com/${repo}/releases/download/v${version}`;
		const manifestBytes = await this.download(`${base}/manifest.json`, `v${version} has no signed manifest in ${repo}`);
		const signature = new TextDecoder().decode(await this.download(`${base}/manifest.json.sig`, `v${version} has no manifest signature`));
		let manifest;
		try {
			manifest = verifyManifest(manifestBytes, signature, (this.deps.trustedKeys ?? (() => loadTrustedKeys()))());
		} catch (error) {
			if (error instanceof SignatureError) throw new PoolInstallError(`v${version} is not trusted: ${error.message}`);
			throw error;
		}
		if (manifest.version !== version) throw new PoolInstallError(`v${version}'s signed manifest describes ${manifest.version}`);
		if (manifest.repo.toLowerCase() !== repo.toLowerCase())
			throw new PoolInstallError(`v${version}'s signed manifest is for ${manifest.repo}, not ${repo}`);
		const platform = (this.deps.platform ?? hostPlatform)();
		const entry = manifest.poolArtifacts?.[platform];
		if (!entry)
			throw new PoolInstallError(
				`v${version} ships no yoal-pool for ${platform}${manifest.poolArtifacts ? '' : ' (it predates disk pools)'}`,
			);
		assertPoolEntry(entry);

		const work = join(this.deps.root, `.download-${version}`);
		await fs.rm(work, { recursive: true, force: true });
		await fs.mkdir(work, { recursive: true, mode: 0o700 });
		try {
			const archive = join(work, entry.file);
			this.deps.log?.('info', `downloading ${entry.file} from v${version}`);
			await this.downloadTo(`${base}/${entry.file}`, archive, entry.size);
			const sha256 = await sha256Of(archive);
			if (sha256 !== entry.sha256) throw new PoolInstallError(`${entry.file} does not match its signed checksum`);
			const entries = (await (this.deps.list ?? tarList)(archive)).filter(Boolean);
			if (entries.length !== 1 || entries[0] !== 'yoal-pool')
				throw new PoolInstallError(`${entry.file} must contain exactly yoal-pool; found ${entries.join(', ') || 'nothing'}`);
			const stage = join(work, 'stage');
			await fs.mkdir(stage, { mode: 0o700 });
			await (this.deps.extract ?? tarExtract)(archive, stage);
			if (!(await isFile(join(stage, 'yoal-pool')))) throw new PoolInstallError(`${entry.file} did not unpack yoal-pool`);
			await fs.mkdir(dirname(dest), { recursive: true, mode: 0o755 });
			await fs.copyFile(join(stage, 'yoal-pool'), `${dest}.new`);
			await fs.chmod(`${dest}.new`, 0o755);
			await fs.chown(`${dest}.new`, 0, 0).catch(() => undefined);
			await fs.rename(`${dest}.new`, dest);
			this.deps.log?.('info', `installed yoal-pool ${version}`);
			return dest;
		} finally {
			await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
			await fs.rm(`${dest}.new`, { force: true }).catch(() => undefined);
		}
	}

	private async download(url: string, missing: string): Promise<Uint8Array> {
		const response = await this.fetch(url, { signal: AbortSignal.timeout(METADATA_TIMEOUT_MS), redirect: 'follow' });
		if (response.status === 404) throw new PoolInstallError(missing);
		if (!response.ok) throw new PoolInstallError(`GitHub ${response.status} fetching ${url}`);
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (bytes.length > 1024 * 1024) throw new PoolInstallError(`${url} is unexpectedly large`);
		return bytes;
	}

	private async downloadTo(url: string, path: string, size: number): Promise<void> {
		const response = await this.fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: 'follow' });
		if (!response.ok || !response.body) throw new PoolInstallError(`GitHub ${response.status} downloading ${url}`);
		const handle = await fs.open(path, 'w', 0o600);
		let written = 0;
		try {
			for await (const chunk of response.body) {
				written += chunk.byteLength;
				if (written > size) throw new PoolInstallError(`${url} is larger than its signed size`);
				await handle.write(chunk);
			}
		} finally {
			await handle.close();
		}
		if (written !== size) throw new PoolInstallError(`${url} is ${written} bytes; the signed manifest says ${size}`);
	}
}

function assertPoolEntry(entry: ManifestArtifact): void {
	if (!/^yoal-pool-[\w.-]+\.tar\.gz$/.test(entry.file)) throw new PoolInstallError(`unexpected yoal-pool artifact name ${entry.file}`);
	if (!/^[0-9a-f]{64}$/.test(entry.sha256)) throw new PoolInstallError('the yoal-pool artifact has no sha256');
	if (!Number.isInteger(entry.size) || entry.size <= 0 || entry.size > MAX_ARCHIVE_BYTES)
		throw new PoolInstallError(`the yoal-pool artifact size (${entry.size}) is out of range`);
}

// ------------------------------------------------------------------ the manager

export interface PoolManagerOptions {
	paths?: Partial<PoolPaths>;
	installer: PoolInstaller;
	registry: () => Promise<VolumeRegistry>;
	verify: (input: { mountPath: string; sourceKey: string }) => Promise<VerifyResult>;
	runner?: PoolCommandRunner;
	now?: () => number;
	log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface Applied {
	pool: PoolDesired;
	/** What was last written, so an unchanged pool is not restarted. */
	rendered: string;
	error: string | null;
	state: PoolStatus['state'];
}

export class PoolManager {
	private readonly paths: PoolPaths;
	private readonly runner: PoolCommandRunner;
	private readonly log: NonNullable<PoolManagerOptions['log']>;
	private readonly applied = new Map<string, Applied>();
	/** Last journal lines per failed unit, keyed by its restart count; only failed units are kept. */
	private readonly logCache = new Map<string, { restarts: number; text: string }>();
	private applying: Promise<unknown> = Promise.resolve();
	private benchBusy = false;

	constructor(private readonly options: PoolManagerOptions) {
		this.paths = { ...DEFAULT_POOL_PATHS, ...options.paths };
		this.runner = options.runner ?? spawnPoolRunner;
		this.log = options.log ?? (() => undefined);
	}

	/** Converge this node's pools to `request`; returns each desired pool's status. Serialised. */
	apply(request: PoolApplyRequest): Promise<PoolStatus[]> {
		const job = this.applying.then(() => this.converge(request));
		this.applying = job.catch(() => undefined);
		return job;
	}

	private async converge({ nodeId, pools, tokens }: PoolApplyRequest): Promise<PoolStatus[]> {
		await fs.mkdir(this.paths.configDir, { recursive: true, mode: 0o700 });
		await this.ensureUnits();
		const desired = new Set(pools.map((pool) => pool.id));
		for (const id of await this.configuredIds()) if (!desired.has(id)) await this.remove(id);
		for (const pool of pools) {
			try {
				await this.applyOne(nodeId, pool, tokens[pool.id] ?? null);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.log('warn', `pool ${pool.name}: ${message}`);
				const previous = this.applied.get(pool.id);
				this.applied.set(pool.id, { pool, rendered: previous?.rendered ?? '', error: message, state: 'failed' });
			}
		}
		await this.options.installer.prune(new Set(pools.map((pool) => pool.release.version)));
		return this.status(pools.map((pool) => pool.id));
	}

	private async applyOne(nodeId: string, pool: PoolDesired, token: string | null): Promise<void> {
		const files = poolPaths(this.paths, pool);
		await this.options.installer.ensure(pool.release);
		let rendered: string;
		if (pool.role === 'witness') {
			rendered = renderWitnessEnv({ pool, nodeId, paths: this.paths });
		} else {
			const branches = await this.resolveBranches(pool);
			rendered = renderPoolConfig({ pool, nodeId, branches, paths: this.paths });
			await fs.mkdir(files.mount, { recursive: true, mode: 0o755 });
		}
		await fs.mkdir(files.state, { recursive: true, mode: 0o700 });
		const unit = this.unitFor(pool);
		// The `.env` file marks a pool this helper manages; a witness reads its arguments from it.
		const env = pool.role === 'witness' ? rendered : `# Managed by yoal-helper (docs/POOLFS.md §7).\n`;
		const changed =
			(pool.role === 'witness' ? 0 : await writeIfChanged(files.config, rendered, 0o600)) |
			(await writeIfChanged(join(this.paths.configDir, `${pool.id}.env`), env, 0o600)) |
			(token ? await writeIfChanged(files.token, `${token}\n`, 0o600) : 0) |
			(await pointAt(files.link, files.binary(pool.release.version)));
		const active = await this.isActive(unit);
		if (changed || !active) {
			const verb = active ? 'restart' : 'start';
			this.log('info', `pool ${pool.name}: ${verb} ${unit} (generation ${pool.generation})`);
			await this.systemctl(['reset-failed', unit]).catch(() => undefined);
			const result = await this.systemctl([verb, unit]);
			if (result.code !== 0) throw new Error(`systemctl ${verb} ${unit}: ${result.stderr.trim() || `exit ${result.code}`}`);
		}
		this.applied.set(pool.id, { pool, rendered, error: null, state: 'running' });
	}

	/** Each disk id → its registered mount, proven mounted, and the pool's directory on it. */
	private async resolveBranches(pool: PoolDesired): Promise<ResolvedBranch[]> {
		const registry = await this.options.registry();
		const branches: ResolvedBranch[] = [];
		for (const branch of pool.branches) {
			const entry = registry[branch.diskId];
			if (!entry) throw new Error(`disk ${branch.diskId} is not registered on this node`);
			const verified = await this.options.verify({ mountPath: entry.mountPath, sourceKey: entry.sourceKey });
			if (!verified.ok) throw new Error(`disk ${branch.diskId} is not mounted: ${verified.message ?? 'unknown'}`);
			if (entry.mountPath === '/' || entry.mountPath.startsWith(this.paths.mountRoot))
				throw new Error(`disk ${branch.diskId} cannot hold a pool`);
			const path = join(entry.mountPath, 'yoal', 'pool', pool.id);
			await fs.mkdir(path, { recursive: true, mode: 0o755 });
			branches.push({ diskId: branch.diskId, tier: branch.tier, path, ...(branch.drain ? { drain: true as const } : {}) });
		}
		return branches;
	}

	/** Stop a pool and forget its configuration. Its files stay on its disks. */
	private async remove(id: string): Promise<void> {
		for (const unit of [`${POOL_UNIT}${id}.service`, `${POOL_WITNESS_UNIT}${id}.service`]) {
			await this.systemctl(['stop', unit]).catch(() => undefined);
			await this.systemctl(['reset-failed', unit]).catch(() => undefined);
		}
		// The mount point, from what was applied or (after a helper restart) the config on disk.
		const config = await fs.readFile(join(this.paths.configDir, `${id}.toml`), 'utf8').catch(() => '');
		const mount = this.applied.get(id)?.pool.name ?? /^mount = "([^"]+)"$/m.exec(config)?.[1]?.split('/').pop() ?? null;
		for (const suffix of ['.toml', '.env', '.token']) await fs.rm(join(this.paths.configDir, `${id}${suffix}`), { force: true });
		await fs.rm(join(this.paths.root, 'by-pool', id), { recursive: true, force: true });
		// `rmdir`: the mount point goes only once nothing is mounted there.
		if (mount && /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(mount)) await fs.rmdir(join(this.paths.mountRoot, mount)).catch(() => undefined);
		this.applied.delete(id);
		this.log('info', `pool ${id}: stopped and removed from this node (its files stay on the disks)`);
	}

	/** Each pool's daemon, read from systemd and the daemon's control socket. */
	async status(ids: string[]): Promise<PoolStatus[]> {
		const jobs = ids.filter((id) => POOL_ID.test(id)).map((id) => ({ id, applied: this.applied.get(id) }));
		// One `systemctl show` for every pool unit, instead of is-active/is-failed per pool.
		const units = await this.unitStates(jobs.flatMap((job) => (job.applied ? [this.unitFor(job.applied.pool)] : [])));
		return Promise.all(
			jobs.map(({ id, applied }) => {
				if (!applied) return Promise.resolve(blankStatus(id, 0, 'stopped', 'not applied on this node yet'));
				return this.statusOf(applied, units.get(this.unitFor(applied.pool)) ?? { active: false, failed: false, restarts: 0 });
			}),
		);
	}

	private async statusOf(applied: Applied, unitState: UnitState): Promise<PoolStatus> {
		const { pool } = applied;
		const status = blankStatus(pool.id, pool.generation, applied.state, applied.error);
		status.version = pool.release.version;
		const unit = this.unitFor(pool);
		const active = unitState.active;
		// A unit that is not failed now forgets its cached failure log, whatever state it is in.
		if (!unitState.failed) this.logCache.delete(unit);
		if (applied.error) return status;
		if (!active) {
			status.state = unitState.failed ? 'failed' : 'stopped';
			status.error = status.state === 'failed' ? await this.lastLog(unit, unitState.restarts) : null;
			return status;
		}
		if (pool.role === 'witness') {
			status.state = 'running';
			status.role = 'witness';
			return status;
		}
		const files = poolPaths(this.paths, pool);
		const result = await this.runner([files.binary(pool.release.version), 'status', '-c', files.config], {
			timeoutMs: STATUS_TIMEOUT_MS,
		});
		if (result.code !== 0) {
			// Mounting, recovering moves or catching up: the socket is not up yet.
			status.state = 'starting';
			status.error = result.stderr.trim().slice(-500) || null;
			return status;
		}
		return { ...status, ...parseDaemonStatus(result.stdout, pool) };
	}

	/** One speed test (D264). One at a time per node; the pool must be applied here. */
	async bench(task: PoolBenchTask, token: string | null): Promise<Omit<PoolBenchResult, 'taskId' | 'status'>> {
		if (this.benchBusy) throw new Error('A pool speed test is already running on this node; try again when it finishes.');
		const applied = this.applied.get(task.poolId);
		if (!applied) throw new Error(`pool ${task.poolId} is not applied on this node`);
		this.benchBusy = true;
		try {
			const binary = poolPaths(this.paths, applied.pool).binary(applied.pool.release.version);
			if (task.kind === 'disk') {
				if (applied.pool.role === 'witness') throw new Error('a witness has no disks to test');
				const dir = join(poolPaths(this.paths, applied.pool).mount, `.yoal-bench-${process.pid}-${Date.now()}`);
				await fs.mkdir(dir, { mode: 0o700 });
				try {
					const result = await this.runner(
						[binary, 'bench', 'disk', dir, '--size', `${task.sizeMb}MiB`, '--seconds', String(task.seconds)],
						{ timeoutMs: (task.seconds * 6 + 120) * 1000 },
					);
					if (result.code !== 0) throw new Error(result.stderr.trim().slice(-1_000) || `bench disk exited ${result.code}`);
					return parseDiskReport(result.stdout);
				} finally {
					await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
				}
			}
			if (task.kind === 'net-serve') {
				const result = await this.runner([binary, 'bench', 'serve', task.listen, '--for', String(task.seconds)], {
					env: { YOAL_POOL_BENCH_TOKEN: token! },
					timeoutMs: (task.seconds + 10) * 1000,
				});
				if (result.code !== 0) throw new Error(result.stderr.trim().slice(-1_000) || `bench serve exited ${result.code}`);
				return emptyBench();
			}
			// The listener may still be binding: retry the connect for a few seconds.
			let last = '';
			for (let attempt = 0; attempt < 8; attempt += 1) {
				const result = await this.runner(
					[binary, 'bench', 'net', task.target, '--streams', String(task.streams), '--seconds', String(task.seconds)],
					{ env: { YOAL_POOL_BENCH_TOKEN: token! }, timeoutMs: (task.seconds * 3 + 30) * 1000 },
				);
				if (result.code === 0) return parseNetReport(result.stdout);
				last = result.stderr.trim().slice(-1_000) || `bench net exited ${result.code}`;
				if (!/connect|refused|timed out/i.test(last)) break;
				await Bun.sleep(1_500);
			}
			throw new Error(last);
		} finally {
			this.benchBusy = false;
		}
	}

	private unitFor(pool: Pick<PoolDesired, 'id' | 'role'>): string {
		return `${pool.role === 'witness' ? POOL_WITNESS_UNIT : POOL_UNIT}${pool.id}.service`;
	}

	private async ensureUnits(): Promise<void> {
		const pool = await writeIfChanged(join(this.paths.unitDir, 'yoal-pool@.service'), renderPoolUnit(this.paths), 0o644);
		const witness = await writeIfChanged(join(this.paths.unitDir, 'yoal-pool-witness@.service'), renderWitnessUnit(this.paths), 0o644);
		if (pool | witness) await this.systemctl(['daemon-reload']);
	}

	/** Pools with configuration on disk, including ones a previous helper process applied. */
	private async configuredIds(): Promise<string[]> {
		const names = await fs.readdir(this.paths.configDir).catch(() => [] as string[]);
		const ids = new Set(names.filter((name) => name.endsWith('.env')).map((name) => name.slice(0, -4)).filter((id) => POOL_ID.test(id)));
		for (const id of this.applied.keys()) ids.add(id);
		return [...ids];
	}

	private systemctl(args: string[]): Promise<CommandResult> {
		return this.runner([this.paths.systemctl, ...args], { timeoutMs: 90_000 });
	}

	private async isActive(unit: string): Promise<boolean> {
		return (await this.systemctl(['is-active', '--quiet', unit]).catch(() => ({ code: 1 }))).code === 0;
	}

	/** ActiveState and NRestarts for many units in one `systemctl show` spawn. */
	private async unitStates(units: string[]): Promise<Map<string, UnitState>> {
		const out = new Map<string, UnitState>();
		if (units.length === 0) return out;
		const result = await this.systemctl(['show', ...units, '--no-pager', '--property=Id', '--property=ActiveState', '--property=NRestarts']).catch(() => null);
		const blocks = result && result.code === 0 ? result.stdout.trim().split(/\r?\n\r?\n+/).filter((block) => block.trim().length > 0) : [];
		for (let i = 0; i < blocks.length; i++) {
			const props = new Map<string, string>();
			for (const line of blocks[i]!.split(/\r?\n/)) {
				const eq = line.indexOf('=');
				if (eq > 0) props.set(line.slice(0, eq), line.slice(eq + 1));
			}
			const id = props.get('Id');
			const key = id && units.includes(id) ? id : units[i];
			if (!key) continue;
			const state = props.get('ActiveState') ?? 'inactive';
			out.set(key, {
				// Same answer as `is-active --quiet` and `is-failed --quiet`.
				active: state === 'active' || state === 'reloading' || state === 'refreshing',
				failed: state === 'failed',
				restarts: Number(props.get('NRestarts') ?? 0) || 0,
			});
		}
		for (const unit of units) if (!out.has(unit)) out.set(unit, { active: false, failed: false, restarts: 0 });
		return out;
	}

	/** The last journal lines of a failed unit, re-read only when its restart count changes. */
	private async lastLog(unit: string, restarts: number): Promise<string> {
		const cached = this.logCache.get(unit);
		if (cached && cached.restarts === restarts) return cached.text;
		const result = await this.runner([join(dirname(this.paths.systemctl), 'journalctl'), '-u', unit, '-n', '5', '-o', 'cat', '--no-pager'], {
			timeoutMs: 10_000,
		}).catch(() => null);
		const text = result?.stdout.trim().slice(-1_000) || `${unit} failed`;
		this.logCache.set(unit, { restarts, text });
		return text;
	}
}

type UnitState = { active: boolean; failed: boolean; restarts: number };

// ------------------------------------------------------------------ parsing the daemon

function blankStatus(poolId: string, generation: number, state: PoolStatus['state'], error: string | null): PoolStatus {
	return {
		poolId,
		generation,
		state,
		error,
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

const nonNegative = (value: unknown): number | null =>
	typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
const isoFromSeconds = (value: unknown): string | null => {
	const seconds = nonNegative(value);
	return seconds ? new Date(seconds * 1000).toISOString() : null;
};

/** `yoal-pool status` JSON (crates/yoal-pool/src/control.rs) → the heartbeat shape. */
export function parseDaemonStatus(stdout: string, pool: Pick<PoolDesired, 'branches'>): Partial<PoolStatus> {
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(stdout) as Record<string, unknown>;
	} catch {
		return { state: 'starting', error: 'yoal-pool status did not answer JSON' };
	}
	if (raw.ok !== true) return { state: 'starting', error: String(raw.error ?? 'yoal-pool status failed').slice(0, 500) };
	const tiers = new Map(pool.branches.map((branch) => [branch.diskId, branch.tier]));
	const branches = (Array.isArray(raw.branches) ? raw.branches : []).flatMap((value) => {
		const branch = value as Record<string, unknown>;
		const diskId = typeof branch.name === 'string' ? branch.name : '';
		const tier = tiers.get(diskId);
		if (!tier) return [];
		const drain = (branch.drain ?? null) as Record<string, unknown> | null;
		return [
			{
				diskId,
				tier,
				totalBytes: nonNegative(branch.total_bytes) ?? 0,
				freeBytes: nonNegative(branch.free_bytes) ?? 0,
				draining: branch.draining === true,
				drain:
					drain && typeof drain === 'object'
						? {
								remainingEntries: nonNegative(drain.remaining_entries) ?? 0,
								remainingBytes: nonNegative(drain.remaining_bytes) ?? 0,
								done: drain.done === true,
								blocked: (Array.isArray(drain.blocked) ? drain.blocked : []).slice(0, 20).map((why) => String(why).slice(0, 300)),
							}
						: null,
			},
		];
	});
	const mover = (raw.mover ?? null) as Record<string, unknown> | null;
	const cluster = (raw.cluster ?? null) as Record<string, unknown> | null;
	const role = typeof cluster?.role === 'string' ? cluster.role : 'single';
	return {
		state: 'running',
		error: null,
		mounted: true,
		role: (['single', 'primary', 'replica', 'fenced'] as const).find((value) => value === role) ?? null,
		epoch: cluster ? nonNegative(cluster.epoch) : null,
		passthrough: typeof raw.passthrough === 'boolean' ? raw.passthrough : null,
		openFiles: nonNegative(raw.open_files),
		trackedFiles: nonNegative(raw.tracked_files),
		branches,
		mover: mover
			? {
					promoted: nonNegative(mover.promoted) ?? 0,
					demoted: nonNegative(mover.demoted) ?? 0,
					aborted: nonNegative(mover.aborted) ?? 0,
					failed: nonNegative(mover.failed) ?? 0,
					bytes: nonNegative(mover.bytes) ?? 0,
					lastRunAt: isoFromSeconds(mover.last_run),
					lastError: typeof mover.last_error === 'string' ? mover.last_error.slice(0, 500) : null,
				}
			: null,
		replicas: (Array.isArray(cluster?.replicas) ? (cluster?.replicas as unknown[]) : []).slice(0, 8).map((value) => {
			const replica = value as Record<string, unknown>;
			return {
				nodeId: String(replica.node ?? '').slice(0, 100),
				ackedOps: nonNegative(replica.acked) ?? 0,
				behindOps: nonNegative(replica.behind_ops) ?? 0,
				durableOps: nonNegative(replica.durable),
			};
		}),
		voters: Object.entries(cluster?.voters && typeof cluster.voters === 'object' ? (cluster.voters as Record<string, unknown>) : {})
			.slice(0, 9)
			.map(([node, value]) => {
				const voter = (value ?? {}) as Record<string, unknown>;
				const lastOk = nonNegative(voter.last_ok);
				return {
					nodeId: node.slice(0, 100),
					lastOkAt: lastOk ? isoFromSeconds(lastOk) : null,
					error: typeof voter.error === 'string' ? voter.error.slice(0, 300) : null,
				};
			}),
		degraded: (Array.isArray(cluster?.degraded) ? (cluster?.degraded as unknown[]) : []).slice(0, 8).map((node) => String(node).slice(0, 100)),
		following: typeof cluster?.following === 'string' ? cluster.following.slice(0, 100) : null,
		behindOps: role === 'replica' ? nonNegative(cluster?.behind_ops) : null,
		lastHeardAt: role === 'replica' ? isoFromSeconds(cluster?.last_heard) : null,
		resync: parseResync(cluster),
	};
}

/** The replica's full-resync progress (D477): `resyncing` plus the counts, when the daemon has them. */
function parseResync(cluster: Record<string, unknown> | null): PoolStatus['resync'] {
	if (cluster?.resyncing !== true) return null;
	const resync = (cluster.resync && typeof cluster.resync === 'object' ? cluster.resync : {}) as Record<string, unknown>;
	return {
		entriesDone: nonNegative(resync.entries_done) ?? 0,
		bytesDone: nonNegative(resync.bytes_done) ?? 0,
		entriesRemaining: nonNegative(resync.entries_remaining),
		bytesRemaining: nonNegative(resync.bytes_remaining),
	};
}

function emptyBench(): Omit<PoolBenchResult, 'taskId' | 'status'> {
	return {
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

const metric = (value: unknown): number | null =>
	typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value * 100) / 100 : null;

export function parseDiskReport(stdout: string): Omit<PoolBenchResult, 'taskId' | 'status'> {
	const raw = JSON.parse(stdout) as Record<string, unknown>;
	return {
		...emptyBench(),
		direct: typeof raw.direct === 'boolean' ? raw.direct : null,
		seqWriteMBps: metric(raw.seq_write_mbps),
		seqReadMBps: metric(raw.seq_read_mbps),
		randReadIops: metric(raw.rand_read_iops),
		flushP50Ms: metric(raw.flush_p50_ms),
		flushP99Ms: metric(raw.flush_p99_ms),
	};
}

export function parseNetReport(stdout: string): Omit<PoolBenchResult, 'taskId' | 'status'> {
	const raw = JSON.parse(stdout) as Record<string, unknown>;
	return {
		...emptyBench(),
		rttP50Ms: metric(raw.rtt_p50_ms),
		rttP99Ms: metric(raw.rtt_p99_ms),
		uploadGbps: metric(raw.upload_gbps),
		downloadGbps: metric(raw.download_gbps),
	};
}

// ------------------------------------------------------------------ small helpers

/** Point a symlink at `target`; returns 1 when it changed. */
async function pointAt(link: string, target: string): Promise<number> {
	if ((await fs.readlink(link).catch(() => null)) === target) return 0;
	await fs.mkdir(dirname(link), { recursive: true, mode: 0o755 });
	await fs.rm(`${link}.new`, { force: true });
	await fs.symlink(target, `${link}.new`);
	await fs.rename(`${link}.new`, link);
	return 1;
}

/** Write `contents` only when it differs; returns 1 when the file changed, 0 otherwise. */
async function writeIfChanged(path: string, contents: string, mode: number): Promise<number> {
	const current = await fs.readFile(path, 'utf8').catch(() => null);
	if (current === contents) return 0;
	await fs.mkdir(dirname(path), { recursive: true });
	await fs.writeFile(`${path}.tmp`, contents, { mode });
	await fs.chmod(`${path}.tmp`, mode);
	await fs.rename(`${path}.tmp`, path);
	return 1;
}

async function isFile(path: string): Promise<boolean> {
	return (await fs.stat(path).catch(() => null))?.isFile() ?? false;
}

async function sha256Of(path: string): Promise<string> {
	const hasher = new Bun.CryptoHasher('sha256');
	for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
	return hasher.digest('hex');
}

function compareVersions(a: string, b: string): number {
	const left = a.split('.').map(Number);
	const right = b.split('.').map(Number);
	for (let index = 0; index < 3; index += 1) if (left[index] !== right[index]) return left[index]! - right[index]!;
	return 0;
}

async function tarList(archive: string): Promise<string[]> {
	const result = await spawnPoolRunner(['tar', '-tzf', archive], { timeoutMs: 60_000 });
	if (result.code !== 0) throw new PoolInstallError(`tar -tzf failed: ${result.stderr.trim().slice(0, 300)}`);
	return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

async function tarExtract(archive: string, dest: string): Promise<void> {
	const result = await spawnPoolRunner(['tar', '-xzf', archive, '-C', dest, '--no-same-owner', 'yoal-pool'], { timeoutMs: 60_000 });
	if (result.code !== 0) throw new PoolInstallError(`tar -xzf failed: ${result.stderr.trim().slice(0, 300)}`);
}

/** argv only, no shell; a timeout kills the process. */
export const spawnPoolRunner: PoolCommandRunner = (argv, options = {}) =>
	new Promise((resolve) => {
		const child = spawn(argv[0]!, argv.slice(1), {
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { PATH: process.env.PATH ?? '/usr/sbin:/usr/bin:/sbin:/bin', ...options.env },
		});
		let stdout = '';
		let stderr = '';
		const timer = options.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), options.timeoutMs) : null;
		child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
		child.stderr.on('data', (chunk: Buffer) => {
			stderr += chunk.toString();
			if (stderr.length > 64_000) stderr = stderr.slice(-32_000);
		});
		child.on('error', (error) => {
			if (timer) clearTimeout(timer);
			resolve({ code: 127, stdout, stderr: error.message });
		});
		child.on('close', (code, signal) => {
			if (timer) clearTimeout(timer);
			resolve({ code: code ?? (signal ? 137 : 1), stdout, stderr });
		});
	});
