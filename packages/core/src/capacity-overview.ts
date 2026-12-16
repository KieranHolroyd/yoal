import type { CapacityConsumerView, CapacityOverviewView, NodeCapacityView } from '@yoal/contracts';
import type { CoreContext } from './context.ts';

/** Statuses that hold a reservation, matching each service's `reservedByNode` (D42, D55). */
const LIVE = ['pending', 'starting', 'running'] as const;

/**
 * Everything that holds memory on a node, biggest first (D473). The same rows the per-node
 * reservation sums count: apps (a spread app's share per copy), databases and their read
 * replicas, storage, brokers; AI models and Kubernetes clusters appear as one total per node.
 * Read-only on existing data.
 */
export function capacityConsumers(ctx: CoreContext): CapacityConsumerView[] {
	const out: CapacityConsumerView[] = [];
	const apps = ctx.sqlite
		.query<{ nodeId: string; name: string; memoryMb: number; cpus: number }, [string, string, string]>(
			`SELECT w.node_id AS nodeId, p.name AS name, w.memory_mb AS memoryMb, w.cpus AS cpus FROM workloads w
			 JOIN projects p ON p.id = w.project_id AND p.deleted_at IS NULL
			 WHERE w.node_id IS NOT NULL AND w.status IN (?, ?, ?)
			   AND NOT EXISTS (SELECT 1 FROM workload_replicas r WHERE r.workload_id = w.id)`,
		)
		.all(...LIVE);
	for (const row of apps) out.push({ kind: 'app', name: row.name, nodeId: row.nodeId, memoryMb: row.memoryMb, cpuMillis: row.cpus * 1000 });
	const spread = ctx.sqlite
		.query<{ nodeId: string; name: string; share: number; cpus: number }, [string, string, string]>(
			`SELECT r.node_id AS nodeId, p.name AS name,
			        w.memory_mb * 1.0 / (SELECT COUNT(*) FROM workload_replicas c WHERE c.workload_id = w.id) AS share,
			        w.cpus AS cpus
			 FROM workload_replicas r
			 JOIN workloads w ON w.id = r.workload_id
			 JOIN projects p ON p.id = w.project_id AND p.deleted_at IS NULL
			 WHERE w.status IN (?, ?, ?)`,
		)
		.all(...LIVE);
	for (const row of spread)
		out.push({ kind: 'app', name: row.name, nodeId: row.nodeId, memoryMb: Math.ceil(row.share), cpuMillis: row.cpus * 1000 });
	const named = (table: 'databases' | 'storage_instances' | 'brokers', kind: CapacityConsumerView['kind']) => {
		for (const row of ctx.sqlite
			.query<{ nodeId: string; name: string; memoryMb: number }, [string, string, string]>(
				`SELECT node_id AS nodeId, name, memory_mb AS memoryMb FROM ${table}
				 WHERE deleted_at IS NULL AND status IN (?, ?, ?)`,
			)
			.all(...LIVE))
			out.push({ kind, name: row.name, nodeId: row.nodeId, memoryMb: row.memoryMb, cpuMillis: null });
	};
	named('databases', 'database');
	named('storage_instances', 'storage');
	named('brokers', 'broker');
	for (const row of ctx.sqlite
		.query<{ nodeId: string; name: string; memoryMb: number }, []>(
			`SELECT r.node_id AS nodeId, d.name AS name, d.memory_mb AS memoryMb FROM database_replicas r
			 JOIN databases d ON d.id = r.database_id
			 WHERE r.removing_at IS NULL AND d.deleted_at IS NULL`,
		)
		.all())
		out.push({ kind: 'database replica', name: row.name, nodeId: row.nodeId, memoryMb: row.memoryMb, cpuMillis: null });
	for (const [nodeId, memoryMb] of ctx.ai.reservedByNode())
		out.push({ kind: 'AI models', name: 'AI models', nodeId, memoryMb, cpuMillis: null });
	for (const [nodeId, memoryMb] of ctx.kubernetes.reservedByNode())
		out.push({ kind: 'Kubernetes', name: 'Kubernetes clusters', nodeId, memoryMb, cpuMillis: null });
	return out
		.filter((row) => row.memoryMb > 0)
		.sort((a, b) => b.memoryMb - a.memoryMb || a.name.localeCompare(b.name));
}

/** Fleet totals over every node's capacity row; unknown disks and CPU budgets count as zero. */
export function capacityFleet(nodes: NodeCapacityView[]): CapacityOverviewView['fleet'] {
	const sum = (pick: (node: NodeCapacityView) => number | null | undefined) =>
		nodes.reduce((total, node) => total + Math.max(0, pick(node) ?? 0), 0);
	const memoryMb = sum((node) => node.sliceMemoryMb);
	const reservedMemoryMb = sum((node) => node.reservedMemoryMb);
	return {
		memoryMb,
		reservedMemoryMb,
		freeMemoryMb: Math.max(0, memoryMb - reservedMemoryMb),
		diskTotalBytes: sum((node) => node.diskTotalBytes),
		diskFreeBytes: sum((node) => node.diskFreeBytes),
		cpuBudgetMillis: sum((node) => node.cpuBudgetMillis),
		reservedCpuMillis: sum((node) => node.reservedCpuMillis),
	};
}
