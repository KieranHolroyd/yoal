import { UsageError } from './errors.ts';
import { formatBytes, formatTime, renderTable } from './output.ts';

/**
 * Disk pools (docs/POOLFS.md §7): the shapes `/api/v1/platform/storage/pools` returns, mirrored
 * from `@yoal/contracts` (pool.ts). Keep in sync; the server validates every input.
 */

export type PoolRole = 'primary' | 'replica' | 'witness';
export type PoolMode = 'sync' | 'async';
export type PoolNetwork = 'overlay' | 'private';

export interface PoolDrainView {
	remainingEntries: number;
	remainingBytes: number;
	done: boolean;
	blocked: string[];
}

export interface PoolMemberView {
	nodeId: string;
	nodeName: string;
	role: PoolRole;
	mode: PoolMode;
	network: PoolNetwork;
	address: string | null;
	disks: Array<{
		id: string;
		name: string;
		tier: 'fast' | 'bulk';
		totalBytes: number | null;
		freeBytes: number | null;
		draining: boolean;
		drain: PoolDrainView | null;
	}>;
	status: {
		state: string;
		error: string | null;
		role: string | null;
		epoch: number | null;
		behindOps: number | null;
		lastHeardAt: string | null;
		replicas: Array<{ nodeId: string; ackedOps: number; behindOps: number; durableOps: number | null }>;
		degraded: string[];
		/** Absent from older control planes. */
		resync?: { entriesDone: number; bytesDone: number; entriesRemaining: number | null; bytesRemaining: number | null } | null;
	} | null;
	statusAt: string | null;
	acting: boolean;
}

export interface PoolView {
	id: string;
	name: string;
	tier: 'fast' | 'bulk';
	state: string;
	message: string | null;
	mountPath: string;
	version: string;
	upgradeTo: string | null;
	minFreeGb: number;
	members: PoolMemberView[];
	diskId: string | null;
	diskNodeId: string | null;
	externalWitness: { name: string; host: string; address: string; lastOkAt: string | null; error: string | null } | null;
	failover: { fromNodeId: string; fromNodeName: string; toNodeId: string; toNodeName: string; automatic: boolean } | null;
	benches: Array<{
		id: string;
		kind: 'disk' | 'net';
		status: string;
		result: Record<string, number | boolean | string | null> | null;
		error: string | null;
		createdAt: string;
	}>;
}

export interface PoolOverview {
	enabled: boolean;
	pools: PoolView[];
	candidates: Array<{
		nodeId: string;
		nodeName: string;
		capable: boolean;
		privateNetwork: string | null;
		disks: Array<{ id: string; name: string; tier: 'fast' | 'bulk'; sizeBytes: number | null; freeBytes: number | null }>;
	}>;
}

export interface PoolMemberInput {
	nodeId: string;
	role: PoolRole;
	mode?: PoolMode;
	network?: PoolNetwork;
	diskIds: string[];
}

export interface PoolWitnessSetup {
	name: string;
	listen: string;
	version: string;
	downloads: Array<{ arch: string; url: string }>;
	token: string;
	unit: string;
	script: string;
}

export interface PoolMoveReport {
	from: string;
	to: string;
	databases: string[];
	storage: string[];
	queues: string[];
	volumes: string[];
	workloads: number;
	skipped: string[];
}

/** Find a pool by name or id. */
export function findPool(overview: PoolOverview, ref: string): PoolView {
	const pool = overview.pools.find((item) => item.id === ref || item.name === ref);
	if (!pool) throw new UsageError(`No disk pool "${ref}". List them with \`yoal disk-pool list\`.`);
	return pool;
}

/** A node by name or id: a pool member, or any node that could join. */
export function resolveNode(overview: PoolOverview, ref: string): { id: string; name: string } {
	const node =
		overview.candidates.find((item) => item.nodeId === ref || item.nodeName === ref) ??
		overview.pools.flatMap((pool) => pool.members).find((member) => member.nodeId === ref || member.nodeName === ref);
	if (!node) throw new UsageError(`No node "${ref}".`);
	return { id: node.nodeId, name: node.nodeName };
}

