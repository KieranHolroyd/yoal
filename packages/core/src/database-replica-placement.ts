import { nodes as nodesTable } from '@yoal/db';
import {
	DATABASE_REPLICAS_CAPABILITY,
	DB_MEMBER_CAPABILITY,
	PITR_REWIND_CAPABILITY,
	type ReplicaSpread,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import type { DatabaseRow } from './databases.ts';
import { CoreError } from './errors.ts';
import type { NodeView } from './nodes.ts';

/**
 * Where new read replicas of a database go (docs/DATABASES.md §18, D256). One rule for every
 * surface that adds replicas without naming a node: `replicas` on create, `replica add` without
 * `--node`, and a blueprint's `replicas` (HA-PLAN §8).
 */

/** The primary as placement sees it: an existing row, or the node `create` has just chosen. */
export type ReplicaPlacementPrimary = Pick<DatabaseRow, 'nodeId' | 'diskId' | 'storageMb' | 'name'>;

export interface ReplicaPlacementInput {
	/** Undefined while the database does not exist yet (a blueprint plan); only the count is checked. */
	row: ReplicaPlacementPrimary | undefined;
	nodes: NodeView[];
	/** Nodes that already hold a live replica. */
	liveReplicas: string[];
	/** Nodes whose previous replica is still being removed: `add` refuses them. */
	removingOn: string[];
	count: number;
	spread: ReplicaSpread | undefined;
	memoryMb: number;
	pitr: boolean;
	/** The storage target new replicas use; omitted keeps the primary's kind of disk. */
	storage?: string;
}

/** Every node, as the services see it, in name order. */
export function replicaFleet(ctx: CoreContext): NodeView[] {
	return ctx.db
		.select()
		.from(nodesTable)
		.all()
		.map((row) => ctx.nodes.view(row))
		.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Nodes for new replicas: online data nodes whose agent runs replicas and that have an overlay
 * address, never the primary's node or one that already holds a replica, each in a new failure
 * domain under `spread` (`node`, the default, or `zone`; `region` is treated as `zone`), with room
 * for a full copy. Chosen in a stable order (zone, then name), so the same live state always picks
 * the same nodes. A replica on the primary's own node (read scaling only) is never picked: it has
 * to be asked for by name.
 */
export function pickReplicaNodes(ctx: CoreContext, input: ReplicaPlacementInput): { nodes: NodeView[]; problem: string | null } {
	const spread = input.spread === 'zone' || input.spread === 'region' ? 'zone' : 'node';
	const free = new Map(ctx.workloads.placementCandidates().map((candidate) => [candidate.id, candidate.sliceMemoryMb - candidate.reservedMemoryMb]));
	const eligible = input.nodes
		.filter(
			(node) =>
				node.status === 'online' &&
				node.roles.includes('data') &&
				node.capabilities.includes(DATABASE_REPLICAS_CAPABILITY) &&
				node.privateAddress !== null &&
				(free.get(node.id) ?? 0) >= input.memoryMb &&
				// `pitrRewindForNode`'s capability rule; the PITR_REWIND flag is refused on its own.
				(!input.pitr || node.capabilities.includes(PITR_REWIND_CAPABILITY) || node.capabilities.includes(DB_MEMBER_CAPABILITY)),
		)
		.sort((a, b) => a.zone.localeCompare(b.zone) || a.name.localeCompare(b.name));
	const domain = (node: Pick<NodeView, 'id' | 'zone'>) => (spread === 'zone' ? node.zone : node.id);
	const byId = new Map(input.nodes.map((node) => [node.id, node]));
	const need = `${plural(input.count, 'more replica')} with spread: ${spread}`;
	const rule = `an online data node that advertises "${DATABASE_REPLICAS_CAPABILITY}"${input.pitr ? ' and "pitr-rewind"' : ''}, has an overlay address and ${input.memoryMb} MB free`;
	if (!input.row) {
		// The primary's node is chosen when the database is created; the replicas need their own domains besides it.
		const domains = new Set(eligible.map(domain)).size;
		if (domains < input.count + 1)
			return {
				nodes: [],
				problem: `The primary and ${need} need ${input.count + 1} different ${spread === 'zone' ? 'zones' : 'nodes'}, each with ${rule}; the fleet has ${domains}.`,
			};
		return { nodes: [], problem: null };
	}
	const primary = byId.get(input.row.nodeId);
	if (!primary?.capabilities.includes(DATABASE_REPLICAS_CAPABILITY))
		return { nodes: [], problem: `The agent on "${primary?.name ?? input.row.nodeId}" is too old to run database replicas (it does not advertise "${DATABASE_REPLICAS_CAPABILITY}"). Update it first.` };
	if (!primary.privateAddress)
		return { nodes: [], problem: `The primary's node "${primary.name}" has no managed overlay address, so a replica on another node cannot reach it.` };
	const row = input.row;
	const members = [row.nodeId, ...input.liveReplicas];
	const taken = new Set([...members, ...input.removingOn]);
	const used = new Set(members.map((id) => domain(byId.get(id) ?? { id, zone: id })));
	const chosen: NodeView[] = [];
	const unusable: string[] = [];
	const target = input.storage ?? ctx.disks.targetOf(row.diskId);
	for (const node of eligible) {
		if (chosen.length === input.count) break;
		if (taken.has(node.id) || used.has(domain(node))) continue;
		// The disk `add` would pick on that node: the primary's kind of disk (or the one asked for), with room for a copy.
		const disk = refusalOf(() => ctx.disks.pick(ctx.disks.plan('databases', target, node.id), node.id, row.storageMb));
		if (disk) {
			unusable.push(disk);
			continue;
		}
		chosen.push(node);
		used.add(domain(node));
	}
	if (chosen.length < input.count)
		return {
			nodes: [],
			problem: `${need} need${input.count === 1 ? 's' : ''} ${input.count} ${spread === 'zone' ? 'zones' : 'nodes'} not yet used by "${row.name}", each with ${rule}; ${chosen.length} ${chosen.length === 1 ? 'is' : 'are'} available.${unusable.length ? ` Not usable: ${unusable.join(' ')}` : ''}`,
		};
	return { nodes: chosen, problem: null };
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** The message a gate throws, or null. Only `CoreError`s are refusals; anything else is a bug. */
function refusalOf(check: () => void): string | null {
	try {
		check();
		return null;
	} catch (error) {
		if (error instanceof CoreError) return error.message;
		throw error;
	}
}
