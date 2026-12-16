import {
	formatTaint,
	tolerates,
	type NodeRole,
	type NodeTaint,
	type PackingStrategy,
	type PlacementSpec,
	type PlacementToleration,
	type Runtime,
} from '@yoal/contracts';
import { diskAdmissionProblem } from './app-volumes.ts';

/**
 * Placement and admission for tier 2/3 workloads (DESIGN §3.4.1, D41; CLUSTERING §3.4).
 *
 * Kept pure so the rules are testable without a database or an agent: the control plane resolves
 * placement exactly once, at deploy time, and records the chosen node. A running app never
 * migrates on its own.
 *
 * The old `edge | <node> | auto` shorthand still works. A `PlacementSpec` adds hard filters
 * (node, zone, roles, labels, disk tier, replica spread) and a soft locality hint (`near`).
 * When no spec is present the old algorithm runs unchanged.
 */

export interface PlacementCandidate {
	id: string;
	name: string;
	mode: string;
	status: string;
	/** `yoal-workloads.slice` memory budget for this node. */
	sliceMemoryMb: number;
	/** Memory already reserved by workloads on this node (pending, starting or running). */
	reservedMemoryMb: number;
	/** Free space on the data filesystem; null before the node reports, undefined = not checked. */
	diskFreeBytes?: number | null;
	/** Bytes already reserved by app volumes backed by the state directory. */
	reservedDiskBytes?: number;
	/** Failure domain (CLUSTERING §3.2). */
	zone?: string;
	/** The region the zone belongs to (HA-PLAN H26); absent is `default`. */
	region?: string;
	/** Roles the node may run, already derived from mode/can_build when unset. */
	roles?: NodeRole[];
	/** Operator labels plus derived `yoal.io/*` facts. */
	labels?: Record<string, string>;
	/** Tiers of the disks on this node, plus `remote` when one is a network share (D169). */
	volumeClasses?: string[];
	/** Ids of the disks on this node. */
	volumeIds?: string[];
	/** Optional CPU reservation ceiling and current reservation, in millis. */
	cpuBudgetMillis?: number | null;
	reservedCpuMillis?: number;
	/**
	 * The host's memory is nearly full right now (`scheduling.memoryPressurePercent`), whatever the
	 * reservations say. Such a node takes new work only when no other node can (D222, SCALING §5.1).
	 */
	pressured?: boolean;
	/**
	 * Why the requesting app cannot hold its loopback port here (another app on this node has it,
	 * D225); set by the caller for the app being placed. A node with a conflict never takes it.
	 */
	portConflict?: string | null;
	/** Operator taints (D454): `NoSchedule` keeps new work off unless tolerated. */
	taints?: NodeTaint[];
	/** Maintenance mode's reason while it is on (D452): no new placements, nothing moves. */
	maintenance?: string | null;
}

export interface PlacementRequest {
	runtime: Runtime;
	/** `edge`, `auto`, or a node id. */
	requested: string;
	/** Admission unit for the requested workload. */
	memoryMb: number;
	/**
	 * Optional disk admission for a workload that needs a new volume. Placement for ordinary
	 * workloads leaves it unset; app volumes also re-check disk in their service.
	 */
	diskMb?: number;
	edgeNodeId: string | null;
	candidates: PlacementCandidate[];
	/** Constraint spec from the project; null/undefined keeps the shorthand path. */
	spec?: PlacementSpec | null;
	/** CPU reservation requested by this workload, in millis. */
	cpuMillis?: number;
	/** For replica n>0: nodes and zones that already hold a copy. */
	replicaNodes?: string[];
	replicaZones?: string[];
	/** Resolved nodes for `spec.near` (a database or storage instance's node). */
	nearNodeIds?: string[];
	/**
	 * How `auto` orders the nodes that fit (D214): `spread` takes the emptiest, `pack` the fullest
	 * that still has room, so small apps fill a node before the next one is opened. Unset is `spread`.
	 */
	strategy?: PackingStrategy;
	/**
	 * Taints this workload accepts when it has no placement spec (a database, a storage instance);
	 * `spec.tolerations` is added to them.
	 */
	tolerations?: PlacementToleration[];
	/**
	 * The node the workload already runs on (a redeploy that stays put): maintenance and taints
	 * never evict, so this node is not refused for them (D452, D454).
	 */
	stayNodeId?: string;
}

export interface PlacementRefusal {
	nodeId: string;
	name: string;
	reason: string;
}

