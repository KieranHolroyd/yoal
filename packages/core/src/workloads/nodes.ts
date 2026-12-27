/**
 * Facts about one node as a workload host: its name, the capabilities its agent advertises, the
 * edge node, and whether it can run a given spec.
 */
import { eq } from 'drizzle-orm';
import { nodes } from '@yoal/db';
import {
	ENDPOINTS_GATEWAY_CAPABILITY,
	ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY,
	functionIsPython,
	FUNCTIONS_PYTHON_CAPABILITY,
	PROCESS_NODE_CAPABILITY,
	type WorkloadSpec,
} from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import { ValidationError } from '../errors.ts';
import { nodePortConflict } from '../host-ports.ts';
import { nodeCapabilities } from './pure.ts';

export function nodeName(ctx: CoreContext, nodeId: string): string {
	return ctx.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, nodeId)).get()?.name ?? nodeId;
}

/** Does this node's agent advertise a capability? An agent that predates capabilities has none. */
export function nodeHasCapability(ctx: CoreContext, nodeId: string, capability: string): boolean {
	const row = ctx.db
		.select({ capabilitiesJson: nodes.capabilitiesJson })
		.from(nodes)
		.where(eq(nodes.id, nodeId))
		.get();
	return nodeCapabilities(row?.capabilitiesJson ?? null).includes(capability);
}

export function edgeNodeId(ctx: CoreContext): string | null {
	if (ctx.config.edgeNodeId) return ctx.config.edgeNodeId;
	return (
		ctx.sqlite
			.query<{ id: string }, []>("SELECT id FROM nodes WHERE mode = 'edge' ORDER BY created_at ASC LIMIT 1")
			.get()?.id ?? null
	);
}

/** Resolve a `near` reference to the node running that database or storage instance. */
export function nearNodeIds(ctx: CoreContext, reference: string): string[] {
	const database = ctx.sqlite
		.query<{ nodeId: string }, [string, string]>(
			'SELECT node_id AS nodeId FROM databases WHERE (id = ? OR name = ?) AND deleted_at IS NULL LIMIT 1',
		)
		.get(reference, reference);
	if (database) return [database.nodeId];
	const storage = ctx.sqlite
		.query<{ nodeId: string }, [string, string]>(
			'SELECT node_id AS nodeId FROM storage_instances WHERE (id = ? OR name = ?) AND deleted_at IS NULL LIMIT 1',
		)
		.get(reference, reference);
	return storage ? [storage.nodeId] : [];
}

/**
 * A function runs on workerd, which only an agent that advertised `functions` in its heartbeat
 * can render (D110). Refuse the deploy instead of leaving the app pending forever.
 */
export function assertFunctionTarget(ctx: CoreContext, nodeId: string, python = false): void {
	const node = ctx.db
		.select({ name: nodes.name, capabilitiesJson: nodes.capabilitiesJson })
		.from(nodes)
		.where(eq(nodes.id, nodeId))
		.get();
	const capabilities = nodeCapabilities(node?.capabilitiesJson ?? null);
	if (!node || !capabilities.includes('functions'))
		throw new ValidationError(
			`Node "${node?.name ?? nodeId}" does not support functions; update the node's agent first.`,
		);
	// A Python host loads Pyodide from the node's warmed cache, never from the internet (D121).
	if (python && !capabilities.includes(FUNCTIONS_PYTHON_CAPABILITY))
		throw new ValidationError(
			`Node "${node.name}" cannot run Python functions yet: its Pyodide cache is not installed. Run \`sudo bun /opt/yoal/current/repo/scripts/install/pyodide.ts\` on the node (or upgrade it), then deploy again.`,
		);
}

/**
 * A Node.js process app runs on the node's pinned Node (D125), which the agent advertises as
 * `process-node`. Refuse the deploy instead of crash-looping a unit with no `node` on its PATH.
 */
export function assertNodeEngineTarget(ctx: CoreContext, nodeId: string): void {
	const node = ctx.db
		.select({ name: nodes.name, capabilitiesJson: nodes.capabilitiesJson })
		.from(nodes)
		.where(eq(nodes.id, nodeId))
		.get();
	if (node && nodeCapabilities(node.capabilitiesJson).includes(PROCESS_NODE_CAPABILITY)) return;
	throw new ValidationError(
		`Node "${node?.name ?? nodeId}" cannot run Node.js apps yet: its pinned Node.js is not installed. Run \`sudo bun /opt/yoal/current/repo/scripts/install/node.ts\` on the node (or upgrade it), then deploy again.`,
	);
}

/**
 * Whether containers on this node can use the endpoint gateway (D522). With `ORG_NETWORKS` each
 * container is on its organisation's network, whose gateway only an agent with
 * `endpoints-gateway-networks` serves; an older one listens on one fixed address they cannot reach.
 */
export function containerGatewayAt(ctx: CoreContext, nodeId: string): boolean {
	return (
		nodeHasCapability(ctx, nodeId, ENDPOINTS_GATEWAY_CAPABILITY) &&
		(!featureEnabled(ctx.config, 'ORG_NETWORKS') || nodeHasCapability(ctx, nodeId, ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY))
	);
}

/** The refusal for a container that would need the gateway to reach a database on another node. */
export const CONTAINER_GATEWAY_REFUSAL = 'its agent cannot serve the endpoint gateway to containers; update it first';

/** Why this node cannot run the workload, or null when it can (`canHost`). */
export function hostBlocker(ctx: CoreContext, nodeId: string, spec: WorkloadSpec, projectId?: string, nodeName?: string): string | null {
	// A node where another app holds this one's port can never take it (D225).
	if (projectId) {
		const conflict = nodePortConflict(ctx, projectId, spec, nodeId, nodeName);
		if (conflict) return conflict;
	}
	// With the gateway on, a container needs the node's forwarder and CA: an agent that does not
	// declare the capability cannot host one, wherever the move was planned (H24, mixed versions).
	if (spec.runtime === 'container' && featureEnabled(ctx.config, 'ENDPOINTS_GATEWAY')) {
		if (!nodeHasCapability(ctx, nodeId, ENDPOINTS_GATEWAY_CAPABILITY)) return 'its agent has no endpoint gateway';
		// Next to its databases a container keeps the direct route; anywhere else it needs the gateway.
		if (projectId && !containerGatewayAt(ctx, nodeId) && ctx.databases.attachedElsewhere(projectId, nodeId))
			return CONTAINER_GATEWAY_REFUSAL;
	}
	try {
		if (spec.runtime === 'function') assertFunctionTarget(ctx, nodeId, Boolean(spec.function && functionIsPython(spec.function)));
		if (spec.runtime === 'process' && spec.engine === 'node') assertNodeEngineTarget(ctx, nodeId);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : 'it cannot run this runtime';
	}
}

/** Can this node run the workload at all (a functions host, a Node.js runtime)? */
export function canHost(ctx: CoreContext, nodeId: string, spec: WorkloadSpec, projectId?: string): boolean {
	return hostBlocker(ctx, nodeId, spec, projectId) === null;
}
