/**
 * Where copies of an app may go: the candidate nodes for a copy and why others were left out, the
 * spread in force, and the scaling mode with what pins an app to one node.
 */
import {
	placementSpread,
	DEFAULT_REGION,
	ENDPOINTS_GATEWAY_CAPABILITY,
	type ReplicaSpread,
	type ScalingMode,
	type WorkloadSpec,
	type ReplicaRefusal,
} from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import { matchingPlacementSpec, schedulingBlocker, type PlacementCandidate } from '../placement.ts';
import { nodePortConflict } from '../host-ports.ts';
import type { ProjectRow } from '../projects.ts';
import type { WorkloadRow } from './types.ts';
import { placementSpecFor } from './pure.ts';
import { attachmentNode, gatewayCrossNode } from './attachments.ts';
import { candidates } from './capacity.ts';
import { copyPlacementsById } from './copies.ts';
import { nodeHasCapability, hostBlocker } from './nodes.ts';

/** Nodes that may hold a copy of this app: compute nodes that match its placement and can run it. */
export function copyCandidates(ctx: CoreContext, project: ProjectRow, spec: WorkloadSpec, excludeWorkloadId?: string) {
	return copyCandidateSet(ctx, project, spec, excludeWorkloadId).candidates;
}

/**
 * `copyCandidates` plus every online compute node it left out and why, for `planReplicas`'
 * `excluded`: a refused deploy then names the port, runtime or placement rule that blocked each
 * node rather than "no node is online".
 */
export function copyCandidateSet(ctx: CoreContext, project: ProjectRow, spec: WorkloadSpec, excludeWorkloadId?: string) {
	const all = candidates(ctx, { excludeWorkloadId });
	const placementSpec = placementSpecFor(project);
	const matching = placementSpec ? matchingPlacementSpec(all, placementSpec) : all;
	const matched = new Set(matching.map((candidate) => candidate.id));
	const gateway = gatewayCrossNode(ctx, project, spec);
	// Only online compute nodes are worth naming: the planner reports offline ones itself, and a
	// node without the compute role never runs apps.
	const reportable = new Set(
		replicaCandidates(ctx, all)
			.filter((candidate) => candidate.status === 'online')
			.map((candidate) => candidate.id),
	);
	const excluded: ReplicaRefusal[] = [];
	const refuse = (candidate: PlacementCandidate, reason: string) => {
		if (reportable.has(candidate.id)) excluded.push({ nodeId: candidate.id, name: candidate.name, reason });
	};
	for (const candidate of all) if (!matched.has(candidate.id)) refuse(candidate, "outside the project's placement rule");
	// Maintenance and untolerated NoSchedule taints take no new copy (D452, D454); a copy that
	// already runs there keeps its node through `existing`.
	const keepNodes = new Set(excludeWorkloadId ? copyPlacementsById(ctx, excludeWorkloadId) : []);
	const kept = matching.filter((candidate) => {
		const blocker =
			(keepNodes.has(candidate.id) ? null : schedulingBlocker(candidate, placementSpec?.tolerations)) ??
			hostBlocker(ctx, candidate.id, spec, project.id, candidate.name) ??
			(gateway && !nodeHasCapability(ctx, candidate.id, ENDPOINTS_GATEWAY_CAPABILITY) ? 'its agent has no endpoint gateway' : null);
		if (blocker) refuse(candidate, blocker);
		return blocker === null;
	});
	return { candidates: replicaCandidates(ctx, kept), excluded };
}

/**
 * How this app's copies may be placed (SCALING §2), and what stops it being placed more freely.
 * `spread` and `stack` put copies on several nodes; `node` keeps them all on the app's one node;
 * `single` means one copy only.
 */
