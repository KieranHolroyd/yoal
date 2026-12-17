/**
 * Moves and rescheduling (CLUSTERING §8, §3.10): what the failover controller may re-place, why a
 * copy cannot move, planning and applying a move, and the rebalance snapshot.
 */
import { and, eq, isNull } from 'drizzle-orm';
import { deployments, nodes, projects, workloadReplicas, workloads } from '@yoal/db';
import { RUN_LEASES_CAPABILITY, resolvedSpread, DEFAULT_REGION, type WorkloadSpec } from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import { NotFoundError } from '../errors.ts';
import { resolvePlacement, schedulingBlocker } from '../placement.ts';
import { planReplicas } from '../replicas.ts';
import type { BalanceNode, BalanceUnit } from '../rebalance.ts';
import { effectiveRuntime } from '../runtime-tier.ts';
import type { ProjectRow } from '../projects.ts';
import {
	ACTIVE_STATUSES,
	RUN_LEASE_MARGIN_SECONDS,
	type WorkloadRow,
	type ReplicaCopy,
	type MoveReason,
} from './types.ts';
import { reservedMemoryMb, placementSpecFor } from './pure.ts';
import { attachmentNode, hasAttachments, gatewayCrossNode } from './attachments.ts';
import { effectiveSpread, replicaCandidates } from './candidates.ts';
import { candidates as nodeCandidates } from './capacity.ts';
import { reconcileEndpoints } from './copies.ts';
import { nodeHasCapability, edgeNodeId, nearNodeIds, canHost } from './nodes.ts';
import { specOf, requireProject } from './spec.ts';

/**
 * Everything the failover controller may re-place (docs/CLUSTERING.md §8.3, §3.10): each copy
 * of a spread set, and each single-copy workload once the fleet has somewhere else to put it.
 * A one-node install returns no single copies, so draining its only node stays what it was.
 */
export function replicaCopies(ctx: CoreContext): ReplicaCopy[] {
	const copies: ReplicaCopy[] = [];
	const spreadWorkloads = new Set<string>();
	if (featureEnabled(ctx.config, 'MULTI_NODE_REPLICAS')) {
		const rows = ctx.db
			.select({ replica: workloadReplicas, workload: workloads, project: projects })
			.from(workloadReplicas)
			.innerJoin(workloads, eq(workloads.id, workloadReplicas.workloadId))
			.innerJoin(projects, eq(projects.id, workloadReplicas.projectId))
			.all();
		for (const { replica, workload, project } of rows) {
			spreadWorkloads.add(replica.workloadId);
			copies.push({
				id: replica.id,
				workloadId: replica.workloadId,
				projectId: replica.projectId,
				orgId: project.orgId,
				projectSlug: project.slug,
				nodeId: replica.nodeId,
				replicaIndex: replica.replicaIndex,
				status: replica.status,
				ingress: specOf(ctx, project as ProjectRow, workload).ingress === 'none' ? 'none' : 'http',
				updatedAt: replica.updatedAt,
			});
		}
	}
	if (!featureEnabled(ctx.config, 'WORKLOAD_MOVES')) return copies;
	const computeNodes = nodeCandidates(ctx).filter((candidate) => candidate.roles?.includes('compute') ?? true);
	if (computeNodes.length < 2) return copies;
	const failoverSingles = ctx.cluster.get().scheduling.failoverSingleCopies;
	const singles = ctx.db
		.select({ workload: workloads, project: projects })
		.from(workloads)
		.innerJoin(projects, eq(projects.id, workloads.projectId))
		.innerJoin(deployments, eq(deployments.id, workloads.deploymentId))
		.where(and(isNull(projects.deletedAt), eq(deployments.status, 'active')))
		.all();
	for (const { workload, project } of singles) {
		if (!workload.nodeId || spreadWorkloads.has(workload.id)) continue;
		const singleSpec = specOf(ctx, project as ProjectRow, workload);
		const ingress = singleSpec.ingress === 'none' ? 'none' : 'http';
		copies.push({
			id: workload.id,
			workloadId: workload.id,
			projectId: workload.projectId,
			orgId: project.orgId,
			projectSlug: project.slug,
			nodeId: workload.nodeId,
			replicaIndex: 0,
			status: workload.status,
			ingress,
			updatedAt: workload.updatedAt,
			single: true,
			// A worker may be started elsewhere only when its node is bound to stop it first.
			autoFailover: failoverSingles && (ingress === 'http' || runLeaseSeconds(ctx, project as ProjectRow, workload, singleSpec) !== null),
		});
	}
	return copies;
}

