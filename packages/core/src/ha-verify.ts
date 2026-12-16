import {
	HA_VERIFY_DEADLINE_MS,
	HA_VERIFY_STANDBY_FRESH_MS,
	type HaVerifyCheck,
	type HaVerifyCheckStatus,
	type HaVerifyState,
	type HaVerifyView,
	type Principal,
} from '@yoal/contracts';
import { controlState, haVerifications, nodes } from '@yoal/db';
import { desc, eq } from 'drizzle-orm';
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, NotFoundError } from './errors.ts';
import { OFFLINE_AFTER_MS, maintenanceFor } from './nodes.ts';
import { newId, parseJson } from './util.ts';

type VerifyRow = typeof haVerifications.$inferSelect;

/**
 * What a revert writes back. `profile`: the cluster settings the Apply step changed, with their
 * values from before (a `cluster.update` patch). `flags`: the YOAL_FEATURE_* lines to set and unset
 * so yoal.env reads as it did before Turn on (the control-plane layer queues it, as Turn on did).
 */
export type HaVerifyRevert =
	| { kind: 'profile'; cluster: Record<string, unknown>; summary: string }
	| { kind: 'flags'; set: Record<string, string>; unset: string[]; summary: string };

/** The self-update probe the control plane runs (it owns the updater's files). */
export interface HaVerifySelfUpdateProbe {
	status: Exclude<HaVerifyCheckStatus, 'pending'>;
	detail: string;
}

export interface HaVerifyFacts {
	now: number;
	baseline: number;
	nodes: Array<{ id: string; name: string; status: string; lastHeartbeatAt: number | null; actualStateVersion: number | null; maintenance: boolean }>;
	selfUpdate: HaVerifySelfUpdateProbe;
	/** Whether a standby control plane is expected (CONTROL_STANDBY on, or the control plane plane is `ha`). */
	standbyExpected: boolean;
	standbys: Array<{ nodeId: string; name: string; updatedAt: number }>;
}

/**
 * The three smoke checks (D451). Pure, so the rules are testable without a fleet:
 * - **reconcile**: every online node (not in maintenance) reports applying desired state at least
 *   as new as the version bumped when the run started, i.e. one full reconcile pass completed with
 *   the new settings;
 * - **self-update**: the control plane can still read the updater's status and its trigger exists;
 * - **standby heartbeat**: when a standby control plane is expected, one reported in the last minute.
 */
export function evaluateHaVerify(facts: HaVerifyFacts): HaVerifyCheck[] {
	const online = facts.nodes.filter(
		(node) => node.status !== 'offline' && node.status !== 'pending' && !node.maintenance && node.lastHeartbeatAt !== null && facts.now - node.lastHeartbeatAt < OFFLINE_AFTER_MS,
	);
	const behind = online.filter((node) => (node.actualStateVersion ?? 0) < facts.baseline);
	const reconcile: HaVerifyCheck =
		online.length === 0
			? { id: 'reconcile', title: 'A reconcile pass completes', status: 'skip', detail: 'No node is online to reconcile.' }
			: behind.length === 0
				? { id: 'reconcile', title: 'A reconcile pass completes', status: 'pass', detail: `${online.length} online ${online.length === 1 ? 'node applied' : 'nodes applied'} desired state v${facts.baseline} or newer.` }
				: {
						id: 'reconcile',
						title: 'A reconcile pass completes',
						status: 'pending',
						detail: `Waiting for ${behind.map((node) => `${node.name} (v${node.actualStateVersion ?? '?'})`).join(', ')} to apply v${facts.baseline}.`,
					};
	const selfUpdate: HaVerifyCheck = { id: 'self-update', title: 'Self-update status works', status: facts.selfUpdate.status, detail: facts.selfUpdate.detail };
	const fresh = facts.standbys.filter((standby) => facts.now - standby.updatedAt < HA_VERIFY_STANDBY_FRESH_MS);
	const standby: HaVerifyCheck = !facts.standbyExpected
		? { id: 'standby-heartbeat', title: 'The standby heartbeat is fresh', status: 'skip', detail: 'No standby control plane is configured.' }
		: fresh.length > 0
			? {
					id: 'standby-heartbeat',
					title: 'The standby heartbeat is fresh',
					status: 'pass',
					detail: `${fresh.map((row) => `${row.name} reported ${Math.round((facts.now - row.updatedAt) / 1000)} s ago`).join('; ')}.`,
				}
			: {
					id: 'standby-heartbeat',
					title: 'The standby heartbeat is fresh',
					status: 'pending',
					detail:
						facts.standbys.length === 0
							? 'No standby control plane has reported yet.'
							: `Last standby report ${Math.round((facts.now - Math.max(...facts.standbys.map((row) => row.updatedAt))) / 1000)} s ago.`,
				};
	return [reconcile, selfUpdate, standby];
}

