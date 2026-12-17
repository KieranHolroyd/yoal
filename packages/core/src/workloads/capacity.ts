/**
 * Node capacity and reservations: what each node's slice budget holds (workloads, databases,
 * storage, brokers, AI, Kubernetes), and the placement candidates built from it.
 */
import { eq } from 'drizzle-orm';
import { nodes, workloadReplicas, workloads } from '@yoal/db';
import type { NodeCapacityView, CapacityConsumerView, CapacityOverviewView, Principal } from '@yoal/contracts';
import type { CoreContext } from '../context.ts';
import { CoreError } from '../errors.ts';
import type { PlacementCandidate } from '../placement.ts';
import { parseJson } from '../util.ts';
import { nodeDiskFreeBytes } from '../app-volumes.ts';
import type { PlacementRefusalLog } from '../placement-refusals.ts';
import { capacityConsumers, capacityFleet } from '../capacity-overview.ts';
import { ACTIVE_STATUSES } from './types.ts';
import { hostMemoryPercent } from './pure.ts';

export function capacity(ctx: CoreContext, principal: Principal): NodeCapacityView[] {
	if (!ctx.platformIam.canView(principal)) throw new CoreError('forbidden', 'Platform admin permission required.', 403);
	return capacityInternal(ctx);
}

export function capacityInternal(ctx: CoreContext): NodeCapacityView[] {
	const reserved = reservedByNode(ctx);
	const reservedCpu = reservedCpuByNode(ctx);
	const reservedDisk = ctx.appVolumes.reservedDiskByNode();
	const workloadCounts = countByNode(ctx);
	const databaseCounts = ctx.databases.countByNode();
	const storageCounts = ctx.storage.countByNode();
	const brokerCounts = ctx.brokers.countByNode();
	return ctx.db
		.select()
		.from(nodes)
		.all()
		.map((node) => {
			const stats = parseJson<Record<string, unknown> | null>(node.statsJson, null);
			const total = stats?.diskTotalBytes;
			return {
				nodeId: node.id,
				name: node.name,
				mode: node.mode,
				status: node.status,
				sliceMemoryMb: node.sliceMemoryMb,
				reservedMemoryMb: reserved.get(node.id) ?? 0,
				freeMemoryMb: node.sliceMemoryMb - (reserved.get(node.id) ?? 0),
				workloadCount:
					(workloadCounts.get(node.id) ?? 0) +
					(databaseCounts.get(node.id) ?? 0) +
					(storageCounts.get(node.id) ?? 0) +
					(brokerCounts.get(node.id) ?? 0),
				diskFreeBytes: nodeDiskFreeBytes(stats),
				diskTotalBytes:
					typeof total === 'number' && Number.isFinite(total) ? Math.max(0, Math.floor(total)) : null,
				reservedDiskBytes: reservedDisk.get(node.id) ?? 0,
				reservedCpuMillis: reservedCpu.get(node.id) ?? 0,
				// The certificate is not needed for the CPU budget, so skip its per-node lookup (O204).
				cpuBudgetMillis: ctx.nodes.view(node, null).cpuBudgetMillis ?? null,
			};
		});
}

/**
 * The read-only Capacity page (D473): each node's and the fleet's memory, disk and CPU, the
 * largest holders, and recent placement refusals. Platform viewers only.
 */
export function capacityOverview(ctx: CoreContext, refusals: PlacementRefusalLog, principal: Principal, options: { consumers?: number; perNode?: number; refusals?: number } = {}): CapacityOverviewView {
	const nodesView = capacity(ctx, principal);
	const all = capacityConsumers(ctx);
	const perNode = options.perNode ?? 5;
	const consumersByNode: Record<string, CapacityConsumerView[]> = {};
	for (const consumer of all) {
		const list = (consumersByNode[consumer.nodeId] ??= []);
		if (list.length < perNode) list.push(consumer);
	}
	return {
		nodes: nodesView,
		fleet: capacityFleet(nodesView),
		consumers: all.slice(0, options.consumers ?? 10),
		consumersByNode,
		refusals: refusals.recent(options.refusals ?? 20).map((row) => ({
			at: new Date(row.at).toISOString(),
			kind: row.kind,
			name: row.name,
			memoryMb: row.memoryMb,
			message: row.message,
			rejections: row.rejections,
		})),
	};
}

/**
 * What a workload itself reserves, per node, so a redeploy or a move is not refused for the
 * room its own running copies already hold.
 */