export type PlacementDecision =
	| {
			ok: true;
			nodeId: string;
			mode: 'edge' | 'worker';
			/** Why this node won, for the deploy response and the audit log. */
			reason: string;
	  }
	| {
			ok: false;
			message: string;
			freeByNode: Array<{ nodeId: string; name: string; freeMemoryMb: number }>;
			/** One first-failing constraint per rejected node, in candidate order. */
			rejections?: PlacementRefusal[];
	  };

const isEdge = (node: PlacementCandidate, edgeNodeId: string | null): boolean =>
	node.mode === 'edge' || (edgeNodeId !== null && node.id === edgeNodeId);

const freeMemory = (node: PlacementCandidate): number => node.sliceMemoryMb - node.reservedMemoryMb;

const diskProblem = (node: PlacementCandidate, diskMb: number | undefined): string | null =>
	diskMb === undefined
		? null
		: diskAdmissionProblem({
				requestMb: diskMb,
				freeBytes: node.diskFreeBytes ?? null,
				reservedBytes: node.reservedDiskBytes ?? 0,
			});

const cpuProblem = (node: PlacementCandidate, cpuMillis: number | undefined): string | null => {
	if (cpuMillis === undefined || node.cpuBudgetMillis == null) return null;
	const reserved = node.reservedCpuMillis ?? 0;
	if (reserved + cpuMillis <= node.cpuBudgetMillis) return null;
	return `its CPU budget is ${node.cpuBudgetMillis} millis, ${reserved} reserved and ${cpuMillis} requested`;
};

const canAdmit = (node: PlacementCandidate, memoryMb: number, diskMb?: number, cpuMillis?: number): boolean =>
	freeMemory(node) >= memoryMb && diskProblem(node, diskMb) === null && cpuProblem(node, cpuMillis) === null && !node.portConflict;

/**
 * Why a node takes no new placement for this workload, naming the maintenance or the taint
 * (D452, D454); null when it may. `PreferNoSchedule` never blocks, it only sorts last.
 */
export function schedulingBlocker(
	node: Pick<PlacementCandidate, 'maintenance' | 'taints'>,
	tolerations: readonly PlacementToleration[] | undefined,
): string | null {
	if (node.maintenance) return `is in maintenance (${node.maintenance})`;
	const taint = (node.taints ?? []).find((item) => item.effect === 'NoSchedule' && !tolerates(tolerations, item));
	return taint ? `has taint ${formatTaint(taint)}, which this workload does not tolerate` : null;
}

/** True when the node has a `PreferNoSchedule` taint the workload does not tolerate. */
export function avoidsNode(node: Pick<PlacementCandidate, 'taints'>, tolerations: readonly PlacementToleration[] | undefined): boolean {
	return (node.taints ?? []).some((item) => item.effect === 'PreferNoSchedule' && !tolerates(tolerations, item));
}

function requestTolerations(request: PlacementRequest): PlacementToleration[] {
	return [...(request.tolerations ?? []), ...(request.spec?.tolerations ?? [])];
}

function freeByNode(candidates: PlacementCandidate[]) {
	return candidates.map((node) => ({
		nodeId: node.id,
		name: node.name,
		freeMemoryMb: freeMemory(node),
	}));
}

function specZones(spec: PlacementSpec): string[] | null {
	if (spec.zone === undefined) return null;
	return Array.isArray(spec.zone) ? spec.zone : [spec.zone];
}

/**
 * Apply the hard constraints. Returns the survivors and one first-failing reason per rejected
 * node, so a refusal can name the constraint instead of "no capacity".
 */
function filterBySpec(
	candidates: PlacementCandidate[],
	spec: PlacementSpec,
	request: PlacementRequest,
): { kept: PlacementCandidate[]; rejections: PlacementRefusal[] } {
	const kept: PlacementCandidate[] = [];
	const rejections: PlacementRefusal[] = [];
	const zones = specZones(spec);
	for (const node of candidates) {
		const fail = (reason: string) => rejections.push({ nodeId: node.id, name: node.name, reason });
		if (spec.node !== undefined && node.id !== spec.node) {
			fail(`not the pinned node ${spec.node}`);
			continue;
		}
		if (zones && !zones.includes(node.zone ?? 'default')) {
			fail(`zone ${node.zone ?? 'default'} is not ${zones.join(' or ')}`);
			continue;
		}
		const missingRole = spec.roles?.find((role) => !(node.roles ?? []).includes(role));
		if (missingRole) {
			fail(`does not hold the ${missingRole} role`);
			continue;
		}
		const labelMismatch = Object.entries(spec.labels ?? {}).find(([key, value]) => node.labels?.[key] !== value);
		if (labelMismatch) {
			fail(`label ${labelMismatch[0]}=${labelMismatch[1]} does not match`);
			continue;
		}
		if (spec.volumeClass && !(node.volumeClasses ?? []).includes(spec.volumeClass)) {
			fail(`has no ${spec.volumeClass} disk`);
			continue;
		}
		if (spec.volumeId && !(node.volumeIds ?? []).includes(spec.volumeId)) {
			fail(`does not have disk ${spec.volumeId}`);
			continue;
		}
		if (request.replicaNodes?.includes(node.id)) {
			fail('already holds a replica');
			continue;
		}
		if (spec.spread === 'zone' && request.replicaZones?.includes(node.zone ?? 'default')) {
			fail(`zone ${node.zone ?? 'default'} already holds a replica`);
			continue;
		}
		kept.push(node);
	}
	return { kept, rejections };
}

