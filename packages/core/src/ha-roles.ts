import { haRoleTokens, type HaNodeRoles, type HaRolesView, type Principal } from '@yoal/contracts';
import { nodes as nodesTable } from '@yoal/db';
import type { CoreContext } from './context.ts';
import { CoreError } from './errors.ts';
import { rolesFor } from './nodes.ts';
import { parseJson } from './util.ts';

/** The `settings` key holding the last role snapshot and the last change (D444). */
export const HA_ROLES_SETTING = 'ha.roles.snapshot';

/** What the change detector compares: who holds the control plane, and where each primary runs. */
export interface HaRoleSnapshot {
	at: number;
	/** nodeId → control role (`primary`, `standby`, …). */
	control: Record<string, string>;
	/** databaseId → node id of its primary. */
	primaries: Record<string, string>;
	/** nodeId → role tokens (`haRoleTokens`), for the before/after shown on a changed node. */
	tokens: Record<string, string[]>;
	/** The last change seen, kept until the next one. */
	lastChange: HaRoleChange | null;
}

export interface HaRoleChange {
	at: number;
	/** One sentence per move: "main: primary moved from node-a to node-b". */
	reasons: string[];
	nodes: Array<{ nodeId: string; before: string[]; after: string[] }>;
}

/**
 * The moves between two snapshots that count as a role change (D444): a control node whose
 * control role changed (standby → primary, primary → standby), and a database whose primary moved
 * to another node. A database or node that appeared or went away, a replica added or removed, and
 * a standby joining are ordinary operations, not a failover, and are not reported.
 */
export function haRoleChanges(
	before: Pick<HaRoleSnapshot, 'control' | 'primaries' | 'tokens'>,
	after: Pick<HaRoleSnapshot, 'control' | 'primaries' | 'tokens'>,
	names: ReadonlyMap<string, string> = new Map(),
	databaseNames: ReadonlyMap<string, string> = new Map(),
): { reasons: string[]; nodeIds: string[] } {
	const name = (id: string) => names.get(id) ?? id;
	const reasons: string[] = [];
	const touched = new Set<string>();
	for (const [nodeId, role] of Object.entries(after.control)) {
		const was = before.control[nodeId];
		if (was === undefined || was === role) continue;
		reasons.push(`${name(nodeId)}: control plane ${was} → ${role}`);
		touched.add(nodeId);
	}
	for (const [databaseId, nodeId] of Object.entries(after.primaries)) {
		const was = before.primaries[databaseId];
		if (was === undefined || was === nodeId) continue;
		reasons.push(`${databaseNames.get(databaseId) ?? databaseId}: primary moved from ${name(was)} to ${name(nodeId)}`);
		touched.add(was);
		touched.add(nodeId);
	}
	return { reasons, nodeIds: [...touched].sort() };
}

/**
 * The HA role map (D444): per node, its control-plane role and the database primaries and replicas
 * it holds, with the arbiter beside them, and which nodes changed role in the last failover.
 * `view` only reads; `track` (the maintenance sweep) compares the roles with the stored snapshot and
 * records a change as a platform activity in the notification centre.
 */
export class HaRolesService {
	constructor(private readonly ctx: CoreContext) {}

	view(principal: Principal): HaRolesView {
		if (!this.ctx.platformIam.canView(principal))
			throw new CoreError('forbidden', 'Only a platform admin role can read the HA roles.', 403);
		const current = this.#current();
		const stored = this.#stored();
		const change = stored?.lastChange ?? null;
		const changed = new Map((change?.nodes ?? []).map((node) => [node.nodeId, node]));
		const arbiter = this.ctx.haDoctor.arbiterStatus();
		const controlStandby = this.ctx.controlPlane.enabled();
		return {
			arbiter: controlStandby || arbiter ? (arbiter ? { kind: arbiter.kind, ok: arbiter.ok, detail: arbiter.detail } : { kind: 'not probed yet', ok: null, detail: null }) : null,
			controlStandby,
			nodes: current.nodes.map((node) => {
				const moved = changed.get(node.nodeId);
				return {
					...node,
					changed: moved && change ? { at: new Date(change.at).toISOString(), before: moved.before, after: moved.after } : null,
				};
			}),
			lastChangeAt: change ? new Date(change.at).toISOString() : null,
			generatedAt: new Date(this.ctx.now()).toISOString(),
		};
	}