/** Disks by name or id on one node, from what could join plus what the pool already has. */
export function resolveDisks(overview: PoolOverview, nodeId: string, refs: string[], pool?: PoolView): string[] {
	const known = [
		...(overview.candidates.find((item) => item.nodeId === nodeId)?.disks ?? []),
		...(pool?.members.find((member) => member.nodeId === nodeId)?.disks ?? []),
	];
	return refs.map((ref) => {
		const disk = known.find((item) => item.id === ref || item.name === ref);
		if (!disk) throw new UsageError(`No disk "${ref}" on that node that can join a pool (it must be ready, local and in no other pool).`);
		return disk.id;
	});
}

/**
 * `node:disk[,disk…]` plus optional `:sync|async` and `:private|overlay`, e.g.
 * `nas:nvme0,hdd1` or `edge:ssd:sync:private`.
 */
export function parseMemberSpec(spec: string, role: PoolRole): { node: string; disks: string[]; mode?: PoolMode; network?: PoolNetwork } {
	const parts = spec.split(':');
	const node = parts.shift()?.trim();
	if (!node) throw new UsageError(`"${spec}": name the node, e.g. nas:nvme0,hdd1.`);
	const disks = role === 'witness' ? [] : (parts.shift() ?? '').split(',').map((item) => item.trim()).filter(Boolean);
	if (role !== 'witness' && disks.length === 0) throw new UsageError(`"${spec}": name at least one disk, e.g. ${node}:nvme0.`);
	const out: { node: string; disks: string[]; mode?: PoolMode; network?: PoolNetwork } = { node, disks };
	for (const part of parts) {
		if (part === 'sync' || part === 'async') {
			if (role !== 'replica') throw new UsageError(`"${spec}": only replicas take sync or async.`);
			out.mode = part;
		} else if (part === 'private' || part === 'overlay') out.network = part;
		else throw new UsageError(`"${spec}": "${part}" is not sync, async, private or overlay.`);
	}
	return out;
}

/** `name@ip`, e.g. `pi@192.168.1.9`. */
export function parseExternalWitness(spec: string): { name: string; host: string } {
	const at = spec.lastIndexOf('@');
	if (at <= 0 || at === spec.length - 1) throw new UsageError(`"${spec}": use name@ip, e.g. pi@192.168.1.9.`);
	return { name: spec.slice(0, at), host: spec.slice(at + 1).replace(/^\[|\]$/g, '') };
}

/** The membership as the API takes it, keeping draining disks out (they keep draining). */
export function membersInput(pool: PoolView): PoolMemberInput[] {
	return pool.members.map((member) => ({
		nodeId: member.nodeId,
		role: member.role,
		mode: member.mode,
		network: member.network,
		diskIds: member.disks.filter((disk) => !disk.draining).map((disk) => disk.id),
	}));
}

export function poolTable(pools: PoolView[]): string {
	return renderTable(
		['NAME', 'STATE', 'TIER', 'MEMBERS', 'DISKS', 'MOUNT', 'VERSION'],
		pools.map((pool) => [
			pool.name,
			pool.failover ? `${pool.state} (failover)` : pool.state,
			pool.tier,
			pool.members.map((member) => `${member.nodeName}${member.role === 'primary' ? '*' : member.role === 'witness' ? '(w)' : ''}`).join(' ') +
				(pool.externalWitness ? ` ${pool.externalWitness.name}(w)` : ''),
			String(pool.members.reduce((sum, member) => sum + member.disks.length, 0)),
			pool.mountPath,
			pool.upgradeTo ? `${pool.version} → ${pool.upgradeTo}` : pool.version,
		]),
	);
}