/** `passed` once nothing is pending or failing; `failed` at a failing check or at the deadline. */
export function haVerifyOutcome(checks: HaVerifyCheck[], now: number, deadline: number): HaVerifyState {
	if (checks.some((check) => check.status === 'fail')) return 'failed';
	if (checks.every((check) => check.status === 'pass' || check.status === 'skip')) return 'passed';
	return now >= deadline ? 'failed' : 'running';
}

/**
 * HA post-apply verification (D451). HA setup gates **Apply** on its pre-checks; this is the check
 * after: once Turn on restarts the control plane with new flags, or Apply writes new settings, a
 * timed smoke test proves the install still reconciles, can still update itself and (with a
 * standby) still sees its standby. A failed run offers a one-click revert of exactly what the step
 * changed. Runs are kept, so the HA page shows the last result after a restart.
 */
export class HaVerifyService {
	constructor(private readonly ctx: CoreContext) {}

	/** Start a run for a change just applied (or about to restart the control plane). */
	start(principal: Principal, revert: HaVerifyRevert): HaVerifyView {
		this.assertHa(principal);
		const now = this.ctx.now();
		// Bump so the reconcile check waits for a pass that saw the new settings.
		this.ctx.nodes.bump();
		const row: VerifyRow = {
			id: newId('hav_'),
			kind: revert.kind,
			state: 'running',
			baselineStateVersion: this.ctx.nodes.stateVersion(),
			revertJson: JSON.stringify(revert),
			checksJson: null,
			startedBy: principal.userId,
			startedAt: now,
			deadlineAt: now + HA_VERIFY_DEADLINE_MS,
			finishedAt: null,
			revertedBy: null,
		};
		this.ctx.db.insert(haVerifications).values(row).run();
		this.ctx.audit.record({ principal, action: 'ha.verify_start', resource: 'platform', resourceId: row.id, args: { kind: revert.kind }, result: 'ok' });
		return this.view(row, []);
	}

	/** The latest run, evaluated now (and finished when it is decided). */
	latest(principal: Principal, selfUpdate: HaVerifySelfUpdateProbe): HaVerifyView | null {
		this.assertHa(principal);
		const row = this.ctx.db.select().from(haVerifications).orderBy(desc(haVerifications.startedAt)).limit(1).get();
		if (!row) return null;
		return this.evaluate(row, selfUpdate);
	}

	/**
	 * What a revert of a failed (or still running) run writes; the caller applies it (a flags revert
	 * is a queued yoal.env change) and then calls `markReverted`. A profile revert is applied here.
	 */
	revert(principal: Principal, id: string): HaVerifyRevert {
		if (!this.ctx.platformIam.canAdminister(principal))
			throw new CoreError('forbidden', 'Only a platform admin signed in to the dashboard can revert an HA change.', 403);
		const row = this.ctx.db.select().from(haVerifications).where(eq(haVerifications.id, id)).get();
		if (!row) throw new NotFoundError('HA verification');
		if (row.state === 'reverted') throw new ConflictError('This change was already reverted.');
		if (row.state === 'passed') throw new ConflictError('This change passed its checks; change the setup instead of reverting it.');
		const revert = parseJson<HaVerifyRevert | null>(row.revertJson, null);
		if (!revert) throw new ConflictError('This run has nothing recorded to revert.');
		if (revert.kind === 'profile') {
			this.ctx.cluster.update(principal, revert.cluster);
			this.markReverted(principal, id);
		}
		return revert;
	}