	/**
	 * Compare the roles now with the last snapshot; on a change, store it and record one activity
	 * (`system`, kind `ha.role-change`, platform visibility). The first run only stores a baseline.
	 * Returns the change, if any. Never throws into the caller's sweep.
	 */
	track(): HaRoleChange | null {
		try {
			const now = this.ctx.now();
			const current = this.#current();
			const stored = this.#stored();
			const next: HaRoleSnapshot = {
				at: now,
				control: current.control,
				primaries: current.primaries,
				tokens: current.tokens,
				lastChange: stored?.lastChange ?? null,
			};
			if (!stored) {
				this.#store(next);
				return null;
			}
			const names = new Map(current.nodes.map((node) => [node.nodeId, node.name]));
			const { reasons, nodeIds } = haRoleChanges(stored, current, names, current.databaseNames);
			if (reasons.length === 0) {
				// Keep the snapshot current (new databases, joined standbys) without calling it a change.
				if (JSON.stringify(stored.tokens) !== JSON.stringify(current.tokens) || JSON.stringify(stored.primaries) !== JSON.stringify(current.primaries) || JSON.stringify(stored.control) !== JSON.stringify(current.control))
					this.#store(next);
				return null;
			}
			const change: HaRoleChange = {
				at: now,
				reasons,
				nodes: nodeIds.map((nodeId) => ({ nodeId, before: stored.tokens[nodeId] ?? [], after: current.tokens[nodeId] ?? [] })),
			};
			this.#store({ ...next, lastChange: change });
			this.ctx.inbox?.activities.track({
				source: 'system',
				sourceId: `ha-roles:${now}`,
				kind: 'ha.role-change',
				title: nodeIds.length === 1 ? `HA roles changed on ${names.get(nodeIds[0]!) ?? nodeIds[0]}` : `HA roles changed on ${nodeIds.length} nodes`,
				orgId: null,
				visibility: 'platform',
				status: 'succeeded',
				message: reasons.join('; ').slice(0, 1_000),
				subject: { kind: 'platform', id: 'ha', label: 'High availability' },
				actor: { type: 'system', id: null, name: 'HA roles' },
				href: '/topology',
			});
			return change;
		} catch (error) {
			console.error('[ha-roles] tracking failed:', (error as Error).message);
			return null;
		}
	}

	#current(): {
		nodes: Array<Omit<HaNodeRoles, 'changed'>>;
		control: Record<string, string>;
		primaries: Record<string, string>;
		tokens: Record<string, string[]>;
		databaseNames: Map<string, string>;
	} {
		const rows = this.ctx.db.select().from(nodesTable).all().sort((a, b) => a.name.localeCompare(b.name));
		const control: Record<string, string> = {};
		if (this.ctx.controlPlane.enabled()) {
			for (const entry of this.ctx.controlPlane.status()) control[entry.nodeId] = entry.role;
		} else {
			// One control plane, no lease: the only node with the control role is its primary.
			const hosts = rows.filter((row) => rolesFor(row).includes('control'));
			if (hosts.length === 1) control[hosts[0]!.id] = 'primary';
		}
		const databases = this.ctx.sqlite
			.query<{ id: string; name: string; node_id: string | null }, []>('SELECT id, name, node_id FROM databases WHERE deleted_at IS NULL ORDER BY name')
			.all();
		const databaseNames = new Map(databases.map((db) => [db.id, db.name]));
		const replicas = this.ctx.sqlite
			.query<{ database_id: string; node_id: string; status: string }, []>(
				'SELECT database_id, node_id, status FROM database_replicas WHERE removing_at IS NULL ORDER BY database_id',
			)
			.all();
		const primaries: Record<string, string> = {};
		for (const db of databases) if (db.node_id) primaries[db.id] = db.node_id;
		const tokens: Record<string, string[]> = {};
		const nodes = rows.map((row) => {
			const entry = {
				nodeId: row.id,
				name: row.name,
				control: control[row.id] ?? null,
				databasePrimaries: databases.filter((db) => db.node_id === row.id).map((db) => ({ id: db.id, name: db.name })),
				databaseReplicas: replicas
					.filter((replica) => replica.node_id === row.id && databaseNames.has(replica.database_id))
					.map((replica) => ({ id: replica.database_id, name: databaseNames.get(replica.database_id)!, status: replica.status })),
			};
			const held = haRoleTokens(entry);
			if (held.length > 0) tokens[row.id] = held;
			return entry;
		});
		return { nodes, control, primaries, tokens, databaseNames };
	}

	#stored(): HaRoleSnapshot | null {
		const row = this.ctx.sqlite.query<{ value: string }, [string]>('SELECT value FROM settings WHERE key = ?').get(HA_ROLES_SETTING);
		const parsed = parseJson<HaRoleSnapshot | null>(row?.value ?? null, null);
		return parsed && typeof parsed === 'object' && parsed.control && parsed.primaries && parsed.tokens ? parsed : null;
	}

	#store(snapshot: HaRoleSnapshot): void {
		this.ctx.sqlite.run(
			'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
			[HA_ROLES_SETTING, JSON.stringify(snapshot), this.ctx.now()],
		);
	}
}