export function ownReservation(ctx: CoreContext, workloadId: string): Map<string, { memoryMb: number; cpuMillis: number }> {
	const own = new Map<string, { memoryMb: number; cpuMillis: number }>();
	const row = ctx.db.select().from(workloads).where(eq(workloads.id, workloadId)).get();
	if (!row || !ACTIVE_STATUSES.includes(row.status)) return own;
	const copies = ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, workloadId)).all();
	const add = (nodeId: string, memoryMb: number) => {
		const entry = own.get(nodeId) ?? { memoryMb: 0, cpuMillis: 0 };
		own.set(nodeId, { memoryMb: entry.memoryMb + memoryMb, cpuMillis: entry.cpuMillis + row.cpus * 1000 });
	};
	if (copies.length > 0) for (const copy of copies) add(copy.nodeId, Math.ceil(row.memoryMb / copies.length));
	else if (row.nodeId) add(row.nodeId, row.memoryMb);
	return own;
}

export function candidates(ctx: CoreContext, options: { excludeWorkloadId?: string } = {}): PlacementCandidate[] {
	const reserved = reservedByNode(ctx);
	const reservedDisk = ctx.appVolumes.reservedDiskByNode();
	const reservedCpu = reservedCpuByNode(ctx);
	if (options.excludeWorkloadId)
		for (const [nodeId, own] of ownReservation(ctx, options.excludeWorkloadId)) {
			reserved.set(nodeId, Math.max(0, (reserved.get(nodeId) ?? 0) - own.memoryMb));
			reservedCpu.set(nodeId, Math.max(0, (reservedCpu.get(nodeId) ?? 0) - own.cpuMillis));
		}
	// Overcommit raises the admission ceiling, never the slice's own limit on the node (D214).
	const { memoryOvercommitPercent, cpuOvercommitPercent, memoryPressurePercent } = ctx.cluster.get().scheduling;
	// Disk tiers (plus `remote`) answer the `volumeClass` / `volumeId` placement constraints (D169).
	const volumeFacts = ctx.disks.placementFacts();
	const nodeRows = ctx.db.select().from(nodes).all();
	const viewsById = new Map(ctx.nodes.views(nodeRows).map((view) => [view.id, view]));
	return nodeRows.map((node) => {
			const facts = viewsById.get(node.id)!;
			const volume = volumeFacts.get(node.id);
			return {
				id: node.id,
				name: node.name,
				mode: node.mode,
				status: node.status,
				sliceMemoryMb: Math.floor((node.sliceMemoryMb * memoryOvercommitPercent) / 100),
				reservedMemoryMb: reserved.get(node.id) ?? 0,
				diskFreeBytes: nodeDiskFreeBytes(parseJson<Record<string, unknown> | null>(node.statsJson, null)),
				reservedDiskBytes: reservedDisk.get(node.id) ?? 0,
				zone: facts.zone,
				region: facts.region,
				roles: facts.roles,
				labels: facts.derivedLabels,
				taints: facts.taints,
				maintenance: facts.maintenance?.reason ?? null,
				volumeClasses: volume?.classes ?? [],
				volumeIds: volume?.ids ?? [],
				cpuBudgetMillis:
					facts.cpuBudgetMillis == null ? facts.cpuBudgetMillis : Math.floor((facts.cpuBudgetMillis * cpuOvercommitPercent) / 100),
				reservedCpuMillis: reservedCpu.get(node.id) ?? 0,
				pressured: hostMemoryPercent(node.statsJson) >= memoryPressurePercent,
			};
		});
}