export function poolDetails(pool: PoolView): string {
	const lines = [
		`Pool       ${pool.name} (${pool.id})`,
		`State      ${pool.state}${pool.message ? ` — ${pool.message}` : ''}`,
		`Mount      ${pool.mountPath} (counts as a ${pool.tier} disk)`,
		`Version    ${pool.version}${pool.upgradeTo ? ` (update to ${pool.upgradeTo} with \`yoal disk-pool upgrade ${pool.name}\`)` : ''}`,
	];
	if (pool.failover)
		lines.push(
			`Failover   ${pool.failover.toNodeName} holds the lease; what is stored on the pool still runs on ${pool.failover.fromNodeName}.`,
			`           ${pool.failover.automatic ? 'The failover controller moves it.' : `Move it: yoal disk-pool follow ${pool.name}`}`,
		);
	for (const member of pool.members) {
		const status = member.status;
		const head = `${member.nodeName} — ${member.role}${member.role === 'replica' ? ` (${member.mode})` : ''}, ${member.network}${member.address ? ` ${member.address}` : ''}${member.acting ? ', holds the lease' : ''}`;
		lines.push('', head);
		if (status) {
			const bits = [status.state, status.role && `daemon: ${status.role}`, status.epoch !== null && `epoch ${status.epoch}`].filter(Boolean);
			if (status.behindOps !== null) bits.push(`${status.behindOps} ops behind`);
			if (status.resync)
				bits.push(
					`rebuilding from primary${status.resync.entriesRemaining !== null ? ` (${status.resync.entriesRemaining} entries, ${formatBytes(status.resync.bytesRemaining ?? 0)} left)` : ''}`,
				);
			lines.push(`  ${bits.join(', ')}${member.statusAt ? ` (reported ${formatTime(member.statusAt)})` : ''}`);
			if (status.error) lines.push(`  error: ${status.error}`);
			for (const replica of status.replicas)
				lines.push(`  replica ${replica.nodeId}: acked ${replica.ackedOps}${replica.durableOps !== null ? `, on disk ${replica.durableOps}` : ''}, ${replica.behindOps} behind`);
		} else lines.push('  no report yet');
		for (const disk of member.disks) {
			const fill = disk.totalBytes ? `${formatBytes(disk.totalBytes - (disk.freeBytes ?? 0))} of ${formatBytes(disk.totalBytes)}` : 'size unknown';
			let drain = '';
			if (disk.draining)
				drain = disk.drain
					? disk.drain.done
						? ' — drained, leaving the pool'
						: ` — draining: ${disk.drain.remainingEntries} entries (${formatBytes(disk.drain.remainingBytes)}) left${disk.drain.blocked.length ? `; ${disk.drain.blocked.slice(0, 3).join('; ')}` : ''}`
					: ' — draining';
			lines.push(`  disk ${disk.name} (${disk.tier}): ${fill}${drain}`);
		}
	}
	if (pool.externalWitness) {
		const w = pool.externalWitness;
		lines.push(
			'',
			`${w.name} — external witness, ${w.address}: ${w.lastOkAt ? `last answered ${formatTime(w.lastOkAt)}` : 'not heard from yet'}${w.error ? ` (${w.error})` : ''}`,
		);
	}
	const bench = pool.benches[0];
	if (bench) lines.push('', `Last speed test: ${bench.kind}, ${bench.status}${bench.error ? ` — ${bench.error}` : ''} (${formatTime(bench.createdAt)})`);
	return lines.join('\n');
}

export function moveSummary(report: PoolMoveReport): string {
	const parts = [
		...report.databases.map((name) => `database ${name}`),
		...report.storage.map((name) => `object storage ${name}`),
		...report.queues.map((name) => `queue ${name}`),
		...(report.volumes.length ? [`${report.volumes.length} app volume(s)`] : []),
		...(report.workloads ? [`${report.workloads} app copy(ies)`] : []),
	];
	const moved = parts.length ? parts.join(', ') : 'nothing was stored on it';
	return `Moved the pool's disk and ${moved}.${report.skipped.length ? `\nNot moved: ${report.skipped.join('; ')}.` : ''}`;
}