/**
 * Why a single-copy workload cannot leave its node, or null when it can. Every reason is data
 * or an address that lives on that node; nothing here is a preference.
 */
export function moveBlocker(
	ctx: CoreContext,
	project: ProjectRow,
	workload: WorkloadRow,
	spec: WorkloadSpec = specOf(ctx, project, workload),
	/** A move that carries the app volumes along (SCALING §7) asks about everything else. */
	options: { ignoreVolumes?: boolean } = {},
): string | null {
	if (project.placement !== 'auto')
		return project.placement === 'edge'
			? 'its placement pins it to the edge'
			: 'its placement pins it to this node; set the placement to auto to let it move';
	if (placementSpecFor(project)?.node) return 'its placement constraints name one node';
	if (ctx.relocations.isRelocating(project.id)) return 'it is already moving to another node with its data';
	if (ctx.moves.quiescedProjectIds().has(project.id)) return 'it is stopped while its database moves';
	if (spec.data) return 'it keeps a persistent data directory on this node';
	if (!options.ignoreVolumes && ctx.appVolumes.mountsForWorkload(workload.id).length > 0)
		return 'its app volumes live on this node';
	if (spec.runtime === 'compose') return 'a compose stack keeps its volumes and ports on this node';
	const crossNode =
		featureEnabled(ctx.config, 'SERVICE_ENDPOINTS') && (spec.runtime === 'process' || gatewayCrossNode(ctx, project, spec));
	if (crossNode) {
		if (gatewayCrossNode(ctx, project, spec) && spec.runtime === 'container') {
			if (ctx.storage.requiredNode(project.id)) return 'its private storage lives on that node';
			if (ctx.brokers.requiredNode(project.id)) return 'its message broker is only reachable on this node (D111)';
			return null;
		}
		if (ctx.brokers.requiredNode(project.id)) return 'its message broker is only reachable on this node (D111)';
		return null;
	}
	try {
		if (attachmentNode(ctx, project.id)) return 'it runs next to its attached database, storage or broker (D56)';
	} catch {
		return 'its attachments live on different nodes';
	}
	return null;
}

/**
 * The run lease a single-copy worker carries, in seconds, or null when it has none (§8.4). A
 * lease is what lets a lone worker be started on another node after its own went silent: the
 * node stops it by itself once it has been out of contact for the TTL, and the fleet only
 * restarts it after the failover grace, which must leave that node time to do so. It is opt-in
 * (`scheduling.workerRunLeases`), because the same rule stops the worker when the control plane
 * itself is unreachable for that long.
 */
export function runLeaseSeconds(ctx: CoreContext, project: ProjectRow, workload: WorkloadRow, spec: WorkloadSpec): number | null {
	const config = ctx.cluster.get();
	if (!config.scheduling.workerRunLeases || !config.failover.enabled || !config.scheduling.failoverSingleCopies) return null;
	if (!featureEnabled(ctx.config, 'WORKLOAD_MOVES')) return null;
	if (spec.ingress !== 'none' || spec.replicas !== 1 || spec.runner || !workload.nodeId) return null;
	const ttl = config.scheduling.runLeaseSeconds;
	// The node must have surely stopped it before the fleet starts another.
	if (config.replicas.failoverGraceSeconds < ttl + RUN_LEASE_MARGIN_SECONDS) return null;
	if (!nodeHasCapability(ctx, workload.nodeId, RUN_LEASES_CAPABILITY)) return null;
	// A worker that cannot move gains nothing from a lease and would only be stopped by it.
	if (moveBlocker(ctx, project, workload, spec)) return null;
	// Roles come from the node row alone, so the certificate lookup `view` would otherwise do per node is skipped.
	const computeNodes = ctx.db.select().from(nodes).all().filter((node) => ctx.nodes.view(node, null).roles.includes('compute'));
	return computeNodes.length >= 2 ? ttl : null;
}