/** CPU already reserved by workloads, databases and storage instances, in millis. */
export function reservedCpuByNode(ctx: CoreContext): Map<string, number> {
	const reserved = new Map<string, number>();
	const add = (rows: Array<{ nodeId: string | null; total: number | null }>) => {
		for (const row of rows)
			if (row.nodeId) reserved.set(row.nodeId, (reserved.get(row.nodeId) ?? 0) + Math.round(row.total ?? 0));
	};
	add(
		ctx.sqlite
			.query<{ nodeId: string | null; total: number | null }, [string, string, string]>(
				`SELECT w.node_id AS nodeId, SUM(w.cpus * 1000) AS total FROM workloads w
				 JOIN projects p ON p.id = w.project_id AND p.deleted_at IS NULL
				 WHERE w.node_id IS NOT NULL AND w.status IN (?, ?, ?)
				   AND NOT EXISTS (SELECT 1 FROM workload_replicas r WHERE r.workload_id = w.id)
				 GROUP BY w.node_id`,
			)
			.all('pending', 'starting', 'running'),
	);
	// A spread workload (C4) reserves one share on each copy's own node, not all on copy 0's.
	add(
		ctx.sqlite
			.query<{ nodeId: string | null; total: number | null }, [string, string, string]>(
				 `SELECT r.node_id AS nodeId, SUM(w.cpus * 1000) AS total FROM workload_replicas r
				  JOIN workloads w ON w.id = r.workload_id
				  JOIN projects p ON p.id = w.project_id AND p.deleted_at IS NULL
				  WHERE w.status IN (?, ?, ?) GROUP BY r.node_id`,
			)
			.all('pending', 'starting', 'running'),
	);
	add(
		ctx.sqlite
			.query<{ nodeId: string | null; total: number | null }, []>(
				'SELECT node_id AS nodeId, SUM(cpus * 1000) AS total FROM databases WHERE deleted_at IS NULL GROUP BY node_id',
			)
			.all(),
	);
	add(
		ctx.sqlite
			.query<{ nodeId: string | null; total: number | null }, []>(
				'SELECT node_id AS nodeId, SUM(cpus * 1000) AS total FROM storage_instances WHERE deleted_at IS NULL GROUP BY node_id',
			)
			.all(),
	);
	return reserved;
}

export function reservedByNode(ctx: CoreContext): Map<string, number> {
	const rows = ctx.sqlite
		.query<{ nodeId: string; total: number | null }, [string, string, string]>(
			// Only live projects reserve budget: a trashed project's workload is no longer in desired
			// state, so its agent stops it and never reports it again (docs/OPERATIONS.md L5).
			`SELECT w.node_id AS nodeId, SUM(w.memory_mb) AS total FROM workloads w
			 JOIN projects p ON p.id = w.project_id AND p.deleted_at IS NULL
			 WHERE w.node_id IS NOT NULL AND w.status IN (?, ?, ?)
			   AND NOT EXISTS (SELECT 1 FROM workload_replicas r WHERE r.workload_id = w.id)
			 GROUP BY w.node_id`,
		)
		.all('pending', 'starting', 'running');
	const reserved = new Map(rows.map((row) => [row.nodeId, row.total ?? 0]));
	// A spread workload (C4) holds `memory_mb` for the whole set; each copy's share is charged
	// to the node that runs it. Charging the total to copy 0's node starved that node and left
	// the others looking empty.
	const spread = ctx.sqlite
		.query<{ nodeId: string; total: number | null }, [string, string, string]>(
			`SELECT r.node_id AS nodeId,
			        SUM(w.memory_mb * 1.0 / (SELECT COUNT(*) FROM workload_replicas c WHERE c.workload_id = w.id)) AS total
			 FROM workload_replicas r
			 JOIN workloads w ON w.id = r.workload_id
			 JOIN projects p ON p.id = w.project_id AND p.deleted_at IS NULL
			 WHERE w.status IN (?, ?, ?) GROUP BY r.node_id`,
		)
		.all('pending', 'starting', 'running');
	for (const row of spread) reserved.set(row.nodeId, (reserved.get(row.nodeId) ?? 0) + Math.ceil(row.total ?? 0));
	// Managed databases and storage share the same slice budget (D55, S1).
	for (const [nodeId, total] of ctx.databases.reservedByNode())
		reserved.set(nodeId, (reserved.get(nodeId) ?? 0) + total);
	for (const [nodeId, total] of ctx.storage.reservedByNode())
		reserved.set(nodeId, (reserved.get(nodeId) ?? 0) + total);
	for (const [nodeId, total] of ctx.brokers.reservedByNode())
		reserved.set(nodeId, (reserved.get(nodeId) ?? 0) + total);
	for (const [nodeId, total] of ctx.ai.reservedByNode())
		reserved.set(nodeId, (reserved.get(nodeId) ?? 0) + total);
	for (const [nodeId, total] of ctx.kubernetes.reservedByNode())
		reserved.set(nodeId, (reserved.get(nodeId) ?? 0) + total);
	return reserved;
}

export function countByNode(ctx: CoreContext): Map<string, number> {
	const rows = ctx.sqlite
		.query<{ nodeId: string; n: number }, []>(
			'SELECT node_id AS nodeId, COUNT(*) AS n FROM workloads WHERE node_id IS NOT NULL GROUP BY node_id',
		)
		.all();
	return new Map(rows.map((row) => [row.nodeId, row.n]));
}
