import { isNull } from 'drizzle-orm';
import { nodes, projects, workloadReplicas, workloads, type nodes as nodesTable } from '@yoal/db';
import type { CoreContext } from '../context.ts';
import { featureEnabled } from '../config.ts';
import { effectiveRuntime } from '../runtime-tier.ts';
import { firstIngress, ingressNodeIds, isIngressNode } from '../ingress.ts';
import { nodeHasCapability } from '../capability-gate.ts';

export type NodeRow = typeof nodesTable.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
/** The node columns every part of desired state reads about the rest of the fleet. */
export type FleetNode = Pick<
	NodeRow,
	'id' | 'mode' | 'publicAddress' | 'privateAddress' | 'status' | 'capabilitiesJson' | 'rolesJson'
>;

/**
 * What one node's desired state is built from: the node, the fleet around it, where each project's
 * copies run and which projects this node serves. Read once per pull and shared by every part
 * (`routes.ts`, `releases.ts`, `endpoints.ts`, `databases.ts`, `ingress.ts`); `NodeService.desiredState()`
 * composes them.
 */
export class DesiredStateContext {
	readonly now: number;
	readonly allNodes: FleetNode[];
	/** Every id that serves the edge payload (H17). One node until the W6 lane lands. */
	readonly ingressIds: readonly string[];
	/** The first ingress: the compatibility answer to "the edge" (mode/edge id). */
	readonly ingressId: string | null;
	readonly isIngress: boolean;
	readonly nodeById: Map<string, FleetNode>;
	readonly workloadNodeByProject: Map<string, string>;
	readonly arrivingHere: Set<string>;
	readonly replicaNodesByProject: Map<string, string[]>;
	readonly readyNodesByProject: Map<string, Set<string>>;
	readonly holdsCopy: (projectId: string) => boolean;
	readonly targetOf: (project: { id: string; runtime: string; runtimeName?: string | null; placement: string }) => string | null;
	/**
	 * Where another node reaches this node's Caddy: the overlay address on port 8080 when the
	 * ingress set is on and the node has one, else its recorded public address. The ingress set
	 * needs a private path because an edge's public address is its :443 listener, which would
	 * bounce a plain cross-ingress proxy through the HTTP redirect.
	 */
	readonly proxyAddress: (nodeId: string) => string | null;
	/** The projects this node serves (every project on the edge). */
	readonly projectRows: ProjectRow[];