export function scalingMode(ctx: CoreContext, project: ProjectRow, spec: WorkloadSpec, workload: WorkloadRow | null): { mode: ScalingMode; blocker: string | null } {
	if (spec.runtime === 'function' || spec.runner) return { mode: 'node', blocker: null };
	if (spec.runtime === 'compose') return { mode: 'single', blocker: 'a compose stack runs as one unit; scale a service inside the compose file instead' };
	const worker = spec.ingress === 'none';
	const pin = nodePin(ctx, project, spec, workload);
	const multiNode = featureEnabled(ctx.config, 'MULTI_NODE_REPLICAS');
	if (worker) return pin || !multiNode ? { mode: 'node', blocker: pin } : { mode: 'stack', blocker: null };
	// An HTTP copy owns its node's port or socket, so a second copy needs a second node.
	if (!multiNode) return { mode: 'single', blocker: 'copies on several nodes are turned off on this install (YOAL_FEATURE_MULTI_NODE_REPLICAS)' };
	if (pin) return { mode: 'single', blocker: `an HTTP app runs one copy per node, and this one must stay on its node because ${pin}` };
	return { mode: 'spread', blocker: null };
}

/** Why every copy of this app must share one node; null when copies may run on several. */
export function nodePin(ctx: CoreContext, project: ProjectRow, spec: WorkloadSpec, workload: WorkloadRow | null): string | null {
	if (project.placement !== 'auto')
		return project.placement === 'edge' ? 'its placement pins it to the edge' : 'its placement names one node (set it to auto to scale across nodes)';
	if (placementSpecFor(project)?.node) return 'its placement constraints name one node';
	if (spec.data) return 'it keeps a persistent data directory on that node';
	if (workload && ctx.appVolumes.mountsForWorkload(workload.id).length > 0) return 'its app volumes live on that node';
	if (featureEnabled(ctx.config, 'SERVICE_ENDPOINTS') && spec.runtime === 'process')
		return ctx.brokers.requiredNode(project.id) ? 'its message broker is only reachable on that node (D111)' : null;
	if (gatewayCrossNode(ctx, project, spec))
		// A private share and a broker still have no endpoint; a database does.
		return ctx.storage.requiredNode(project.id)
			? 'its private storage lives on that node'
			: ctx.brokers.requiredNode(project.id)
				? 'its message broker is only reachable on that node (D111)'
				: null;
	try {
		return attachmentNode(ctx, project.id) ? 'it runs next to its attached database, storage or broker (D56)' : null;
	} catch {
		return 'its attachments live on different nodes';
	}
}

/**
 * The spread placement applies (HA-PLAN H26): a stored `spread: region` is placed as `zone` while
 * `REGIONS` is off (`placementSpread`), and across regions while it is on.
 */
export function effectiveSpread(ctx: CoreContext, spread: ReplicaSpread): ReplicaSpread {
	return placementSpread(spread, { REGIONS: featureEnabled(ctx.config, 'REGIONS') });
}

/** Candidates as the spread planner wants them: compute nodes, ingress nodes last. */
export function replicaCandidates(ctx: CoreContext, candidates: PlacementCandidate[]) {
	return candidates
		.filter((candidate) => candidate.roles?.includes('compute') ?? candidate.mode !== 'edge')
		.map((candidate) => ({
			id: candidate.id,
			name: candidate.name,
			zone: candidate.zone ?? 'default',
			region: candidate.region ?? DEFAULT_REGION,
			status: candidate.status,
			freeMemoryMb: candidate.sliceMemoryMb - candidate.reservedMemoryMb,
			freeCpuMillis:
				candidate.cpuBudgetMillis == null ? null : candidate.cpuBudgetMillis - (candidate.reservedCpuMillis ?? 0),
			ingress: candidate.mode === 'edge' || (candidate.roles?.includes('ingress') ?? false),
			pressured: candidate.pressured,
		}));
}

/** Mark the nodes where another app already holds this app's loopback port (D225). */
export function withPortConflicts(ctx: CoreContext, candidates: PlacementCandidate[], projectId: string, spec: WorkloadSpec): PlacementCandidate[] {
	return candidates.map((candidate) => ({
		...candidate,
		portConflict: nodePortConflict(ctx, projectId, spec, candidate.id, candidate.name),
	}));
}
