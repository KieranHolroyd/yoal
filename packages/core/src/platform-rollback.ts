import {
	CONTROL_ROLLBACK_CAPABILITY,
	platformRollbackRequestSchema,
	type ControlRollbackResult,
	type ControlRollbackTask,
	type PlatformRollbackRequest,
	type PlatformRollbackView,
	type Principal,
} from '@yoal/contracts';
import { nodes, platformRollbacks } from '@yoal/db';
import { desc, eq, inArray, sql } from 'drizzle-orm';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, NotFoundError, ValidationError } from './errors.ts';
import { requirePlatformStepUp } from './iam/step-up.ts';
import { newId, parseJson } from './util.ts';

type RollbackRow = typeof platformRollbacks.$inferSelect;

/** A request the node has not picked up after this long is reported as failed. */
export const PLATFORM_ROLLBACK_PICKUP_MS = 10 * 60_000;

/** What the control plane knows about its own host's releases (from the updater's files). */
export interface PlatformRollbackFacts {
	/** The version this control plane runs. */
	runningVersion: string | null;
	/** The version `previous` points at, or null when there is none to go back to. */
	previousVersion: string | null;
}

/**
 * One-click platform rollback (D450).
 *
 * The control plane never rolls itself back: it records a request, and the agent on the node the
 * control plane runs on hands it to its root helper, which starts `yoal-update-self rollback` as a
 * transient systemd unit, outside every Yoal service. The updater then does what the command line
 * does (snapshot, swap `current` and `previous`, health-check, undo on failure) and writes the same
 * status file an update writes, which is how the dashboard shows progress across the restart.
 *
 * A request pauses any running fleet rollout after its current wave (`NodeRolloutService.hold`),
 * needs a dashboard session with a fresh step-up, and is audited. It is settled by the release
 * that answers afterwards: `done` when the control plane runs `toVersion`, `superseded` when it
 * runs anything else, `failed` when the node refused it or never picked it up.
 */
export class PlatformRollbackService {
	constructor(private readonly ctx: CoreContext) {}

	/** The latest request, settled against the running release first. */
	current(principal: Principal, facts: PlatformRollbackFacts): PlatformRollbackView | null {
		this.assertView(principal);
		this.settle(facts);
		const row = this.ctx.db.select().from(platformRollbacks).orderBy(desc(platformRollbacks.generation)).limit(1).get();
		return row ? this.view(row) : null;
	}

