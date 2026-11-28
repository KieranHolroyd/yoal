/**
 * What a node drain is doing (docs/CLUSTERING.md §3.9, D271).
 *
 * A drain cordons the node: it gets no new placements. The failover controller then moves what can
 * move, in this order on every tick:
 * - app copies, through the shared move path (§3.10);
 * - database read replicas: a new replica is added on another node and the old one is removed
 *   once the new one streams;
 * - database primaries: a planned switchover to a streaming replica on another node.
 *
 * Anything left is listed with why, so the operator knows what still holds the node.
 */

/** What an item is. */
export type NodeDrainItemKind = 'app' | 'database' | 'database-replica' | 'storage' | 'volume' | 'project';

/**
 * `moving`: the drain is moving it now. `waiting`: the drain will move it, but something else
 * has to finish first (a rate limit, a switchover, a replica catching up). `blocked`: the drain
 * cannot move it; `detail` says what a person has to do.
 */
export type NodeDrainItemState = 'moving' | 'waiting' | 'blocked';

export interface NodeDrainItem {
	kind: NodeDrainItemKind;
	/** The project slug, database or storage name, or volume name. */
	name: string;
	state: NodeDrainItemState;
	detail: string;
}

export interface NodeDrainReport {
	nodeId: string;
	draining: boolean;
	/** True once nothing the drain knows about is left on the node. */
	clear: boolean;
	items: NodeDrainItem[];
}
