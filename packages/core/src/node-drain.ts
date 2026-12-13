import { and, desc, eq, gte, inArray, isNull } from 'drizzle-orm';
import {
	appVolumes,
	databaseFailovers,
	databaseReplicas,
	databases,
	failoverEvents,
	nodes,
	projects,
	storageInstances,
} from '@yoal/db';
import { databaseReplicaReadable, type ActivityStep, type NodeDrainItem, type NodeDrainReport, type Principal } from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { CoreError } from './errors.ts';
import type { FailoverFence } from './failover-service.ts';
import { buildSystemPrincipal } from './iam/system.ts';

type NodeRow = typeof nodes.$inferSelect;

/** `<nodeId>:<started ms>`: one activity per drain, so a second drain is a new row. */
function drainNodeId(sourceId: string): string {
	return sourceId.slice(0, sourceId.lastIndexOf(':'));
}

/** Message, steps and item progress for a drain activity. `total` only grows. */
function drainProgress(
	report: NodeDrainReport,
	total: number | null,
): { message: string; steps: ActivityStep[]; progress: { done: number; total: number } } {
	const left = report.items.length;
	const count = (state: NodeDrainItem['state']) => report.items.filter((item) => item.state === state).length;
	const parts = [`${count('moving')} moving`, `${count('waiting')} waiting`, `${count('blocked')} blocked`].filter((part) => !part.startsWith('0 '));
	const max = Math.max(total ?? 0, left);
	return {
		message: left === 0 ? 'Nothing left on the node.' : `${left} left${parts.length ? ` (${parts.join(', ')})` : ''}`,
		steps: report.items.map((item, index) => ({
			key: `${item.kind}:${item.name}:${index}`,
			label: `${item.name}: ${item.detail}`,
			state: item.state === 'moving' ? 'running' : item.state === 'blocked' ? 'failed' : 'pending',
		})),
		progress: { done: max - left, total: max },
	};
}
type DatabaseRow = typeof databases.$inferSelect;
type ReplicaRow = typeof databaseReplicas.$inferSelect;

/** Replacement replicas copying at once, fleet-wide: each one is a full `pg_basebackup`. */
export const DRAIN_REPLICA_CONCURRENCY = 2;
/** A switchover off a draining node that failed is not tried again for this long. */
export const DRAIN_SWITCHOVER_RETRY_MS = 10 * 60_000;
const OPEN_MOVE = ['queued', 'blocked', 'in-progress'] as const;

/** One thing on a draining node, and what the drain would do about it on this tick. */
interface Evaluated {
	item: NodeDrainItem;
	act?: () => Promise<void> | void;
}

/**
 * The database half of a node drain (docs/CLUSTERING.md §3.9, D271). App copies move through the
 * failover controller's own replica tick (§3.10); this service handles what that tick does not:
 *
 * - **Read replicas.** For each live replica on a draining node, add a replacement on another node
 *   (`database_replicas.replaces_id`), and remove the old one once the replacement streams. At
 *   most `DRAIN_REPLICA_CONCURRENCY` replacements copy at once.
 * - **Primaries.** A planned switchover to a streaming replica on a node that is not draining. The
 *   old primary comes back as a replica on the draining node, which the step above then replaces.
 *
 * It runs inside the failover tick, so only the lease holder acts, and it checks the fence before
 * every change. `report` says the same thing without acting, plus what a drain never moves.
 */
export class NodeDrainService {
	/** The last refusal per item key, so the report can say why something is stuck. */
	readonly #lastError = new Map<string, string>();

	constructor(private readonly ctx: CoreContext) {}

