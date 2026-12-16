/**
 * A workload's copies (`workload_replicas` rows): where they run, which release each still runs,
 * writing a placement plan, and keeping service endpoints in step.
 */
import { eq } from 'drizzle-orm';
import { deployments, workloadReplicas, workloads } from '@yoal/db';
import { workloadSpecSchema, type WorkloadSpec, type WorkloadReplica } from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import { parseJson, newId } from '../util.ts';
import type { WorkloadRow, ReplicaRow } from './types.ts';
import { withEngineCommand } from './pure.ts';

/**
 * Make the copy rows match a plan: a copy whose node is unchanged is left exactly as it is,
 * one that moved or is new starts `pending`, and one the plan dropped is deleted.
 */
export function writeCopies(
	ctx: CoreContext,
	workloadId: string,
	projectId: string,
	prior: ReplicaRow[],
	assignments: WorkloadReplica[],
	now: number,
): { kept: ReplicaRow[]; added: ReplicaRow[]; removed: ReplicaRow[] } {
	const kept: ReplicaRow[] = [];
	const added: ReplicaRow[] = [];
	const wanted = new Set(assignments.map((copy) => copy.index));
	const removed = prior.filter((row) => !wanted.has(row.replicaIndex));
	for (const row of removed) ctx.db.delete(workloadReplicas).where(eq(workloadReplicas.id, row.id)).run();
	for (const copy of assignments) {
		const row = prior.find((entry) => entry.replicaIndex === copy.index);
		if (row && row.nodeId === copy.nodeId) {
			kept.push(row);
			continue;
		}
		const values = {
			nodeId: copy.nodeId,
			status: 'pending' as const,
			placementReason: copy.reason,
			deploymentId: null,
			appliedVersion: null,
			updatedAt: now,
		};
		if (row) {
			ctx.db.update(workloadReplicas).set(values).where(eq(workloadReplicas.id, row.id)).run();
			added.push({ ...row, ...values });
		} else {
			const fresh = { id: newId('wrl_'), workloadId, projectId, replicaIndex: copy.index, createdAt: now, rolledAt: null, ...values };
			ctx.db.insert(workloadReplicas).values(fresh).run();
			added.push(fresh);
		}
	}
	return { kept, added, removed };
}

/** Where a workload's copies are now: its rows, or its one node when it has none. */
/** The nodes a workload's copies hold now, by id; empty when it is gone. */
export function copyPlacementsById(ctx: CoreContext, workloadId: string): string[] {
	const row = ctx.db.select().from(workloads).where(eq(workloads.id, workloadId)).get();
	return row ? copyPlacements(ctx, row).map((copy) => copy.nodeId) : [];
}

export function copyPlacements(ctx: CoreContext, workload: WorkloadRow): Array<{ index: number; nodeId: string }> {
	const rows = ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).all();
	if (rows.length > 0) return rows.map((row) => ({ index: row.replicaIndex, nodeId: row.nodeId }));
	if (!workload.nodeId) return [];
	// Without rows every copy shares the workload's node: one copy, or an older same-node set
	// (D90) whose copies should stay put when the app is next scaled or deployed.
	const replicas = workloadSpecSchema.safeParse(parseJson<unknown>(workload.specJson, null)).data?.replicas ?? 1;
	return Array.from({ length: Math.max(1, replicas) }, (_, index) => ({ index, nodeId: workload.nodeId! }));
}

/** A deployment a copy can still run: active, with its release and the spec it was made with. */
export function copyRelease(ctx: CoreContext, deploymentId: string | null): { deployment: typeof deployments.$inferSelect; spec: WorkloadSpec } | null {
	if (!deploymentId) return null;
	const deployment = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
	if (!deployment || deployment.status !== 'active' || !deployment.workloadJson) return null;
	const parsed = workloadSpecSchema.safeParse(parseJson<unknown>(deployment.workloadJson, null));
	return parsed.success ? { deployment, spec: withEngineCommand(parsed.data) } : null;
}

/**
 * Keep each node's loopback service endpoints in step with the copies it holds: every node
 * that now runs the project gets its endpoints, every node that stopped has them freed (C2).
 */
export function reconcileEndpoints(ctx: CoreContext, projectId: string, nodesBefore: Iterable<string>): void {
	if (!featureEnabled(ctx.config, 'SERVICE_ENDPOINTS')) return;
	const workload = ctx.db.select().from(workloads).where(eq(workloads.projectId, projectId)).get();
	const now = new Set(workload ? copyPlacements(ctx, workload).map((copy) => copy.nodeId) : []);
	if (workload?.movingFromNodeId) now.add(workload.movingFromNodeId);
	for (const nodeId of now) ctx.endpoints.reconcile(projectId, nodeId);
	for (const nodeId of nodesBefore) if (!now.has(nodeId)) ctx.endpoints.reconcile(null, nodeId);
}

/**
 * Whether a release command still holds this workload's new deployment back (HA-PLAN H25,
 * I16). Only a spec written while `RELEASE_PHASE` was on can carry `release`; with the flag off
 * the leftover is inert, exactly as the capability gate treats it.
 */
export function awaitingRelease(ctx: CoreContext, workload: WorkloadRow, spec: WorkloadSpec): boolean {
	if (!featureEnabled(ctx.config, 'RELEASE_PHASE') || !spec.release) return false;
	// Gate on the attempt, not on the mere presence of `release`: saving the command on a live
	// app creates no run, and `none` means there is nothing to wait for (H25).
	const state = ctx.releaseCommands.gate(workload.deploymentId).state;
	return state === 'pending' || state === 'failed';
}