	markReverted(principal: Principal, id: string): void {
		const now = this.ctx.now();
		this.ctx.db
			.update(haVerifications)
			.set({ state: 'reverted', finishedAt: now, revertedBy: principal.userId })
			.where(eq(haVerifications.id, id))
			.run();
		this.ctx.audit.record({ principal, action: 'ha.verify_revert', resource: 'platform', resourceId: id, args: {}, result: 'ok' });
	}

	private evaluate(row: VerifyRow, selfUpdate: HaVerifySelfUpdateProbe): HaVerifyView {
		if (row.state !== 'running') return this.view(row, parseJson<HaVerifyCheck[]>(row.checksJson, []));
		const now = this.ctx.now();
		const config = this.ctx.cluster.get();
		const checks = evaluateHaVerify({
			now,
			baseline: row.baselineStateVersion,
			nodes: this.ctx.db
				.select()
				.from(nodes)
				.all()
				.map((node) => ({
					id: node.id,
					name: node.name,
					status: node.status,
					lastHeartbeatAt: node.lastHeartbeatAt,
					actualStateVersion: node.actualStateVersion,
					maintenance: maintenanceFor(node, now) !== null,
				})),
			selfUpdate,
			standbyExpected: featureEnabled(this.ctx.config, 'CONTROL_STANDBY') || config.ha.planes?.controlPlane === 'ha',
			standbys: this.ctx.db
				.select({ nodeId: controlState.nodeId, role: controlState.role, updatedAt: controlState.updatedAt, name: nodes.name })
				.from(controlState)
				.innerJoin(nodes, eq(nodes.id, controlState.nodeId))
				.all()
				.filter((state) => state.role === 'standby')
				.map((state) => ({ nodeId: state.nodeId, name: state.name, updatedAt: state.updatedAt })),
		});
		const state = haVerifyOutcome(checks, now, row.deadlineAt);
		if (state !== 'running') {
			// A check still pending at the deadline is the failure: say so in its own words.
			const final = checks.map((check) => (check.status === 'pending' ? { ...check, status: 'fail' as const, detail: `Timed out: ${check.detail}` } : check));
			this.ctx.db
				.update(haVerifications)
				.set({ state, checksJson: JSON.stringify(final), finishedAt: now })
				.where(eq(haVerifications.id, row.id))
				.run();
			this.ctx.audit.record({
				action: 'ha.verify_finish',
				resource: 'platform',
				resourceId: row.id,
				args: { kind: row.kind, state, failing: final.filter((check) => check.status === 'fail').map((check) => check.id) },
				result: state === 'passed' ? 'ok' : 'error',
			});
			return this.view({ ...row, state, finishedAt: now }, final);
		}
		return this.view(row, checks);
	}

	private view(row: VerifyRow, checks: HaVerifyCheck[]): HaVerifyView {
		const revert = parseJson<HaVerifyRevert | null>(row.revertJson, null);
		return {
			id: row.id,
			kind: row.kind,
			state: row.state,
			startedAt: new Date(row.startedAt).toISOString(),
			deadlineAt: new Date(row.deadlineAt).toISOString(),
			finishedAt: row.finishedAt === null ? null : new Date(row.finishedAt).toISOString(),
			checks,
			canRevert: row.state === 'failed' && revert !== null,
			revertSummary: revert?.summary ?? '',
		};
	}

	private assertHa(principal: Principal): void {
		if (!this.ctx.platformIam.allows(principal, 'platform:ha'))
			throw new CoreError('forbidden', 'High availability is for platform operators and admins.', 403);
	}
}