	async tick(now: number, fence: FailoverFence): Promise<void> {
		const draining = this.#drainingNodes();
		if (draining.length === 0) {
			this.#lastError.clear();
			this.mirror();
			return;
		}
		const budget = { copying: this.#copyingReplacements() };
		const seen = new Set<string>();
		for (const node of draining) {
			for (const { key, evaluated } of this.#evaluateDatabases(node, now, budget)) {
				seen.add(key);
				if (!evaluated.act) continue;
				if (!fence.holds()) return;
				try {
					await evaluated.act();
					this.#lastError.delete(key);
				} catch (error) {
					if (!(error instanceof CoreError)) throw error;
					this.#lastError.set(key, error.message);
				}
			}
		}
		for (const key of this.#lastError.keys()) if (!seen.has(key)) this.#lastError.delete(key);
		this.mirror();
	}

	// ---------------------------------------------------------------- activities (D315)

	/** A drain someone started: one `node-drain` activity until the node is clear or resumed. */
	startActivity(principal: Principal, node: Pick<NodeRow, 'id' | 'name'>): void {
		const inbox = this.ctx.inbox;
		if (!inbox) return;
		if (inbox.activities.openFor('node-drain').some((open) => drainNodeId(open.sourceId) === node.id)) return;
		const report = this.report(node.id);
		inbox.activities.track({
			source: 'node-drain',
			sourceId: `${node.id}:${this.ctx.now()}`,
			kind: 'node.drain',
			title: `Drain ${node.name}`,
			orgId: null,
			visibility: 'platform',
			status: 'running',
			...drainProgress(report, null),
			subject: { kind: 'node', id: node.id, label: node.name },
			actor: { type: 'user', id: principal.userId },
			href: '/nodes',
		});
	}

	/**
	 * Bring every open drain activity up to date: progress from the report, done once the node is
	 * clear, cancelled once it is no longer draining. Runs on every failover tick and on resume.
	 */
	mirror(): void {
		const inbox = this.ctx.inbox;
		if (!inbox) return;
		for (const open of inbox.activities.openFor('node-drain')) {
			const nodeId = drainNodeId(open.sourceId);
			const node = this.ctx.db.select({ name: nodes.name, status: nodes.status }).from(nodes).where(eq(nodes.id, nodeId)).get();
			if (!node || node.status !== 'draining') {
				inbox.activities.update('node-drain', open.sourceId, {
					status: 'cancelled',
					message: node ? `Drain stopped: ${node.name} takes work again.` : 'Drain stopped: the node was removed.',
				});
				continue;
			}
			const report = this.report(nodeId);
			if (report.clear) {
				inbox.activities.update('node-drain', open.sourceId, {
					status: 'succeeded',
					message: `${node.name} is clear. It is safe to take it offline.`,
					progress: { done: open.total ?? 0, total: open.total ?? 0 },
				});
				continue;
			}
			const blocked = report.items.some((item) => item.state === 'blocked');
			inbox.activities.update('node-drain', open.sourceId, {
				status: blocked && report.items.every((item) => item.state !== 'moving') ? 'waiting' : 'running',
				...drainProgress(report, open.total),
			});
		}
	}

	/** What is still on the node and what the drain is doing about each. Never changes anything. */
	report(nodeId: string): NodeDrainReport {
		const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node) return { nodeId, draining: false, clear: true, items: [] };
		const now = this.ctx.now();
		const budget = { copying: this.#copyingReplacements() };
		const apps = this.#appItems(node);
		const appNames = new Set(apps.map((item) => item.name.split(' ')[0]));
		const items = [
			...apps,
			...this.#evaluateDatabases(node, now, budget).map(({ evaluated }) => evaluated.item),
			// A pinned project with a copy here already shows as that blocked copy.
			...this.#stayingItems(node).filter((item) => item.kind !== 'project' || !appNames.has(item.name)),
		];
		return { nodeId, draining: node.status === 'draining', clear: items.length === 0, items };
	}

	// ---------------------------------------------------------------- databases

	#evaluateDatabases(node: NodeRow, now: number, budget: { copying: number }): Array<{ key: string; evaluated: Evaluated }> {
		const out: Array<{ key: string; evaluated: Evaluated }> = [];
		const nodesById = new Map(this.ctx.db.select().from(nodes).all().map((row) => [row.id, row]));
		const primaries = this.ctx.db
			.select()
			.from(databases)
			.where(and(eq(databases.nodeId, node.id), isNull(databases.deletedAt)))
			.all();
		for (const database of primaries) {
			const key = `primary:${database.id}`;
			out.push({ key, evaluated: this.#withError(key, this.#evaluatePrimary(database, node, nodesById, now)) });
		}
		const replicas = this.ctx.db
			.select()
			.from(databaseReplicas)
			.where(and(eq(databaseReplicas.nodeId, node.id), isNull(databaseReplicas.removingAt)))
			.all();
		for (const replica of replicas) {
			const database = this.ctx.db.select().from(databases).where(eq(databases.id, replica.databaseId)).get();
			if (!database || database.deletedAt !== null) continue;
			const key = `replica:${replica.id}`;
			out.push({ key, evaluated: this.#withError(key, this.#evaluateReplica(replica, database, nodesById, budget)) });
		}
		return out;
	}

	/** A refusal from the last attempt turns a pending action into a blocked item; the tick still retries it. */
	#withError(key: string, evaluated: Evaluated): Evaluated {
		const error = this.#lastError.get(key);
		if (!error || !evaluated.act) return evaluated;
		return { ...evaluated, item: { ...evaluated.item, state: 'blocked', detail: error } };
	}

	#evaluateReplica(
		replica: ReplicaRow,
		database: DatabaseRow,
		nodesById: Map<string, NodeRow>,
		budget: { copying: number },
	): Evaluated {
		const base = { kind: 'database-replica' as const, name: database.name };
		const principal = buildSystemPrincipal('system:drain', database.orgId);
		if (this.ctx.databaseReplicas.isFailingOver(database.id))
			return { item: { ...base, state: 'waiting', detail: `"${database.name}" is switching over or failing over; the replica moves after that.` } };
		const replacement = this.ctx.db
			.select()
			.from(databaseReplicas)
			.where(and(eq(databaseReplicas.replacesId, replica.id), isNull(databaseReplicas.removingAt)))
			.get();
		if (replacement) {
			const where = nodesById.get(replacement.nodeId)?.name ?? replacement.nodeId;
			if (replacement.status === 'streaming' && replacement.primaryGeneration === database.primaryGeneration)
				return {
					item: { ...base, state: 'moving', detail: `The new replica on ${where} is streaming; removing this one.` },
					act: () => {
						this.ctx.databaseReplicas.remove(principal, database.name, replica.id);
					},
				};
			if (replacement.status === 'pending' || replacement.status === 'lagging')
				return { item: { ...base, state: 'moving', detail: `Copying to a new replica on ${where} (${replacement.status}).` } };
			return {
				item: {
					...base,
					state: 'blocked',
					detail: `The new replica on ${where} is ${replacement.status}${replacement.message ? `: ${replacement.message}` : ''}. Remove it to let the drain try another node.`,
				},
			};
		}
		if (budget.copying >= DRAIN_REPLICA_CONCURRENCY)
			return {
				item: {
					...base,
					state: 'waiting',
					detail: `Waiting for other replicas to finish copying (${DRAIN_REPLICA_CONCURRENCY} at a time).`,
				},
			};
		budget.copying += 1;
		return {
			item: { ...base, state: 'waiting', detail: 'A replacement replica is added on another node on the next controller tick.' },
			act: () => {
				this.ctx.databaseReplicas.add(principal, database.name, { mode: replica.mode }, { replaces: replica.id });
			},
		};
	}

	#evaluatePrimary(database: DatabaseRow, node: NodeRow, nodesById: Map<string, NodeRow>, now: number): Evaluated {
		const base = { kind: 'database' as const, name: database.name };
		const active = this.ctx.db
			.select()
			.from(databaseFailovers)
			.where(and(eq(databaseFailovers.databaseId, database.id), inArray(databaseFailovers.status, ['pending', 'promoting'])))
			.get();
		if (active)
			return {
				item: {
					...base,
					state: 'moving',
					detail: `Switching the primary over to ${nodesById.get(active.toNodeId ?? '')?.name ?? 'another node'}.`,
				},
			};
		if (database.engine !== 'postgres')
			return {
				item: {
					...base,
					state: 'blocked',
					detail: 'Only Postgres primaries switch over during a drain. Move the database (it stops while it copies), or delete it.',
				},
			};
		const failed = this.ctx.db
			.select()
			.from(databaseFailovers)
			.where(
				and(
					eq(databaseFailovers.databaseId, database.id),
					eq(databaseFailovers.fromNodeId, node.id),
					eq(databaseFailovers.kind, 'switchover'),
					inArray(databaseFailovers.status, ['failed', 'rolled-back']),
					gte(databaseFailovers.startedAt, now - DRAIN_SWITCHOVER_RETRY_MS),
				),
			)
			.orderBy(desc(databaseFailovers.startedAt))
			.get();
		if (failed)
			return {
				item: {
					...base,
					state: 'blocked',
					detail: `The last switchover failed${failed.reason ? `: ${failed.reason}` : ''}. The drain tries again ${Math.ceil((failed.startedAt + DRAIN_SWITCHOVER_RETRY_MS - now) / 60_000)} min after it.`,
				},
			};
		const elsewhere = this.ctx.databaseReplicas
			.rowsFor(database.id)
			.filter((row) => !row.removingAt && row.nodeId !== node.id && nodesById.get(row.nodeId)?.status === 'online');
		const ready = elsewhere
			.filter((row) => databaseReplicaReadable(row.status) && row.primaryGeneration === database.primaryGeneration)
			.sort((a, b) => (a.lagBytes ?? Number.MAX_SAFE_INTEGER) - (b.lagBytes ?? Number.MAX_SAFE_INTEGER))[0];
		if (ready) {
			const where = nodesById.get(ready.nodeId)?.name ?? ready.nodeId;
			return {
				item: { ...base, state: 'waiting', detail: `Switching the primary over to the replica on ${where}.` },
				act: async () => {
					await this.ctx.databaseMembers.switchover(buildSystemPrincipal('system:drain', database.orgId), database.name, {
						replicaId: ready.id,
						confirm: true,
					});
				},
			};
		}
		const coming = elsewhere.find((row) => row.status === 'pending' || row.status === 'lagging');
		if (coming)
			return {
				item: {
					...base,
					state: 'waiting',
					detail: `Waiting for the replica on ${nodesById.get(coming.nodeId)?.name ?? coming.nodeId} to stream, then the primary switches over to it.`,
				},
			};
		return {
			item: {
				...base,
				state: 'blocked',
				detail: 'No replica on another node to switch over to. Add a replica on another node and the drain switches over to it, or move the database (it stops while it copies).',
			},
		};
	}

	// ---------------------------------------------------------------- apps and what never moves

	/** App copies on the node, read from the failover controller's move rows (§3.10). */
	#appItems(node: NodeRow): NodeDrainItem[] {
		const copies = this.ctx.workloads.replicaCopies().filter((copy) => copy.nodeId === node.id);
		if (copies.length === 0) return [];
		const events = this.ctx.db
			.select()
			.from(failoverEvents)
			.where(and(eq(failoverEvents.kind, 'replica'), inArray(failoverEvents.subjectId, copies.map((copy) => copy.id))))
			.orderBy(desc(failoverEvents.detectedAt))
			.all();
		return copies.map((copy): NodeDrainItem => {
			const name = copy.single ? copy.projectSlug : `${copy.projectSlug} (copy ${copy.replicaIndex + 1})`;
			const open = events.find((event) => event.subjectId === copy.id && (OPEN_MOVE as readonly string[]).includes(event.status));
			if (open?.status === 'in-progress') return { kind: 'app', name, state: 'moving', detail: open.reason ?? 'Moving.' };
			if (open?.status === 'queued') return { kind: 'app', name, state: 'waiting', detail: open.reason ?? 'Queued to move.' };
			if (open?.status === 'blocked') return { kind: 'app', name, state: 'blocked', detail: open.reason ?? 'Cannot move.' };
			const last = events.find((event) => event.subjectId === copy.id && event.fromNodeId === node.id);
			if (last && (last.status === 'expired' || last.status === 'failed'))
				return { kind: 'app', name, state: 'blocked', detail: last.reason ?? `The last move ${last.status}.` };
			return { kind: 'app', name, state: 'waiting', detail: 'Queued to move on the next controller tick.' };
		});
	}

	/** Storage, app volumes and pinned projects: a drain never moves these by itself. */
	#stayingItems(node: NodeRow): NodeDrainItem[] {
		const items: NodeDrainItem[] = [];
		for (const store of this.ctx.db
			.select({ name: storageInstances.name })
			.from(storageInstances)
			.where(and(eq(storageInstances.nodeId, node.id), isNull(storageInstances.deletedAt)))
			.all())
			items.push({
				kind: 'storage',
				name: store.name,
				state: 'blocked',
				detail: 'Storage does not move during a drain. Move it (it stops while it copies), or delete it.',
			});
		for (const volume of this.ctx.db
			.select({ name: appVolumes.name })
			.from(appVolumes)
			.where(and(eq(appVolumes.nodeId, node.id), isNull(appVolumes.deletedAt)))
			.all())
			items.push({
				kind: 'volume',
				name: volume.name,
				state: 'blocked',
				detail: 'App volumes move only with their app, when a person moves it (Move with volumes), or are deleted.',
			});
		for (const project of this.ctx.db
			.select({ slug: projects.slug })
			.from(projects)
			.where(and(eq(projects.placement, node.id), isNull(projects.deletedAt)))
			.all())
			items.push({
				kind: 'project',
				name: project.slug,
				state: 'blocked',
				detail: "Pinned to this node in the project's placement. Change the placement to let it move.",
			});
		return items;
	}

	// ---------------------------------------------------------------- helpers

	#drainingNodes(): NodeRow[] {
		return this.ctx.db.select().from(nodes).where(eq(nodes.status, 'draining')).all();
	}

	/** Replacement replicas still copying, fleet-wide. */
	#copyingReplacements(): number {
		return this.ctx.db
			.select({ id: databaseReplicas.id, status: databaseReplicas.status, replacesId: databaseReplicas.replacesId })
			.from(databaseReplicas)
			.where(isNull(databaseReplicas.removingAt))
			.all()
			.filter((row) => row.replacesId !== null && (row.status === 'pending' || row.status === 'lagging'))
			.length;
	}
}