function locality(node: PlacementCandidate, request: PlacementRequest): number {
	return request.nearNodeIds?.includes(node.id) ? 1 : 0;
}

/** The candidates a placement spec's hard filters keep (node, zone, roles, labels, disk). */
export function matchingPlacementSpec(candidates: PlacementCandidate[], spec: PlacementSpec): PlacementCandidate[] {
	return filterBySpec(candidates, spec, {} as PlacementRequest).kept;
}

export function resolvePlacement(request: PlacementRequest): PlacementDecision {
	const spec = request.spec ?? null;
	let candidates = request.candidates;
	let rejections: PlacementRefusal[] | undefined;
	if (spec) {
		const filtered = filterBySpec(candidates, spec, request);
		candidates = filtered.kept;
		rejections = filtered.rejections;
		if (candidates.length === 0) {
			return {
				ok: false,
				message: `No node matches the placement constraints (${rejections.map((row) => `${row.name}: ${row.reason}`).join('; ')}).`,
				freeByNode: freeByNode(request.candidates),
				rejections,
			};
		}
	}

	const { memoryMb, edgeNodeId } = request;
	const edge = candidates.find((node) => isEdge(node, edgeNodeId)) ?? null;

	if (request.runtime === 'static') {
		if (!edge) return { ok: false, message: 'No edge node is registered yet.', freeByNode: freeByNode(candidates), rejections };
		if (edge.status === 'draining' || edge.status === 'offline')
			return {
				ok: false,
				message: `The edge node "${edge.name}" is ${edge.status}; static sites need it online.`,
				freeByNode: freeByNode(candidates),
				rejections,
			};
		return { ok: true, nodeId: edge.id, mode: 'edge', reason: 'Static sites run on the edge.' };
	}

	const healthy = candidates.filter((node) => node.status === 'online');
	const describe = (node: PlacementCandidate): string =>
		`${node.name} (${freeMemory(node)} MB free of ${node.sliceMemoryMb} MB)`;
	// Maintenance and NoSchedule taints refuse new work (D452, D454); the node a workload already
	// runs on keeps it, because neither moves anything.
	const tolerations = requestTolerations(request);
	const blockedBy = new Map<string, string>();
	for (const node of candidates) {
		if (node.id === request.stayNodeId) continue;
		const reason = schedulingBlocker(node, tolerations);
		if (reason) blockedBy.set(node.id, reason);
	}
	if (blockedBy.size > 0)
		rejections = [
			...(rejections ?? []),
			...candidates
				.filter((node) => blockedBy.has(node.id))
				.map((node) => ({ nodeId: node.id, name: node.name, reason: blockedBy.get(node.id)! })),
		];

	if (request.requested === 'edge') {
		if (!edge)
			return { ok: false, message: 'No edge node is registered yet.', freeByNode: freeByNode(candidates), rejections };
		if (!healthy.includes(edge))
			return {
				ok: false,
				message: `The edge node "${edge.name}" is ${edge.status}; it cannot accept workloads.`,
				freeByNode: freeByNode(candidates),
				rejections,
			};
		if (blockedBy.has(edge.id))
			return {
				ok: false,
				message: `The edge node "${edge.name}" ${blockedBy.get(edge.id)}.`,
				freeByNode: freeByNode(candidates),
				rejections,
			};
		if (!canAdmit(edge, memoryMb, request.diskMb, request.cpuMillis)) {
			const disk = edge.portConflict || (diskProblem(edge, request.diskMb) ?? cpuProblem(edge, request.cpuMillis));
			return {
				ok: false,
				message:
					disk ??
					`The edge node "${edge.name}" only has ${freeMemory(edge)} MB of workload budget free, but this app reserves ${memoryMb} MB.`,
				freeByNode: freeByNode(candidates),
				rejections,
			};
		}
		return { ok: true, nodeId: edge.id, mode: 'edge', reason: 'Explicitly placed on the edge.' };
	}

	if (request.requested !== 'auto') {
		const target = candidates.find((node) => node.id === request.requested);
		if (!target)
			return {
				ok: false,
				message: spec
					? `Node "${request.requested}" is not registered or does not satisfy the placement constraints.`
					: `Node "${request.requested}" is not registered on this platform.`,
				freeByNode: freeByNode(candidates),
				rejections,
			};
		if (!healthy.includes(target))
			return {
				ok: false,
				message: `Node "${target.name}" is ${target.status}; pick an online node or "auto".`,
				freeByNode: freeByNode(candidates),
				rejections,
			};
		if (blockedBy.has(target.id))
			return {
				ok: false,
				message: `Node "${target.name}" ${blockedBy.get(target.id)}.`,
				freeByNode: freeByNode(candidates),
				rejections,
			};
		if (!canAdmit(target, memoryMb, request.diskMb, request.cpuMillis)) {
			const disk = target.portConflict || (diskProblem(target, request.diskMb) ?? cpuProblem(target, request.cpuMillis));
			return {
				ok: false,
				message:
					disk ??
					`Node "${target.name}" only has ${freeMemory(target)} MB of workload budget free, but this app reserves ${memoryMb} MB.`,
				freeByNode: freeByNode(candidates),
				rejections,
			};
		}
		return { ok: true, nodeId: target.id, mode: 'worker', reason: `Explicitly placed on ${target.name}.` };
	}

	// `auto`: prefer a worker with room. Locality is a soft hint; budget still breaks ties.
	const byFree = request.strategy === 'pack' ? -1 : 1;
	const workers = healthy
		.filter(
			(node) =>
				!isEdge(node, edgeNodeId) &&
				!blockedBy.has(node.id) &&
				// A node whose roles are known and exclude `compute` (a data-only box) takes no apps.
				(node.roles === undefined || node.roles.includes('compute')) &&
				canAdmit(node, memoryMb, request.diskMb, request.cpuMillis),
		)
		.sort(
			(a, b) =>
				Number(avoidsNode(a, tolerations)) - Number(avoidsNode(b, tolerations)) ||
				Number(a.pressured ?? false) - Number(b.pressured ?? false) ||
				locality(b, request) - locality(a, request) ||
				byFree * (freeMemory(b) - freeMemory(a)) ||
				a.name.localeCompare(b.name),
		);
	const worker = workers[0];
	if (worker)
		return {
			ok: true,
			nodeId: worker.id,
			mode: 'worker',
			reason: `Auto: ${describe(worker)}${locality(worker, request) ? '; near the attached service' : ''}.`,
		};

	if (edge && healthy.includes(edge) && !blockedBy.has(edge.id) && canAdmit(edge, memoryMb, request.diskMb, request.cpuMillis))
		return {
			ok: true,
			nodeId: edge.id,
			mode: 'edge',
			reason: `Auto: no worker had room; using the edge ${describe(edge)}.`,
		};

	const cpuReasons = candidates
		.map((node) => ({ node, problem: cpuProblem(node, request.cpuMillis) }))
		.filter((row): row is { node: PlacementCandidate; problem: string } => row.problem !== null)
		.map((row) => `${row.node.name}: ${row.problem}`);
	// Every online node refused for maintenance or a taint: say which, not "no capacity".
	const blockedHealthy = healthy.filter((node) => blockedBy.has(node.id));
	if (blockedHealthy.length > 0 && blockedHealthy.length === healthy.length)
		return {
			ok: false,
			message: `No node can take new work: ${blockedHealthy.map((node) => `${node.name} ${blockedBy.get(node.id)}`).join('; ')}.`,
			freeByNode: freeByNode(candidates),
			rejections,
		};
	const portReasons = candidates.filter((node) => node.portConflict).map((node) => node.portConflict!);
	if (portReasons.length > 0 && portReasons.length === healthy.length)
		return { ok: false, message: portReasons.join(' '), freeByNode: freeByNode(candidates), rejections };
	return {
		ok: false,
		message: `No node can admit ${memoryMb} MB of workload memory. Free budget: ${
			freeByNode(candidates)
				.map((node) => `${node.name} ${node.freeMemoryMb} MB`)
				.join(', ') || 'no nodes online'
		}.${cpuReasons.length ? ` CPU budget: ${cpuReasons.join('; ')}.` : ''}${
			blockedHealthy.length ? ` Not offered: ${blockedHealthy.map((node) => `${node.name} ${blockedBy.get(node.id)}`).join('; ')}.` : ''
		}`,
		freeByNode: freeByNode(candidates),
		rejections,
	};
}