	constructor(
		readonly ctx: CoreContext,
		readonly node: NodeRow,
	) {
		const now = this.ctx.now();
		const allNodes = this.ctx.db
			.select({
				id: nodes.id,
				mode: nodes.mode,
				publicAddress: nodes.publicAddress,
				privateAddress: nodes.privateAddress,
				status: nodes.status,
				capabilitiesJson: nodes.capabilitiesJson,
				rolesJson: nodes.rolesJson,
			})
			.from(nodes)
			.all();
		const ingressIds = this.ctx.ingressSet.nodes();
		// The compatibility answer to "the edge": the configured id, else the first `mode: 'edge'`.
		const ingressId = firstIngress(allNodes, this.ctx.config.edgeNodeId ?? null);
		const isIngress = isIngressNode(node.id, ingressIds);
		const nodeById = new Map(allNodes.map((row) => [row.id, row]));

		// Apps are served from the node their workload was admitted to (`auto` and database pinning
		// resolve at deploy time); the placement request is only the fallback before a deploy.
		const workloadPlacements = this.ctx.db
			.select({ projectId: workloads.projectId, nodeId: workloads.nodeId, movingFromNodeId: workloads.movingFromNodeId })
			.from(workloads)
			.all();
		// During a surge move the old node still serves: the route follows only once the new copy
		// has reported running and `moving_from_node_id` is cleared.
		const workloadNodeByProject = new Map(
			workloadPlacements.flatMap((row) =>
				(row.movingFromNodeId ?? row.nodeId) ? [[row.projectId, (row.movingFromNodeId ?? row.nodeId)!] as const] : [],
			),
		);
		/** Projects whose copy is starting here mid-move: this node needs the release before the route. */
		const arrivingHere = new Set(
			workloadPlacements.filter((row) => row.movingFromNodeId && row.nodeId === node.id).map((row) => row.projectId),
		);
		// Spread copies (C4), in index order so the upstream list is stable between pulls. A node
		// appears once however many copies it holds: its own Caddy balances nothing locally.
		const replicaNodesByProject = new Map<string, string[]>();
		/** Nodes whose copy is up: the only ones an ingress should send traffic to. */
		const readyNodesByProject = new Map<string, Set<string>>();
		for (const replica of this.ctx.db
			.select({
				projectId: workloadReplicas.projectId,
				nodeId: workloadReplicas.nodeId,
				status: workloadReplicas.status,
				appliedVersion: workloadReplicas.appliedVersion,
			})
			.from(workloadReplicas)
			.orderBy(workloadReplicas.replicaIndex)
			.all()) {
			const list = replicaNodesByProject.get(replica.projectId) ?? [];
			if (!list.includes(replica.nodeId)) list.push(replica.nodeId);
			replicaNodesByProject.set(replica.projectId, list);
			// A copy being restarted by a rollout leaves the upstreams before its node stops it.
			if (replica.status === 'running' && replica.appliedVersion === null) {
				const ready = readyNodesByProject.get(replica.projectId) ?? new Set<string>();
				ready.add(replica.nodeId);
				readyNodesByProject.set(replica.projectId, ready);
			}
		}
		/** This node holds a copy of the project's workload, whichever index it is. */
		const holdsCopy = (projectId: string): boolean => replicaNodesByProject.get(projectId)?.includes(node.id) ?? false;

		const ingressSet = featureEnabled(this.ctx.config, 'INGRESS_SET');
		const firstId = firstIngress(allNodes, this.ctx.config.edgeNodeId ?? null);
		const firstNode = firstId ? nodeById.get(firstId) : undefined;
		// The old edge binds only :443; a peer may dial <overlay>:8080 only once every compatibility
		// ingress (the first one) has the payload-capable agent. Otherwise keep today's address.
		const overlayProxy = ingressSet && Boolean(firstNode && nodeHasCapability(firstNode, 'ingress-set'));
		const proxyAddress = (nodeId: string): string | null => {
			const target = nodeById.get(nodeId);
			if (!target) return null;
			if (overlayProxy && target.privateAddress) return `${target.privateAddress}:8080`;
			return target.publicAddress;
		};

		const targetOf = (project: { id: string; runtime: string; runtimeName?: string | null; placement: string }): string | null =>
			// Every node in the ingress set serves the edge-placed static release itself (H17). With
			// `INGRESS_SET` off only the compatibility first ingress does, which is exactly the old
			// behaviour (`configuredEdge` can name a second node while the `edge` node still serves).
			(effectiveRuntime(project) === 'static' &&
			(project.placement === 'edge' || project.placement === 'auto') &&
			isIngress &&
			(node.id === ingressId || featureEnabled(this.ctx.config, 'INGRESS_SET'))
				? node.id
				: undefined) ??
			// Every node holding a copy serves the project itself: it needs the route and the release,
			// not only the node `workloads.node_id` names (copy 0).
			(effectiveRuntime(project) !== 'static' && holdsCopy(project.id) ? node.id : undefined) ??
			(effectiveRuntime(project) !== 'static' ? workloadNodeByProject.get(project.id) : undefined) ??
			(project.placement === 'edge' || project.placement === 'auto' ? ingressId : project.placement);

		// A suspended or deleting org serves nothing: no routes, environments, custom domains or
		// placeholders for its projects (docs/ORGANISATIONS.md O10c). Its workloads stay listed but
		// stopped (WorkloadService.desiredForNode), so nothing on the node is thrown away.
		const inactiveOrgs = this.ctx.orgs.inactiveOrgIds();
		const projectRows = this.ctx.db
			.select()
			.from(projects)
			.where(isNull(projects.deletedAt))
			.all()
			.filter((project) => !inactiveOrgs.has(project.orgId))
			.filter((project) => {
				const target = targetOf(project);
				// Edge serves edge-placed projects locally and proxies worker-placed ones; a worker
				// only serves the projects placed on it, or arriving on it.
				return isIngress || target === node.id || arrivingHere.has(project.id);
			});

		this.now = now;
		this.allNodes = allNodes;
		this.ingressIds = ingressIds;
		this.ingressId = ingressId;
		this.isIngress = isIngress;
		this.nodeById = nodeById;
		this.workloadNodeByProject = workloadNodeByProject;
		this.arrivingHere = arrivingHere;
		this.replicaNodesByProject = replicaNodesByProject;
		this.readyNodesByProject = readyNodesByProject;
		this.holdsCopy = holdsCopy;
		this.targetOf = targetOf;
		this.proxyAddress = proxyAddress;
		this.projectRows = projectRows;
	}
}

/** One part of a node's desired state: the shared lookups plus the core services through `ctx`. */
export abstract class DesiredStatePart {
	protected readonly ctx: CoreContext;

	constructor(protected readonly state: DesiredStateContext) {
		this.ctx = state.ctx;
	}
}