/**
 * Admission for moving one copy (§8.2 steps 1–4): an online compute node with room, not one
 * that already holds a copy of this workload (nor its zone under `spread: zone`), and not in
 * `exclude` (the controller's flapping and rate-limit filter). `to` asks for one node. Writes
 * nothing. The id is a `workload_replicas` row or, for a single copy, the workload itself.
 */
export function planReplicaMove(
	ctx: CoreContext,
	copyId: string,
	exclude: ReadonlySet<string> = new Set(),
	to?: string,
	options: { ignoreVolumes?: boolean } = {},
): { ok: true; nodeId: string; nodeName: string } | { ok: false; message: string } {
	const row = ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.id, copyId)).get();
	if (!row) {
		const single = ctx.db.select().from(workloads).where(eq(workloads.id, copyId)).get();
		return single ? planSingleMove(ctx, single, exclude, to, options) : { ok: false, message: 'The copy no longer exists.' };
	}
	const workload = ctx.db.select().from(workloads).where(eq(workloads.id, row.workloadId)).get();
	if (!workload) return { ok: false, message: 'The workload no longer exists.' };
	const project = requireProject(ctx, workload.projectId);
	const spec = specOf(ctx, project, workload);
	const siblings = ctx.db
		.select()
		.from(workloadReplicas)
		.where(eq(workloadReplicas.workloadId, row.workloadId))
		.all()
		.filter((other) => other.id !== row.id);
	const all = nodeCandidates(ctx, { excludeWorkloadId: workload.id });
	const zoneOf = new Map(all.map((candidate) => [candidate.id, candidate.zone ?? 'default']));
	const spread = effectiveSpread(ctx, resolvedSpread(spec.placement, placementSpecFor(project), ctx.cluster.get().replicas.spread));
	const keptNodes = new Set(siblings.map((other) => other.nodeId));
	const keptZones = new Set(siblings.map((other) => zoneOf.get(other.nodeId) ?? 'default'));
	const regionOfNode = new Map(all.map((candidate) => [candidate.id, candidate.region ?? DEFAULT_REGION]));
	const keptRegions = new Set(siblings.map((other) => regionOfNode.get(other.nodeId) ?? DEFAULT_REGION));
	// The siblings still hold their own shares; only this copy's room was given back above.
	const share = Math.ceil(workload.memoryMb / Math.max(1, siblings.length + 1));
	for (const candidate of all) if (keptNodes.has(candidate.id)) candidate.reservedMemoryMb += share;
	const candidates = replicaCandidates(
		ctx,
		all
			.filter((candidate) => candidate.id !== row.nodeId && !exclude.has(candidate.id))
			.filter((candidate) => to === undefined || candidate.id === to)
			.filter((candidate) => !keptNodes.has(candidate.id))
			.filter((candidate) => spread !== 'zone' || !keptZones.has(candidate.zone ?? 'default'))
			.filter((candidate) => spread !== 'region' || !keptRegions.has(candidate.region ?? DEFAULT_REGION))
			.filter((candidate) => schedulingBlocker(candidate, placementSpecFor(project)?.tolerations) === null)
			.filter((candidate) => canHost(ctx, candidate.id, spec, workload.projectId)),
	);
	if (candidates.length === 0)
		return { ok: false, message: 'placement_blocked: no other online node can take this copy.' };
	const planned = planReplicas({
		regions: featureEnabled(ctx.config, 'REGIONS'),
		count: 1,
		memoryMb: spec.memoryMb,
		cpuMillis: Math.round((spec.cpus ?? 1) * 1000),
		spread,
		strategy: ctx.cluster.get().scheduling.strategy,
		candidates,
	});
	if (!planned.ok) return { ok: false, message: `placement_blocked: ${planned.message}` };
	const target = planned.plan.assignments[0]!;
	return { ok: true, nodeId: target.nodeId, nodeName: candidates.find((c) => c.id === target.nodeId)?.name ?? target.nodeId };
}