	/** The node that would run a rollback now, and whether its agent can; for the button. */
	target(): { nodeId: string; name: string; capable: boolean } | null {
		const nodeId = this.controlNodeId();
		if (!nodeId) return null;
		const row = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!row) return null;
		return { nodeId, name: row.name, capable: capabilities(row.capabilitiesJson).includes(CONTROL_ROLLBACK_CAPABILITY) };
	}

	request(principal: Principal, raw: PlatformRollbackRequest, facts: PlatformRollbackFacts): PlatformRollbackView {
		if (!this.ctx.platformIam.allows(principal, 'platform:updates') || principal.kind !== 'user')
			throw new CoreError(
				'forbidden',
				'Rolling the platform back needs a platform admin or operator signed in to the dashboard.',
				403,
			);
		requirePlatformStepUp(principal, 'platform:updates', this.ctx.now());
		const parsed = platformRollbackRequestSchema.safeParse(raw);
		if (!parsed.success) throw new ValidationError('Invalid rollback request.', parsed.error.issues);
		const { toVersion, database } = parsed.data;
		if (!facts.previousVersion)
			throw new ConflictError('This host has no previous release to go back to.');
		if (facts.previousVersion !== toVersion)
			throw new ConflictError(
				`The previous release on this host is ${facts.previousVersion}, not ${toVersion}. Reload the page and check again.`,
			);
		if (facts.runningVersion && facts.runningVersion === toVersion)
			throw new ConflictError(`This control plane already runs ${toVersion}.`);
		this.settle(facts);
		const open = this.openRow();
		if (open)
			throw new ConflictError(`A rollback to ${open.toVersion} is already ${open.state === 'started' ? 'running' : 'waiting for its node'}.`);
		const target = this.target();
		if (!target) throw new ConflictError('No node is registered for this control plane, so nothing can run the rollback.');
		if (!target.capable)
			throw new ConflictError(
				`The agent on ${target.name} cannot run a rollback from the dashboard yet. Run \`sudo yoal-update-self rollback\` on the server.`,
			);

		const now = this.ctx.now();
		const generation =
			(this.ctx.sqlite.query<{ n: number | null }, []>('SELECT max(generation) AS n FROM platform_rollbacks').get()?.n ?? 0) + 1;
		const pausedRolloutId = this.ctx.nodeRollouts.hold(`a platform rollback to ${toVersion} was requested`, principal);
		const row: RollbackRow = {
			id: newId('prb_'),
			generation,
			nodeId: target.nodeId,
			fromVersion: facts.runningVersion ?? 'unknown',
			toVersion,
			databaseMode: database,
			state: 'requested',
			error: null,
			pausedRolloutId,
			requestedBy: principal.userId,
			createdAt: now,
			updatedAt: now,
		};
		this.ctx.db.insert(platformRollbacks).values(row).run();
		this.ctx.audit.record({
			principal,
			action: 'platform.rollback',
			resource: 'platform',
			resourceId: row.id,
			args: {
				from: row.fromVersion,
				to: toVersion,
				database,
				node: target.name,
				pausedRollout: pausedRolloutId,
				verifiedBy: principal.verification?.class ?? null,
			},
			result: 'ok',
		});
		// The control node's agent picks it up on its next pull.
		this.ctx.nodes.bump();
		return this.view(row);
	}

	/** Desired state for a node: the open request, while it waits for this node and its agent can run it. */
	taskFor(node: { id: string; capabilitiesJson: string | null }): ControlRollbackTask | null {
		if (!capabilities(node.capabilitiesJson).includes(CONTROL_ROLLBACK_CAPABILITY)) return null;
		const row = this.openRow();
		if (!row || row.nodeId !== node.id || row.state !== 'requested') return null;
		return { generation: row.generation, toVersion: row.toVersion, database: row.databaseMode };
	}

	/** From the heartbeat: the agent handed the request to its helper, or could not. */
	report(nodeId: string, result: ControlRollbackResult | undefined): void {
		if (!result) return;
		const row = this.ctx.db.select().from(platformRollbacks).where(eq(platformRollbacks.generation, result.generation)).get();
		if (!row || row.nodeId !== nodeId || row.state !== 'requested') return;
		const state = result.started ? 'started' : 'failed';
		this.ctx.db
			.update(platformRollbacks)
			.set({ state, error: result.started ? null : (result.error ?? 'The node could not start the rollback.'), updatedAt: this.ctx.now() })
			.where(eq(platformRollbacks.id, row.id))
			.run();
		this.ctx.audit.record({
			action: result.started ? 'platform.rollback_started' : 'platform.rollback_failed',
			resource: 'platform',
			resourceId: row.id,
			args: { to: row.toVersion, node: nodeId, ...(result.error ? { error: result.error } : {}) },
			result: result.started ? 'ok' : 'error',
			...(result.error ? { error: result.error } : {}),
		});
		if (!result.started) this.ctx.nodes.bump();
	}

	/**
	 * Close open requests the running release answers: running `toVersion` is done, running neither
	 * version is superseded, and a request no node picked up in time failed.
	 */
	settle(facts: Pick<PlatformRollbackFacts, 'runningVersion'>): void {
		const now = this.ctx.now();
		const open = this.ctx.db
			.select()
			.from(platformRollbacks)
			.where(inArray(platformRollbacks.state, ['requested', 'started']))
			.all();
		for (const row of open) {
			const running = facts.runningVersion;
			let next: { state: RollbackRow['state']; error: string | null } | null = null;
			if (running && running === row.toVersion) next = { state: 'done', error: null };
			else if (running && running !== row.fromVersion && row.fromVersion !== 'unknown') next = { state: 'superseded', error: null };
			else if (row.state === 'requested' && now - row.createdAt > PLATFORM_ROLLBACK_PICKUP_MS)
				next = { state: 'failed', error: 'The node did not pick up the rollback within 10 minutes. Check its agent, or run `sudo yoal-update-self rollback` on the server.' };
			if (!next) continue;
			this.ctx.db
				.update(platformRollbacks)
				.set({ ...next, updatedAt: now })
				.where(eq(platformRollbacks.id, row.id))
				.run();
		}
	}

	view(row: RollbackRow): PlatformRollbackView {
		const node = this.ctx.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, row.nodeId)).get();
		return {
			id: row.id,
			generation: row.generation,
			nodeId: row.nodeId,
			nodeName: node?.name ?? row.nodeId,
			fromVersion: row.fromVersion,
			toVersion: row.toVersion,
			database: row.databaseMode,
			state: row.state,
			error: row.error,
			requestedBy: row.requestedBy,
			requestedAt: new Date(row.createdAt).toISOString(),
			updatedAt: new Date(row.updatedAt).toISOString(),
			pausedRolloutId: row.pausedRolloutId,
		};
	}

	private openRow(): RollbackRow | undefined {
		return this.ctx.db
			.select()
			.from(platformRollbacks)
			.where(sql`${platformRollbacks.state} IN ('requested', 'started')`)
			.orderBy(desc(platformRollbacks.generation))
			.get();
	}

	/**
	 * The node the control plane runs on: the lease holder when HA is on, else this process's own
	 * node (`YOAL_NODE_ID`), else the edge, which is where a single-node install runs it.
	 */
	controlNodeId(): string | null {
		const known = (id: string | null | undefined) =>
			id && this.ctx.db.select({ id: nodes.id }).from(nodes).where(eq(nodes.id, id)).get() ? id : null;
		const holder = this.ctx.controlPlane?.snapshot()?.lease.holderNodeId;
		return known(holder) ?? known(this.ctx.config.controlNodeId) ?? known(this.ctx.controlPlane?.nodeId) ?? this.ctx.workloads.edgeNode();
	}

	private assertView(principal: Principal): void {
		if (!this.ctx.platformIam.allows(principal, 'platform:updates') && !this.ctx.platformIam.allows(principal, 'platform:read'))
			throw new NotFoundError('Platform rollback');
	}
}

function capabilities(raw: string | null): string[] {
	const parsed = parseJson<unknown>(raw, []);
	return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
}
