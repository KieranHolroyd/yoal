/** Heartbeat ingestion: apply an agent's actual-state report to workloads and their copies. */
import { eq } from 'drizzle-orm';
import { workloadReplicas, workloads } from '@yoal/db';
import { workloadReplicaId, type WorkloadStatus } from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import { aggregateReplicaReports } from './pure.ts';

/** Apply the agent's actual-state report from a heartbeat. */
export function applyHeartbeat(
	ctx: CoreContext,
	nodeId: string,
	reports: Array<{ id: string; status: WorkloadStatus; restarts: number }>,
	/** The desired-state version the node has converged to, when it reports one. */
	actualStateVersion?: number,
): void {
	applyReplicaReports(ctx, nodeId, reports, actualStateVersion);
	const aggregated = aggregateReplicaReports(reports);
	if (aggregated.length === 0) return;
	// One read of this node's workloads (indexed by node) instead of a lookup per reported workload (O090).
	const owned = new Map(ctx.db.select().from(workloads).where(eq(workloads.nodeId, nodeId)).all().map((row) => [row.id, row]));
	for (const report of aggregated) {
		const row = owned.get(report.id);
		if (!row) continue;
		const status: WorkloadStatus =
			report.status === 'running' && report.restarts >= 5 ? 'failed' : report.status;
		// A surge move ends here: the new copy is up, so the route follows it and the old node
		// drops its copy on the next pull.
		const arrived = status === 'running' && row.movingFromNodeId !== null;
		if (status === row.status && !arrived) continue;
		// Only a finished move changes what desired state renders (the route follows the copy).
		// The workload's own status is never rendered, so a status step or a health flap is not a
		// new version for every node; copy readiness, which the edge does render, bumps below.
		if (arrived) ctx.projects.bump(row.orgId);
		ctx.db
			.update(workloads)
			.set({
				...(arrived ? { movingFromNodeId: null } : {}),
				status,
				message: report.restarts >= 5 ? `Restart loop (${report.restarts} restarts)` : row.message,
				updatedAt: ctx.now(),
			})
			.where(eq(workloads.id, row.id))
			.run();
	}
}

/**
 * Per-copy status for spread replicas (C4): the failover controller completes a move when the
 * copy reports `running` from its new node. Only rows placed on the reporting node change.
 */
export function applyReplicaReports(
	ctx: CoreContext,
	nodeId: string,
	reports: Array<{ id: string; status: WorkloadStatus; restarts: number }>,
	actualStateVersion?: number,
): void {
	if (!featureEnabled(ctx.config, 'MULTI_NODE_REPLICAS')) return;
	const rows = ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.nodeId, nodeId)).all();
	if (rows.length === 0) return;
	const byCopy = new Map(rows.map((row) => [workloadReplicaId(row.workloadId, row.replicaIndex), row]));
	const now = ctx.now();
	for (const report of reports) {
		const row = byCopy.get(report.id);
		if (!row) continue;
		// A copy a rollout just restarted: until the node has converged to that change, its report
		// still describes the old unit, and `running` would let the rollout race ahead.
		const awaiting = row.appliedVersion !== null;
		if (awaiting && (actualStateVersion === undefined || actualStateVersion < row.appliedVersion!)) continue;
		const status = report.status === 'running' && report.restarts >= 5 ? 'failed' : report.status;
		// Up or definitely failed: either way the node has answered for the restarted copy.
		const confirmed = awaiting && (status === 'running' || status === 'failed');
		if (status === row.status && !confirmed) continue;
		ctx.db
			.update(workloadReplicas)
			.set({ status, ...(confirmed ? { appliedVersion: null } : {}), updatedAt: now })
			.where(eq(workloadReplicas.id, row.id))
			.run();
		// The edge's upstream list holds exactly the copies that are running with nothing pending
		// (desired-state/context.ts). When that flips, every ingress must re-render now, not on the
		// next unrelated change (the M1 kill-node edge bug). Any other status step is not a version.
		const wasReady = row.status === 'running' && row.appliedVersion === null;
		const isReady = status === 'running' && (confirmed || row.appliedVersion === null);
		if (wasReady !== isReady) ctx.projects.bump();
	}
}