export function planSingleMove(
	ctx: CoreContext,
	workload: WorkloadRow,
	exclude: ReadonlySet<string>,
	to?: string,
	options: { ignoreVolumes?: boolean } = {},
): { ok: true; nodeId: string; nodeName: string } | { ok: false; message: string } {
	if (!workload.nodeId) return { ok: false, message: 'The workload has not been placed yet.' };
	const project = requireProject(ctx, workload.projectId);
	const spec = specOf(ctx, project, workload);
	const blocker = moveBlocker(ctx, project, workload, spec, options);
	if (blocker) return { ok: false, message: `placement_blocked: ${project.slug} cannot move because ${blocker}.` };
	const candidates = nodeCandidates(ctx, { excludeWorkloadId: workload.id }).filter(
		(candidate) =>
			candidate.id !== workload.nodeId && !exclude.has(candidate.id) && canHost(ctx, candidate.id, spec, workload.projectId),
	);
	if (candidates.length === 0)
		return { ok: false, message: 'placement_blocked: no other online node can take this workload.' };
	const placementSpec = placementSpecFor(project);
	const decision = resolvePlacement({
		runtime: effectiveRuntime(project),
		requested: to ?? 'auto',
		memoryMb: reservedMemoryMb(spec),
		cpuMillis: (spec.cpus ?? 1) * 1000 * (spec.replicas ?? 1),
		edgeNodeId: edgeNodeId(ctx),
		candidates,
		spec: placementSpec,
		nearNodeIds: placementSpec?.near ? nearNodeIds(ctx, placementSpec.near) : undefined,
		strategy: ctx.cluster.get().scheduling.strategy,
	});
	if (!decision.ok) return { ok: false, message: `placement_blocked: ${decision.message}` };
	return {
		ok: true,
		nodeId: decision.nodeId,
		nodeName: candidates.find((candidate) => candidate.id === decision.nodeId)?.name ?? decision.nodeId,
	};
}

/**
 * Re-place one copy (§8.3 step 6): the row keeps its index, records why it moved and goes
 * `pending` until the new node reports it. Desired state for both nodes and the ingress
 * upstreams follow from the bump. The caller (the failover controller) holds the lease.
 */
export function moveReplica(ctx: CoreContext, copyId: string, nodeId: string, reason: MoveReason): void {
	const row = ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.id, copyId)).get();
	if (!row) {
		const single = ctx.db.select().from(workloads).where(eq(workloads.id, copyId)).get();
		if (!single) throw new NotFoundError('Workload replica');
		moveSingle(ctx, single, nodeId, reason);
		return;
	}
	const workload = ctx.db.select().from(workloads).where(eq(workloads.id, row.workloadId)).get();
	if (!workload) throw new NotFoundError('Workload');
	const now = ctx.now();
	ctx.db
		.update(workloadReplicas)
		.set({ nodeId, status: 'pending', placementReason: reason, updatedAt: now })
		.where(eq(workloadReplicas.id, row.id))
		.run();
	if (row.replicaIndex === 0)
		ctx.db
			.update(workloads)
			.set({ nodeId, status: 'pending', updatedAt: now })
			.where(eq(workloads.id, workload.id))
			.run();
	// The copy's new node needs the loopback endpoints a deploy would have given it, or its
	// attachment env is empty (no DATABASE_URL) and it crash-loops; the old node's are freed.
	reconcileEndpoints(ctx, workload.projectId, [row.nodeId]);
	ctx.projects.bump(requireProject(ctx, workload.projectId).orgId);
}

/**
 * Move a single-copy workload. An HTTP app with nothing attached moves with a **surge**: the
 * new node starts its copy while the old one keeps serving, and the route follows only once
 * the new copy reports `running` (`applyHeartbeat`). A failover has no old copy to keep, a
 * worker must not run twice, and an attached app's environment names its node's loopback
 * ports, so those three stop on the old node and start on the new one.
 */
export function moveSingle(ctx: CoreContext, workload: WorkloadRow, nodeId: string, reason: MoveReason): void {
	const from = workload.nodeId;
	if (!from || from === nodeId) return;
	const project = requireProject(ctx, workload.projectId);
	const spec = specOf(ctx, project, workload);
	const now = ctx.now();
	const sourceOnline =
		ctx.db.select({ status: nodes.status }).from(nodes).where(eq(nodes.id, from)).get()?.status !== 'offline';
	const surge = reason !== 'failover' && sourceOnline && spec.ingress !== 'none' && !hasAttachments(ctx, project.id);
	ctx.sqlite.transaction(() => {
		ctx.db
			.update(workloads)
			.set({
				nodeId,
				status: 'pending',
				message: null,
				movingFromNodeId: surge ? from : null,
				movedAt: now,
				placementReason: reason,
				updatedAt: now,
			})
			.where(eq(workloads.id, workload.id))
			.run();
		// The deployments a rollback would restore follow the workload, as an app move does (D97).
		ctx.db
			.update(deployments)
			.set({ nodeId })
			.where(and(eq(deployments.projectId, project.id), eq(deployments.nodeId, from)))
			.run();
	})();
	if (featureEnabled(ctx.config, 'SERVICE_ENDPOINTS') && spec.runtime === 'process') {
		// The new node gets its loopback endpoints; the old node's are freed now the row moved.
		ctx.endpoints.reconcile(project.id, nodeId);
		ctx.endpoints.reconcile(null, from);
	}
	ctx.projects.bump(project.orgId);
}

/**
 * Undo a surge move that never came up: the old node still runs its copy, so the workload
 * goes back to it and the new node is told to stop. Returns false when there was no surge
 * to undo (a stop/start move has nothing to fall back to).
 */
export function rollbackMove(ctx: CoreContext, copyId: string): boolean {
	const workload = ctx.db.select().from(workloads).where(eq(workloads.id, copyId)).get();
	if (!workload?.movingFromNodeId || !workload.nodeId) return false;
	const back = workload.movingFromNodeId;
	const failed = workload.nodeId;
	const now = ctx.now();
	ctx.sqlite.transaction(() => {
		ctx.db
			.update(workloads)
			.set({ nodeId: back, movingFromNodeId: null, status: 'running', message: null, movedAt: now, updatedAt: now })
			.where(eq(workloads.id, workload.id))
			.run();
		ctx.db
			.update(deployments)
			.set({ nodeId: back })
			.where(and(eq(deployments.projectId, workload.projectId), eq(deployments.nodeId, failed)))
			.run();
	})();
	ctx.projects.bump(workload.orgId);
	return true;
}

/** Does this node run (or still run, mid-move) the given copy of the workload? */
export function runsOnNode(ctx: CoreContext, row: Pick<WorkloadRow, 'id' | 'nodeId' | 'movingFromNodeId'>, replica: number, nodeId: string): boolean {
	if (row.nodeId === nodeId || row.movingFromNodeId === nodeId) return true;
	return Boolean(
		ctx.db
			.select({ id: workloadReplicas.id })
			.from(workloadReplicas)
			.where(
				and(
					eq(workloadReplicas.workloadId, row.id),
					eq(workloadReplicas.replicaIndex, replica),
					eq(workloadReplicas.nodeId, nodeId),
				),
			)
			.get(),
	);
}

/**
 * The fleet as the rebalance planner sees it (§3.10): each node's ceiling and reservations, and
 * every copy with the reason it must stay, if any.
 */
export function balanceSnapshot(ctx: CoreContext, exclude: ReadonlySet<string> = new Set()): { nodes: BalanceNode[]; units: BalanceUnit[] } {
	const candidates = nodeCandidates(ctx);
	const zoneOf = new Map(candidates.map((candidate) => [candidate.id, candidate.zone ?? 'default']));
	const regionByNode = new Map(candidates.map((candidate) => [candidate.id, candidate.region ?? DEFAULT_REGION]));
	const zonesInRegions = (regions: string[]): string[] => {
		const wanted = new Set(regions);
		return [...new Set(candidates.filter((candidate) => wanted.has(candidate.region ?? DEFAULT_REGION)).map((candidate) => candidate.zone ?? 'default'))];
	};
	const balanceNodes: BalanceNode[] = candidates.map((candidate) => ({
		id: candidate.id,
		name: candidate.name,
		zone: candidate.zone ?? 'default',
		// A node whose host memory is nearly full gives work away but takes none.
		eligible:
			candidate.status === 'online' &&
			(candidate.roles?.includes('compute') ?? true) &&
			!exclude.has(candidate.id) &&
			!candidate.pressured,
		capacityMb: candidate.sliceMemoryMb,
		reservedMb: candidate.reservedMemoryMb,
		cpuCapacityMillis: candidate.cpuBudgetMillis ?? null,
		reservedCpuMillis: candidate.reservedCpuMillis ?? 0,
	}));
	const rows = ctx.db
		.select({ workload: workloads, project: projects })
		.from(workloads)
		.innerJoin(projects, eq(projects.id, workloads.projectId))
		.innerJoin(deployments, eq(deployments.id, workloads.deploymentId))
		.where(and(isNull(projects.deletedAt), eq(deployments.status, 'active')))
		.all();
	// Copies grouped by workload once, so each workload below reads its own list (same order as a scan).
	const replicasByWorkload = new Map<string, (typeof workloadReplicas.$inferSelect)[]>();
	if (featureEnabled(ctx.config, 'MULTI_NODE_REPLICAS'))
		for (const row of ctx.db.select().from(workloadReplicas).all()) {
			const list = replicasByWorkload.get(row.workloadId);
			if (list) list.push(row);
			else replicasByWorkload.set(row.workloadId, [row]);
		}
	const units: BalanceUnit[] = [];
	for (const { workload, project } of rows) {
		if (!workload.nodeId || !ACTIVE_STATUSES.includes(workload.status)) continue;
		const spec = specOf(ctx, project as ProjectRow, workload);
		const spread = effectiveSpread(ctx, resolvedSpread(spec.placement, placementSpecFor(project as ProjectRow), ctx.cluster.get().replicas.spread));
		const allowed = candidates.filter((candidate) => canHost(ctx, candidate.id, spec, workload.projectId)).map((candidate) => candidate.id);
		const allowedNodeIds = allowed.length === candidates.length ? null : allowed;
		const copies = replicasByWorkload.get(workload.id) ?? [];
		if (copies.length === 0) {
			units.push({
				id: workload.id,
				label: project.slug,
				nodeId: workload.nodeId,
				memoryMb: workload.memoryMb,
				cpuMillis: workload.cpus * 1000,
				blocker: workload.movingFromNodeId
					? 'it is already moving'
					: moveBlocker(ctx, project as ProjectRow, workload, spec),
				avoidNodeIds: [],
				avoidZones: [],
				allowedNodeIds,
			});
			continue;
		}
		for (const copy of copies) {
			const siblings = copies.filter((other) => other.id !== copy.id);
			units.push({
				id: copy.id,
				label: `${project.slug} [r${copy.replicaIndex}]`,
				nodeId: copy.nodeId,
				memoryMb: Math.ceil(workload.memoryMb / copies.length),
				cpuMillis: workload.cpus * 1000,
				blocker: copy.status === 'pending' ? 'it is already moving' : null,
				avoidNodeIds: siblings.map((other) => other.nodeId),
				// A zone is in exactly one region, so avoiding every zone of a sibling's region is
				// exactly avoiding that region (HA-PLAN H26).
				avoidZones:
					spread === 'zone'
						? siblings.map((other) => zoneOf.get(other.nodeId) ?? 'default')
						: spread === 'region'
							? zonesInRegions(siblings.map((other) => regionByNode.get(other.nodeId) ?? DEFAULT_REGION))
							: [],
				allowedNodeIds,
			});
		}
	}
	return { nodes: balanceNodes, units };
}
