import { and, asc, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import {
	databaseFailoverDrills,
	databaseFailovers,
	databaseReplicas,
	databases,
	nodes,
} from '@yoal/db';
import {
	DB_MEMBER_CAPABILITY,
	DB_MEMBER_SELF_FENCING_CAPABILITY,
	autoEnabledFor,
	databaseFailoverEvidenceSchema,
	databaseReplicaReadable,
	drillProbeLimits,
	timeToWritableMs,
	withinTimeToWritable,
	type DatabaseFailoverArmRequest,
	type DatabaseFailoverDrill,
	type DatabaseFailoverDrillRequest,
	type DatabaseFailoverEvidence,
	type DatabaseFailoverPolicyView,
	type DatabaseDrillProbeResult,
	type FailoverArmRefusal,
	type FailoverArmRefusalCode,
	type Permission,
	type Principal,
} from '@yoal/contracts';
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import type { DatabaseRow } from './databases.ts';
import { ConflictError, CoreError, NotFoundError, ValidationError } from './errors.ts';
import type { NodeView } from './nodes.ts';
import { ObjectStoreDatabaseLeaseStore } from './database-sync.ts';
import { buildSystemPrincipal } from './iam/system.ts';
import { newId, parseJson } from './util.ts';

/** W9-SPEC §3 `DB_TTL`: a lease's last write is its expiry minus this. */
const DB_LEASE_TTL_MS = 15_000;

/** A passed drill older than this no longer arms `auto` (W11-SPEC §3). */
const DRILL_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

type DrillRow = typeof databaseFailoverDrills.$inferSelect;

/** Where a drill is (H43, D306), kept in `evidenceJson` so no migration is needed. */
export type DrillPhase = 'probing' | 'promoting' | 'counting' | 'done';

/** The promotion's own measurement, kept while the count runs. */
interface DrillPromotion {
	passed: boolean;
	timeToWritableMs: number | null;
	arbiterTested: boolean;
	arbiterTestedAt: number | null;
	message: string;
	failoverMessage: string | null;
}

/** A drill's evidence: opaque to the contract, this shape to the service. */
interface DrillEvidence {
	replicaId?: string;
	targetName?: string;
	note?: string | null;
	/** Absent on drills from before D306; those only ever finish through `completeDrill`. */
	phase?: DrillPhase;
	phaseStartedAt?: number;
	/** The primary's last lease write, read when the promotion starts (the §9 clock). */
	lastLeaseWriteAt?: number | null;
	promotionStartedAt?: number;
	failoverId?: string;
	/** Probe writes the primary acknowledged (seq 1..N), and when the probe answered. */
	acknowledgedCommits?: number | null;
	probeWrittenAt?: number | null;
	/** Probe rows the new primary holds, up to the highest acknowledged seq. */
	countedCommits?: number | null;
	probe?: {
		rows?: number;
		taskId?: string;
		queuedAt?: number;
		attempted?: number;
		acknowledged?: number;
		highestAcknowledgedSeq?: number | null;
		durationMs?: number;
		/** Why nothing was probed (an older agent); lost commits stay unmeasured. */
		skipped?: string;
	};
	promotion?: DrillPromotion;
	count?: { taskId?: string; queuedAt?: number; nodeId?: string; countedCommits?: number | null; error?: string | null };
	measuredAt?: number;
	failoverMessage?: string | null;
}

/**
 * Acknowledged commits the promotion lost (D306): what the old primary confirmed minus what the new
 * primary holds. Unmeasured (`null`) unless both numbers exist; never negative, never assumed 0.
 */
export function lostCommitsFrom(acknowledged: number | null, counted: number | null): number | null {
	if (acknowledged === null || counted === null) return null;
	if (!Number.isInteger(acknowledged) || !Number.isInteger(counted) || acknowledged < 0 || counted < 0) return null;
	return Math.max(0, acknowledged - counted);
}

/**
 * Per-database automatic failover policy (HA-PLAN W11; docs/build-plan/W11-SPEC.md §3/§12).
 *
 * `view` and `refusals` are real reads: they explain the current policy and every prerequisite that
 * fails, because a surface must not pretend `auto` is armed. Arming, disarming and drills are lane
 * A's, against the model; until it merges they throw, so no caller can record a policy the member
 * machine does not enforce.
 */
export class DatabaseFailoverPolicyService {
	constructor(private readonly ctx: CoreContext) {
		// A drill's probe or count answering moves the drill on at once instead of at the next tick.
		ctx.nodeTasks?.onFinished(({ origin }) => {
			if (origin === 'drill') void this.tickDrills().catch((error: unknown) => console.error('[failover-drill] tick failed:', error));
		});
	}

	/** The policy, the evidence behind it and why `auto` is or is not in force. */
	view(principal: Principal, databaseName: string): DatabaseFailoverPolicyView {
		const database = this.#require(principal, databaseName, 'database:read');
		return this.#view(database);
	}

	/** Every prerequisite that currently refuses `auto`, in a stable order for the surfaces. */
	refusals(principal: Principal, databaseName: string): FailoverArmRefusal[] {
		const database = this.#require(principal, databaseName, 'database:read');
		return this.#evaluate(database).refusals;
	}

	/**
	 * Every refusal `arm` would meet for this request, evaluated exactly as `arm` evaluates it (the
	 * request's `acceptDataLoss` applied first), without writing. Blueprint plans (HA-PLAN W14) show
	 * this list for `failover: auto`. `auto-promote-off` comes first while the flag is off, which is
	 * where `arm` itself stops.
	 */
	armRefusals(principal: Principal, databaseName: string, request: Pick<DatabaseFailoverArmRequest, 'acceptDataLoss'>): FailoverArmRefusal[] {
		const database = this.#require(principal, databaseName, 'database:read');
		return this.#evaluate({ ...database, acceptDataLoss: request.acceptDataLoss || database.acceptDataLoss }).refusals;
	}

	/**
	 * The live half of the policy (W11-MODEL assumption 9 + review blockers 2/10). The controller and
	 * `view.active` use this one predicate: the flag, the per-database mode, a steady sync state, and
	 * the §1.3 durability condition. Arming separately enforces every §3 refusal.
	 */
	autoActiveForRow(
		database: Pick<DatabaseRow, 'id' | 'nodeId' | 'failoverMode' | 'durabilityEffective' | 'acceptDataLoss' | 'syncState'>,
	): boolean {
		if (!featureEnabled(this.ctx.config, 'DB_AUTO_PROMOTE')) return false;
		if (!this.ctx.cluster.get().failover.enabled) return false;
		if (!this.ctx.failover.handlerInstalled()) return false;
		if (database.failoverMode !== 'auto') return false;
		if (database.syncState !== 'steady') return false;
		if (!autoEnabledFor(true, database.durabilityEffective, database.acceptDataLoss)) return false;
		// Re-check node fencing on every decision: a capability removed after boot must disable auto
		// before the next promotion (review F1), and a zero-member set is never active.
		return this.#selfFencingFor([database as DatabaseRow]).ok;
	}

	/**
	 * F1: the involved member set is the primary and every non-removing replica of the given
	 * database(s). It must be non-empty, and every member must advertise the real self-fencing
	 * capability. A fleet with no `data`-role node, or a replica-only node whose role was removed,
	 * therefore cannot install automatic promotion.
	 */
	#selfFencingFor(rows: readonly Pick<DatabaseRow, 'id' | 'nodeId'>[]): {
		ok: boolean;
		missing: string[];
		memberCount: number;
	} {
		const ids = new Set<string>();
		for (const row of rows) {
			ids.add(row.nodeId);
			for (const replica of this.ctx.db
				.select({ nodeId: databaseReplicas.nodeId })
				.from(databaseReplicas)
				.where(and(eq(databaseReplicas.databaseId, row.id), isNull(databaseReplicas.removingAt)))
				.all())
				ids.add(replica.nodeId);
		}
		if (ids.size === 0) return { ok: false, missing: [], memberCount: 0 };
		const nodes = new Map(this.#allNodes().map((node) => [node.id, node]));
		const missing = [...ids]
			.filter((id) => !nodes.get(id)?.capabilities.includes(DB_MEMBER_SELF_FENCING_CAPABILITY))
			.sort();
		return { ok: missing.length === 0, missing, memberCount: ids.size };
	}

	/**
	 * Arm `auto` after checking every policy gate, recording `autoArmedAt` and the evidence. The
	 * write is audited and the evidence is persisted so an operator can explain an existing `auto`
	 * after the fleet has changed (W11-SPEC §3/§12).
	 */
	async arm(
		principal: Principal,
		databaseName: string,
		request: DatabaseFailoverArmRequest,
	): Promise<DatabaseFailoverPolicyView> {
		const database = this.#require(principal, databaseName, 'database:update');
		if (!featureEnabled(this.ctx.config, 'DB_AUTO_PROMOTE'))
			throw new CoreError(
				'unavailable',
				'Automatic database failover is off: enable DB_AUTO_PROMOTE first (HA-PLAN W11).',
				409,
			);
		// The request carries the operator's async acknowledgement; evaluate the policy as it would
		// be after that write, so the refusal list matches what arming will actually record.
		const effective: DatabaseRow = {
			...database,
			acceptDataLoss: request.acceptDataLoss || database.acceptDataLoss,
		};
		const { evidence, refusals } = this.#evaluate(effective, request.drillId);
		if (refusals.length > 0) {
			const summary = refusals.map((refusal) => refusal.message).join(' ');
			throw new ConflictError(`Automatic failover cannot be armed: ${summary}`);
		}
		const now = this.ctx.now();
		const armedEvidence: DatabaseFailoverEvidence = { ...evidence, observedAt: new Date(now).toISOString() };
		this.ctx.db
			.update(databases)
			.set({
				failoverMode: 'auto',
				acceptDataLoss: effective.acceptDataLoss,
				autoArmedAt: now,
				lastFailoverDrillAt: evidence.drillPassedAt === null ? null : Date.parse(evidence.drillPassedAt),
				failoverEvidenceJson: JSON.stringify(armedEvidence),
				updatedAt: now,
			})
			.where(eq(databases.id, database.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.failover.arm',
			resource: 'database',
			resourceId: database.id,
			args: {
				name: database.name,
				acceptDataLoss: effective.acceptDataLoss,
				drillId: evidence.drillId,
				dataNodeCount: evidence.dataNodeCount,
				dataZones: evidence.dataZones,
				autoPromoteEnabled: evidence.autoPromoteEnabled,
			},
			result: 'ok',
		});
		this.ctx.projects.bump(database.orgId);
		return this.#view({ ...effective, failoverMode: 'auto', autoArmedAt: now, failoverEvidenceJson: JSON.stringify(armedEvidence) });
	}

	/**
	 * Disarm immediately (W11-SPEC §12). It never fences a healthy primary: turning `auto` off only
	 * removes the automatic acquisition path, so a live primary keeps serving and its lease. It also
	 * clears `acceptDataLoss`: the acknowledgement belongs to one arming, so arming again must assert
	 * it again (and `arm` never clears it, so this is the only way back to `false`).
	 */
	async disarm(principal: Principal, databaseName: string): Promise<DatabaseFailoverPolicyView> {
		const database = this.#require(principal, databaseName, 'database:update');
		const now = this.ctx.now();
		this.ctx.db
			.update(databases)
			.set({
				failoverMode: 'manual',
				acceptDataLoss: false,
				autoArmedAt: null,
				// The evidence explained the armed policy; it is stale once the policy is manual.
				failoverEvidenceJson: '{}',
				updatedAt: now,
			})
			.where(eq(databases.id, database.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.failover.disarm',
			resource: 'database',
			resourceId: database.id,
			args: { name: database.name, previousMode: database.failoverMode, previousAcceptDataLoss: database.acceptDataLoss },
			result: 'ok',
		});
		this.ctx.projects.bump(database.orgId);
		return this.view(principal, database.name);
	}

	/**
	 * Start a failover drill: the same promotion path, measured from the primary's last successful
	 * lease write to the new primary accepting writes (W11-SPEC §12, §9), plus the acknowledged
	 * commits the promotion lost (H43, D306). A drill is a small state machine kept in the row's
	 * `evidenceJson.phase`, advanced by node-task results and the 5 s drill tick:
	 *
	 * 1. `probing`: the disposable target's primary writes `drillProbeLimits.rows` rows to
	 *    `yoal_drill_commits`, each its own autocommit (`database.drillProbe`, action `write`).
	 * 2. `promoting`: once every probe write was acknowledged, the candidate replica is promoted.
	 *    The time-to-writable clock is read here, not at drill start, so the probe never counts.
	 * 3. `counting`: once the promotion completes, the new primary counts the probe rows up to the
	 *    highest acknowledged one; `lostCommits = acknowledged − counted`.
	 *
	 * A probe or count with no answer within `drillProbeLimits.answerMs` ends the drill. When the
	 * target's nodes run agents without `db-drill-probe`, the drill promotes at once and records why
	 * nothing was measured (`lostCommits` null). A passed drill is what `arm` reads; a running,
	 * failed, unmeasured or too-slow drill refuses `auto`.
	 */
	async drill(
		principal: Principal,
		databaseName: string,
		request: DatabaseFailoverDrillRequest,
	): Promise<DatabaseFailoverDrill> {
		const database = this.#require(principal, databaseName, 'database:update');
		if (!featureEnabled(this.ctx.config, 'SYNC_REPLICA'))
			throw new CoreError('unavailable', 'Failover drills need the replica machine: enable SYNC_REPLICA first.', 409);
		if (database.engine !== 'postgres')
			throw new ValidationError('Failover drills are available for Postgres only.');
		if (database.deletedAt) throw new NotFoundError('Database');
		const active = this.#activeSwitchover(database.id);
		if (active) throw new ConflictError('A planned switchover is in progress; wait for it to finish before drilling.');
		if (database.syncState !== 'steady')
			throw new ConflictError(
				'A sync-set change is open, so the database is non-promotable (W9-SPEC §5.5). Wait for it to close before drilling.',
			);
		if (this.#activeFailover(database.id))
			throw new ConflictError(`"${database.name}" is already failing over; wait for it to finish.`);
		const running = this.#latestDrill(database.id);
		if (running?.status === 'running')
			throw new ConflictError(`Drill ${running.id} for "${database.name}" is still running; wait for it to finish.`);
		// Review blocker 11: a drill never promotes the production database. It must name a disposable
		// target explicitly; the default (no target) is refused rather than guessing.
		if (!request.drillDatabaseId)
			throw new ValidationError(
				'A failover drill needs a disposable database: pass drillDatabaseId (or `--target <database>`) naming a database with a cross-node replica.',
			);
		const target = this.ctx.databases.requireRow(principal, request.drillDatabaseId);
		if (target.id === database.id)
			throw new ValidationError('A drill must not promote the database whose policy it proves; name a disposable copy instead.');
		if (target.engine !== 'postgres') throw new ValidationError('Failover drills are available for Postgres only.');
		if (target.deletedAt) throw new NotFoundError('Database');
		if (this.#activeFailover(target.id))
			throw new ConflictError(`"${target.name}" is already failing over; wait for it to finish.`);
		if (target.syncState !== 'steady')
			throw new ConflictError(`"${target.name}" has an open sync-set change; it is non-promotable.`);
		if (!this.ctx.arbiter)
			throw new CoreError('unavailable', 'A failover drill must prove an arbiter compare-and-swap, and no arbiter is configured.', 409);
		const candidate = this.#candidate(target);
		if (!candidate)
			throw new ConflictError(
				`No readable replica on another online node follows "${target.name}", so a drill has nothing to promote.`,
			);
		const now = this.ctx.now();
		const id = newId('drl_');
		// The probe needs the primary's agent now and the candidate's after the promotion; an older
		// agent on either means the loss cannot be measured, which the drill records instead of a 0.
		const probeBlocked = this.ctx.nodeTasks.drillProbeReady(target.nodeId) ?? this.ctx.nodeTasks.drillProbeReady(candidate.nodeId);
		const evidence: DrillEvidence = {
			replicaId: candidate.id,
			targetName: target.name,
			note: request.note ?? null,
			phase: probeBlocked ? 'promoting' : 'probing',
			phaseStartedAt: now,
			lastLeaseWriteAt: null,
			acknowledgedCommits: null,
			countedCommits: null,
			probeWrittenAt: null,
			probe: probeBlocked ? { skipped: `Lost commits were not measured: ${probeBlocked}` } : { rows: drillProbeLimits.rows },
		};
		this.ctx.db
			.insert(databaseFailoverDrills)
			.values({
				id,
				databaseId: database.id,
				drillDatabaseId: target.id,
				status: 'running',
				durability: target.durability,
				startedAt: now,
				generation: target.primaryGeneration + 1,
				fromNodeId: target.nodeId,
				toNodeId: candidate.nodeId,
				// Set from the actual lease CAS at completion, never assumed at start.
				arbiterTested: false,
				arbiterTestedAt: null,
				evidenceJson: JSON.stringify(evidence),
				createdBy: principal.userId ?? principal.kind ?? 'system',
				createdAt: now,
			})
			.run();
		// The drill is a `drill` activity until it passes or fails (D315).
		this.ctx.inbox?.activities.track({
			source: 'drill',
			sourceId: id,
			kind: 'database.failover.drill',
			title: `Failover drill on ${target.name}`,
			orgId: database.orgId,
			visibility: 'org',
			status: 'running',
			message: probeBlocked ? 'Promoting the replica…' : 'Writing probe rows, then promoting the replica…',
			subject: { kind: 'database', id: database.id, label: database.name },
			actor: principal.userId ? { type: 'user', id: principal.userId } : { type: 'system' },
			href: `/databases/${encodeURIComponent(database.name)}?tab=replicas`,
		});
		this.ctx.audit.record({
			principal,
			action: 'database.failover.drill.start',
			resource: 'database',
			resourceId: database.id,
			args: {
				name: database.name,
				drillId: id,
				target: target.name,
				from: target.nodeId,
				to: candidate.nodeId,
				durability: target.durability,
				probe: probeBlocked ? 'skipped' : 'queued',
			},
			result: 'ok',
		});
		if (probeBlocked) {
			// Nothing to wait for: promote now, as before the probe existed, and surface a refusal.
			const failover = await this.#promote(id, principal);
			if (!failover.ok) throw failover.error;
		} else {
			try {
				const task = this.ctx.nodeTasks.drillProbeTask(principal, this.#probeTarget(target, database), target.nodeId, {
					engine: 'postgres',
					action: 'write',
					drillId: id,
					rows: drillProbeLimits.rows,
					timeoutSeconds: drillProbeLimits.timeoutSeconds,
				});
				this.#writeEvidence(id, { ...evidence, probe: { rows: drillProbeLimits.rows, taskId: task.id, queuedAt: now } });
			} catch (error) {
				this.#failDrill(id, `The commit probe could not be queued: ${errorText(error)}`);
				throw error;
			}
		}
		this.ctx.projects.bump(database.orgId);
		return this.#drillView(this.#drillRow(id)!);
	}

	/**
	 * Advance every running drill that waits on a node task (H43, D306): start the promotion once the
	 * probe answered, finish the drill once the count answered, and end one whose task never
	 * answered within `drillProbeLimits.answerMs`. Called from the 5 s control-plane tick, the 60 s
	 * maintenance sweep and whenever a drill task finishes; a running pass skips the next.
	 */
	tickDrills(): Promise<void> {
		// One pass at a time; a caller during a pass waits for that pass instead of starting another.
		this.#tick ??= this.#tickDrills().finally(() => {
			this.#tick = null;
		});
		return this.#tick;
	}

	#tick: Promise<void> | null = null;

	async #tickDrills(): Promise<void> {
		const rows = this.ctx.db.select().from(databaseFailoverDrills).where(eq(databaseFailoverDrills.status, 'running')).all();
		for (const row of rows) {
			try {
				const evidence = parseJson<DrillEvidence>(row.evidenceJson, {} as DrillEvidence);
				if (evidence.phase === 'probing') await this.#advanceProbe(row, evidence);
				else if (evidence.phase === 'promoting') this.#checkPromotionStarted(row, evidence);
				else if (evidence.phase === 'counting') await this.#advanceCount(row, evidence);
			} catch (error) {
				console.error(`[failover-drill] ${row.id}:`, error);
			}
		}
	}

	/** The probe answered (or did not): promote, or end the drill with the reason. */
	async #advanceProbe(row: DrillRow, evidence: DrillEvidence): Promise<void> {
		const probe = evidence.probe ?? {};
		const task = probe.taskId ? this.ctx.nodeTasks.internalGet(probe.taskId) : null;
		const now = this.ctx.now();
		if (!task || task.kind !== 'database.drillProbe') {
			this.#failDrill(row.id, 'The commit probe task is gone; the drill cannot measure lost commits.');
			return;
		}
		if (task.status === 'pending' || task.status === 'running') {
			if (now - (probe.queuedAt ?? row.startedAt) > drillProbeLimits.answerMs)
				this.#failDrill(
					row.id,
					`The commit probe on the drill database's primary did not answer within ${drillProbeLimits.answerMs / 1000} s; nothing was promoted.`,
				);
			return;
		}
		if (task.status === 'failed') {
			this.#failDrill(row.id, `The commit probe failed on the drill database's primary: ${task.error ?? 'no reason given'}. Nothing was promoted.`);
			return;
		}
		const result = task.result as DatabaseDrillProbeResult | null;
		const rows = probe.rows ?? drillProbeLimits.rows;
		if (!result || result.action !== 'write' || result.acknowledged < rows || result.highestAcknowledgedSeq !== result.acknowledged) {
			this.#failDrill(
				row.id,
				`The commit probe acknowledged ${result?.acknowledged ?? 0} of ${rows} writes on the drill database's primary${result?.error ? `: ${result.error}` : ''}. Nothing was promoted.`,
			);
			return;
		}
		const next: DrillEvidence = {
			...evidence,
			probe: {
				...probe,
				attempted: result.attempted,
				acknowledged: result.acknowledged,
				highestAcknowledgedSeq: result.highestAcknowledgedSeq,
				durationMs: result.durationMs,
			},
			acknowledgedCommits: result.acknowledged,
			probeWrittenAt: task.finishedAt ? Date.parse(task.finishedAt) : now,
			phase: 'promoting',
			phaseStartedAt: now,
		};
		// The claim: only one pass moves a drill out of `probing`.
		if (!this.#casEvidence(row, next)) return;
		const target = this.ctx.db.select().from(databases).where(eq(databases.id, row.drillDatabaseId ?? '')).get();
		await this.#promote(row.id, buildSystemPrincipal('system:failover-drill', target?.orgId ?? 'platform'));
	}

	/**
	 * A drill that claimed `promoting` but never got a failover (the process stopped between the
	 * claim and the promotion call) would otherwise run forever. Once a failover exists, the replica
	 * service owns the outcome and its own tick abandons a stuck promotion, which completes the drill.
	 */
	#checkPromotionStarted(row: DrillRow, evidence: DrillEvidence): void {
		if (evidence.failoverId) return;
		if (row.drillDatabaseId && this.#activeFailover(row.drillDatabaseId)) return;
		if (this.ctx.now() - (evidence.phaseStartedAt ?? row.startedAt) <= drillProbeLimits.answerMs) return;
		this.#failDrill(row.id, 'The drill promotion never started; nothing was promoted.');
	}

	/**
	 * Promote the drill's candidate. The time-to-writable clock is the target's lease as it is now,
	 * so a probe that ran first never counts towards it. Failures end the drill; the caller decides
	 * whether to throw.
	 */
	async #promote(drillId: string, principal: Principal): Promise<{ ok: true } | { ok: false; error: Error }> {
		const row = this.#drillRow(drillId);
		if (!row || row.status !== 'running') return { ok: false, error: new ConflictError('The drill is no longer running.') };
		const evidence = parseJson<DrillEvidence>(row.evidenceJson, {} as DrillEvidence);
		try {
			const target = this.ctx.db.select().from(databases).where(eq(databases.id, row.drillDatabaseId ?? '')).get();
			if (!target || target.deletedAt) throw new NotFoundError('Database');
			// D306: the probe and the promotion only ever touch the disposable target, never the database
			// whose policy the drill proves.
			if (target.id === row.databaseId) throw new ValidationError('A drill must not promote the database whose policy it proves.');
			if (target.syncState !== 'steady') throw new ConflictError(`"${target.name}" has an open sync-set change; it is non-promotable.`);
			if (this.#activeFailover(target.id)) throw new ConflictError(`"${target.name}" is already failing over.`);
			const candidate = this.#candidate(target);
			if (!candidate || candidate.id !== evidence.replicaId)
				throw new ConflictError(`The replica chosen for the drill no longer follows "${target.name}" on an online node.`);
			// The lease's last write before the loss is its expiry minus one TTL; that is the §9 clock,
			// read when the promotion starts.
			const lastLeaseWriteAt = target.syncLeaseExpiresAt === null ? null : target.syncLeaseExpiresAt - DB_LEASE_TTL_MS;
			this.ctx.db
				.update(databaseFailoverDrills)
				.set({
					generation: target.primaryGeneration + 1,
					fromNodeId: target.nodeId,
					toNodeId: candidate.nodeId,
					evidenceJson: JSON.stringify({ ...evidence, lastLeaseWriteAt, phase: 'promoting', promotionStartedAt: this.ctx.now() }),
				})
				.where(eq(databaseFailoverDrills.id, drillId))
				.run();
			const failover = await this.ctx.databaseReplicas.promote(
				principal,
				target.name,
				candidate.id,
				// A sync drill must prove RPO 0; an async one is explicitly acknowledged by the drill.
				{ confirm: true, acceptDataLoss: target.durability === 'async' },
				{ source: 'drill', drillId },
			);
			const current = this.#drillRow(drillId);
			if (current?.status === 'running') {
				const now = parseJson<DrillEvidence>(current.evidenceJson, {} as DrillEvidence);
				this.#writeEvidence(drillId, { ...now, failoverId: failover.id });
			}
			return { ok: true };
		} catch (error) {
			this.#failDrill(drillId, errorText(error));
			return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
		}
	}

	/** The count answered (or did not): finish the drill with the measured loss, or with none. */
	async #advanceCount(row: DrillRow, evidence: DrillEvidence): Promise<void> {
		const count = evidence.count ?? {};
		const task = count.taskId ? this.ctx.nodeTasks.internalGet(count.taskId) : null;
		const now = this.ctx.now();
		if (task && (task.status === 'pending' || task.status === 'running')) {
			if (now - (count.queuedAt ?? evidence.phaseStartedAt ?? row.startedAt) <= drillProbeLimits.answerMs) return;
			await this.#finishMeasured(row, evidence, null, `The commit count on the new primary did not answer within ${drillProbeLimits.answerMs / 1000} s.`);
			return;
		}
		if (!task || task.kind !== 'database.drillProbe') {
			await this.#finishMeasured(row, evidence, null, 'The commit count task is gone.');
			return;
		}
		if (task.status === 'failed') {
			await this.#finishMeasured(row, evidence, null, `The commit count failed on the new primary: ${task.error ?? 'no reason given'}.`);
			return;
		}
		const result = task.result as DatabaseDrillProbeResult | null;
		if (!result || result.action !== 'count' || result.counted === null) {
			await this.#finishMeasured(row, evidence, null, 'The commit count returned no number.');
			return;
		}
		await this.#finishMeasured(row, evidence, result.counted, null);
	}

	/**
	 * Called by the promotion path when a `promotion_source = 'drill'` failover reaches a terminal
	 * state. Evidence is measured, not assumed (review blocker 5):
	 * - `arbiterTested` only if this drill's generation is actually held at its target node in the
	 *   arbiter (a real CAS), read back here;
	 * - `lostCommits` only from a probe count on the new primary (D306): the drill moves to
	 *   `counting` and finishes when the count answers. With no probe, or a count that fails or
	 *   never answers, it stays `null` and a sync drill fails (I13: a passed sync drill records 0).
	 */
	async completeDrill(
		drillId: string,
		outcome: { passed: boolean; writableAt: number | null; message?: string | null; failoverMessage?: string | null },
	): Promise<void> {
		const row = this.ctx.db.select().from(databaseFailoverDrills).where(eq(databaseFailoverDrills.id, drillId)).get();
		if (!row || row.status !== 'running') return;
		const evidence = parseJson<DrillEvidence>(row.evidenceJson, {} as DrillEvidence);
		// Only a promotion this drill started can complete it; a second report is ignored.
		if (evidence.phase !== undefined && evidence.phase !== 'promoting') return;
		const lastLeaseWriteAt = typeof evidence.lastLeaseWriteAt === 'number' ? evidence.lastLeaseWriteAt : null;
		const measured = timeToWritableMs(lastLeaseWriteAt, outcome.writableAt);
		const passed = outcome.passed && withinTimeToWritable(measured);
		// A real CAS: the drill's acquired generation is at its target node in the arbiter.
		let arbiterTested = false;
		let arbiterTestedAt: number | null = null;
		const store = this.#leaseStore();
		if (outcome.passed && store && row.toNodeId !== null) {
			try {
				const record = await store.read(row.drillDatabaseId ?? row.databaseId);
				if (record && record.lease.generation === row.generation && record.lease.holderNodeId === row.toNodeId) {
					arbiterTested = true;
					arbiterTestedAt = this.ctx.now();
				}
			} catch {
				// An unreadable arbiter is not evidence of a CAS.
			}
		}
		const message = outcome.passed
			? measured === null
				? 'The promotion completed but there was no lease write to measure the time to writable; the drill is unmeasured.'
				: withinTimeToWritable(measured)
					? `The new primary was writable ${measured} ms after the primary's last lease write.`
					: `The new primary was writable ${measured} ms after the primary's last lease write, over the 30 s bound.`
			: (outcome.message ?? outcome.failoverMessage ?? 'The drill promotion failed.');
		const promotion: DrillPromotion = { passed, timeToWritableMs: measured, arbiterTested, arbiterTestedAt, message, failoverMessage: outcome.failoverMessage ?? null };
		const acknowledged = typeof evidence.acknowledgedCommits === 'number' ? evidence.acknowledgedCommits : null;
		if (!outcome.passed || acknowledged === null || row.toNodeId === null) {
			const reason = !outcome.passed ? null : (evidence.probe?.skipped ?? 'Lost commits were not measured: the drill has no acknowledged probe writes.');
			this.#finishDrill(row, { ...evidence, promotion }, promotion, null, reason);
			return;
		}
		// Count on the new primary. Its row has been re-pointed by now; anything else is not the
		// database the probe wrote to, so the count would prove nothing.
		const target = this.ctx.db.select().from(databases).where(eq(databases.id, row.drillDatabaseId ?? '')).get();
		const countingAt = this.ctx.now();
		const counting: DrillEvidence = { ...evidence, promotion, phase: 'counting', phaseStartedAt: countingAt };
		try {
			if (!target || target.deletedAt) throw new Error('the drill database is gone');
			if (target.id === row.databaseId) throw new Error('the drill target is the database whose policy it proves');
			if (target.nodeId !== row.toNodeId) throw new Error(`the drill database is on ${target.nodeId}, not the promoted ${row.toNodeId}`);
			const task = this.ctx.nodeTasks.drillProbeTask(
				buildSystemPrincipal('system:failover-drill', target.orgId),
				this.#probeTarget(target, null),
				row.toNodeId,
				{
					engine: 'postgres',
					action: 'count',
					drillId,
					throughSeq: evidence.probe?.highestAcknowledgedSeq ?? acknowledged,
					timeoutSeconds: drillProbeLimits.timeoutSeconds,
				},
			);
			this.#writeEvidence(drillId, { ...counting, count: { taskId: task.id, queuedAt: countingAt, nodeId: row.toNodeId } });
		} catch (error) {
			this.#finishDrill(row, counting, promotion, null, `The commit count could not be queued on the new primary: ${errorText(error)}.`);
		}
	}

	/** The count's outcome folded into the promotion's: lost commits measured, or `null` with why. */
	async #finishMeasured(row: DrillRow, evidence: DrillEvidence, counted: number | null, failure: string | null): Promise<void> {
		const promotion = evidence.promotion;
		if (!promotion) {
			this.#failDrill(row.id, 'The drill lost its promotion result before the count.');
			return;
		}
		const acknowledged = typeof evidence.acknowledgedCommits === 'number' ? evidence.acknowledgedCommits : null;
		const lostCommits = lostCommitsFrom(acknowledged, counted);
		const next: DrillEvidence = {
			...evidence,
			countedCommits: counted,
			count: { ...(evidence.count ?? {}), countedCommits: counted, error: failure },
			phase: 'done',
			phaseStartedAt: this.ctx.now(),
		};
		this.#finishDrill(row, next, promotion, lostCommits, failure);
	}

	/**
	 * End a drill whose promotion finished. A sync drill passes only with exactly 0 measured lost
	 * commits (I13); an async drill passes on its promotion alone and keeps the measured loss as
	 * evidence.
	 */
	#finishDrill(row: DrillRow, evidence: DrillEvidence, promotion: DrillPromotion, lostCommits: number | null, lossNote: string | null): void {
		const current = this.#drillRow(row.id);
		if (!current || current.status !== 'running') return;
		const syncLoss = row.durability === 'sync' && lostCommits !== 0;
		const passed = promotion.passed && !syncLoss;
		const acknowledged = typeof evidence.acknowledgedCommits === 'number' ? evidence.acknowledgedCommits : null;
		const lossSentence =
			lostCommits !== null
				? ` ${acknowledged} acknowledged probe commits, ${evidence.countedCommits ?? acknowledged! - lostCommits} found on the new primary: ${lostCommits} lost.`
				: lossNote
					? ` ${lossNote}`
					: '';
		const syncNote =
			promotion.passed && syncLoss
				? lostCommits === null
					? ' A sync drill must measure 0 lost commits, so it does not pass.'
					: ' A sync drill must lose no acknowledged commits, so it does not pass.'
				: '';
		const message = `${promotion.message}${lossSentence}${syncNote}`;
		this.#finishDrillRow(row.id, {
			passed,
			timeToWritableMs: promotion.timeToWritableMs,
			lostCommits,
			arbiterTested: promotion.arbiterTested,
			arbiterTestedAt: promotion.arbiterTestedAt,
			message,
			evidence: { ...evidence, phase: 'done', measuredAt: this.ctx.now(), failoverMessage: promotion.failoverMessage },
		});
		const database = this.ctx.db.select().from(databases).where(eq(databases.id, row.databaseId)).get();
		if (database && passed)
			this.ctx.db
				.update(databases)
				.set({ lastFailoverDrillAt: this.ctx.now(), updatedAt: this.ctx.now() })
				.where(eq(databases.id, database.id))
				.run();
		this.ctx.audit.record({
			orgId: database?.orgId,
			action: 'database.failover.drill.complete',
			resource: 'database',
			resourceId: row.databaseId,
			args: {
				name: database?.name ?? null,
				drillId: row.id,
				passed,
				timeToWritableMs: promotion.timeToWritableMs,
				acknowledgedCommits: acknowledged,
				countedCommits: evidence.countedCommits ?? null,
				lostCommits,
				arbiterTested: promotion.arbiterTested,
			},
			result: passed ? 'ok' : 'error',
			...(passed ? {} : { error: message }),
		});
		if (database) this.ctx.projects.bump(database.orgId);
	}

	/** End a drill that never got a promotion result (probe failure, timeout, refused promotion). */
	#failDrill(id: string, message: string): void {
		const row = this.#drillRow(id);
		if (!row || row.status !== 'running') return;
		const evidence = parseJson<DrillEvidence>(row.evidenceJson, {} as DrillEvidence);
		this.#finishDrillRow(id, { passed: false, message, evidence: { ...evidence, phase: 'done', measuredAt: this.ctx.now() } });
		const database = this.ctx.db.select().from(databases).where(eq(databases.id, row.databaseId)).get();
		this.ctx.audit.record({
			orgId: database?.orgId,
			action: 'database.failover.drill.complete',
			resource: 'database',
			resourceId: row.databaseId,
			args: { name: database?.name ?? null, drillId: id, passed: false },
			result: 'error',
			error: message.slice(0, 500),
		});
		if (database) this.ctx.projects.bump(database.orgId);
	}

	/** A readable replica on another online node that follows the target's current generation. */
	#candidate(target: DatabaseRow) {
		const replicas = this.ctx.db
			.select()
			.from(databaseReplicas)
			.where(and(eq(databaseReplicas.databaseId, target.id), isNull(databaseReplicas.removingAt)))
			.all();
		const nodeById = new Map(this.#allNodes().map((node) => [node.id, node]));
		return replicas
			.filter(
				(replica) =>
					replica.nodeId !== target.nodeId &&
					replica.primaryGeneration === target.primaryGeneration &&
					databaseReplicaReadable(replica.status) &&
					nodeById.get(replica.nodeId)?.status === 'online',
			)
			.sort((a, b) => a.nodeId.localeCompare(b.nodeId))[0];
	}

	/** D306: probe writes go to the disposable drill target only, never the proven database. */
	#probeTarget(target: DatabaseRow, proven: DatabaseRow | null): { id: string; name: string; engine: string; nodeId: string } {
		if (proven && target.id === proven.id) throw new ValidationError('A drill probe must never write to the database whose policy it proves.');
		return { id: target.id, name: target.name, engine: target.engine, nodeId: target.nodeId };
	}

	#drillRow(id: string): DrillRow | undefined {
		return this.ctx.db.select().from(databaseFailoverDrills).where(eq(databaseFailoverDrills.id, id)).get();
	}

	#writeEvidence(id: string, evidence: DrillEvidence): void {
		this.ctx.db
			.update(databaseFailoverDrills)
			.set({ evidenceJson: JSON.stringify(evidence) })
			.where(and(eq(databaseFailoverDrills.id, id), eq(databaseFailoverDrills.status, 'running')))
			.run();
	}

	/** Compare-and-set on the evidence: false when another pass moved the drill first. */
	#casEvidence(row: DrillRow, evidence: DrillEvidence): boolean {
		return (
			this.ctx.sqlite.run(
				"UPDATE database_failover_drills SET evidence_json = ? WHERE id = ? AND status = 'running' AND evidence_json = ?",
				[JSON.stringify(evidence), row.id, row.evidenceJson],
			).changes === 1
		);
	}

	#finishDrillRow(
		id: string,
		result: {
			passed: boolean;
			timeToWritableMs?: number | null;
			lostCommits?: number | null;
			arbiterTested?: boolean;
			arbiterTestedAt?: number | null;
			message?: string;
			evidence?: Record<string, unknown>;
		},
	): void {
		const now = this.ctx.now();
		this.ctx.db
			.update(databaseFailoverDrills)
			.set({
				status: result.passed ? 'passed' : 'failed',
				finishedAt: now,
				timeToWritableMs: result.timeToWritableMs ?? null,
				lostCommits: result.lostCommits ?? null,
				arbiterTested: result.arbiterTested ?? false,
				arbiterTestedAt: result.arbiterTestedAt ?? null,
				message: result.message?.slice(0, 2_000) ?? null,
				...(result.evidence ? { evidenceJson: JSON.stringify(result.evidence) } : {}),
			})
			.where(eq(databaseFailoverDrills.id, id))
			.run();
		const writable = result.timeToWritableMs == null ? null : `writable after ${(result.timeToWritableMs / 1000).toFixed(1)} s`;
		const lost = result.lostCommits == null ? null : `${result.lostCommits} lost ${result.lostCommits === 1 ? 'commit' : 'commits'}`;
		const facts = [writable, lost].filter((fact): fact is string => fact !== null);
		this.ctx.inbox?.activities.update('drill', id, {
			status: result.passed ? 'succeeded' : 'failed',
			message: result.passed ? `Passed${facts.length ? `: ${facts.join(', ')}` : ''}.` : null,
			error: result.passed ? null : (result.message?.slice(0, 500) ?? 'The drill failed.'),
		});
	}

	#leaseStore() {
		return this.ctx.arbiter ? new ObjectStoreDatabaseLeaseStore(this.ctx.arbiter) : null;
	}

	// ---------------------------------------------------------------- reads

	#view(database: DatabaseRow): DatabaseFailoverPolicyView {
		const { evidence, refusals, latestAttempt, latestPassed } = this.#evaluate(database);
		const rawEvidence = database.failoverEvidenceJson
			? parseJson<unknown>(database.failoverEvidenceJson, null)
			: null;
		const armed =
			rawEvidence && typeof rawEvidence === 'object' && Object.keys(rawEvidence).length > 0
				? databaseFailoverEvidenceSchema.safeParse(rawEvidence)
				: null;
		return {
			databaseId: database.id,
			failoverMode: database.failoverMode,
			acceptDataLoss: database.acceptDataLoss,
			autoArmedAt: iso(database.autoArmedAt),
			// The drills table is the authority; the column is a cache for reads that do not join it.
			lastFailoverDrillAt: iso(latestPassed?.finishedAt ?? database.lastFailoverDrillAt),
			lastDrill: latestAttempt ? this.#drillView(latestAttempt) : null,
			evidence,
			armedEvidence: armed?.success ? armed.data : null,
			controllerEnabled: this.ctx.cluster.get().failover.enabled,
			controllerInstalled: this.ctx.failover.handlerInstalled(),
			selfFencing: evidence.selfFencing,
			// The same predicate the controller uses (review blocker 10): a surface never claims an
			// `auto` the controller would not act on.
			active: this.autoActiveForRow(database),
			refusals,
		};
	}

	/** Current eligibility evidence and the refusals derived from it (W11-SPEC §3). */
	#evaluate(database: DatabaseRow, drillId?: string): {
		evidence: DatabaseFailoverEvidence;
		refusals: FailoverArmRefusal[];
		latestAttempt: DrillRow | null;
		latestPassed: DrillRow | null;
	} {
		const now = this.ctx.now();
		const all = this.#allNodes();
		const byId = new Map(all.map((node) => [node.id, node]));
		const dataNodes = all.filter(
			(node) => node.roles.includes('data') && node.capabilities.includes(DB_MEMBER_CAPABILITY),
		);
		const zones = [...new Set(dataNodes.map((node) => node.zone))].sort();
		const memberNodeIds = this.#memberNodeIds(database);
		const involved = memberNodeIds.flatMap((id) => {
			const node = byId.get(id);
			return node ? [node] : [];
		});
		// A member whose node row is gone is as unusable as one on an old agent.
		const missingCapability = [
			...new Set([
				...memberNodeIds.filter((id) => !byId.has(id)),
				...involved.filter((node) => !node.capabilities.includes(DB_MEMBER_CAPABILITY)).map((node) => node.id),
			]),
		].sort();
		const crossNodeReplica = this.#hasCrossNodeReplica(database, byId);
		const switchover = this.#activeSwitchover(database.id);
		const latestAttempt = this.#latestDrill(database.id);
		// An explicit drill must be a passed one; it replaces the latest passed drill for arming.
		const latestPassed = drillId ? this.#passedDrill(database.id, drillId) : this.#latestPassedDrill(database.id);
		// F1: every involved member (the primary and its replicas) must advertise the real
		// self-fencing capability; a data-role hint alone is not evidence and an empty set is never
		// active.
		const selfFencingInfo = this.#selfFencingFor([database]);
		const selfFencing = selfFencingInfo.ok && selfFencingInfo.memberCount > 0;

		const drillAge =
			latestPassed?.finishedAt === null || latestPassed?.finishedAt === undefined
				? null
				: now - latestPassed.finishedAt;

		const evidence: DatabaseFailoverEvidence = {
			autoPromoteEnabled: featureEnabled(this.ctx.config, 'DB_AUTO_PROMOTE'),
			dataNodeCount: dataNodes.length,
			dataZones: zones,
			membersCapable: memberNodeIds.length > 0 && missingCapability.length === 0,
			selfFencing,
			drillId: latestPassed?.id ?? null,
			drillPassedAt: latestPassed?.finishedAt === null || latestPassed?.finishedAt === undefined ? null : iso(latestPassed.finishedAt),
			drillTimeToWritableMs: latestPassed?.timeToWritableMs ?? null,
			arbiterTested: latestPassed?.arbiterTested === true && latestPassed.arbiterTestedAt !== null,
			arbiterTestedAt: iso(latestPassed?.arbiterTestedAt ?? null),
			crossNodeReplica,
			switchoverStep: switchover?.switchoverStep ?? null,
			syncState: database.syncState,
			observedAt: new Date(now).toISOString(),
		};

		const refusals: FailoverArmRefusal[] = [];
		const refuse = (code: FailoverArmRefusalCode, message: string, detail: Record<string, unknown> = {}) =>
			refusals.push({ code, message, detail });

		if (!evidence.autoPromoteEnabled)
			refuse(
				'auto-promote-off',
				'Automatic database failover is off globally; enable DB_AUTO_PROMOTE first (HA-PLAN W11).',
			);
		if (database.engine !== 'postgres')
			refuse('engine-unsupported', `Automatic failover is implemented for Postgres only; this database is ${database.engine}.`, {
				engine: database.engine,
			});
		if (database.durability === 'sync') {
			// RPO 0 is only true while the sync set is in force; a downgraded database is async now.
			if (database.durabilityEffective !== 'sync')
				refuse(
					'sync-downgraded',
					'This sync database is currently downgraded to async, so RPO 0 is not in force; re-establish sync before arming auto.',
					{ durability: database.durability, durabilityEffective: database.durabilityEffective },
				);
			if (database.acceptDataLoss)
				refuse(
					'data-loss-not-needed',
					'acceptDataLoss only applies to an async database; clear it before arming this sync database.',
					{ durability: database.durability },
				);
		} else if (!database.acceptDataLoss) {
			refuse(
				'data-loss-not-accepted',
				'An async database may lose recent commits when it promotes; set acceptDataLoss on the database to arm auto.',
				{ durability: database.durability },
			);
		}
		if (dataNodes.length < 3)
			refuse(
				'too-few-data-nodes',
				'Auto needs at least three data nodes that declare db-member; there are fewer now.',
				{ count: dataNodes.length, required: 3 },
			);
		if (zones.length < 2)
			refuse('single-zone', 'Auto needs data nodes in at least two zones, so one zone loss is survivable.', {
				zones,
			});
		if (missingCapability.length > 0)
			refuse(
				'member-capability-missing',
				'Every involved member must run an agent that declares db-member; update the listed nodes first.',
				{ nodeIds: missingCapability },
			);
		if (!selfFencing)
			refuse(
				'no-self-fencing-path',
				'Every data node must advertise db-member-self-fencing (a real arbiter transport and peer channel); without it an automatic promotion could leave two primaries (HA-PLAN F1).',
				{ dataNodeCount: dataNodes.length },
			);
		if (!crossNodeReplica)
			refuse(
				'no-cross-node-replica',
				'No streaming replica is on another online node, so there is no automatic candidate to promote.',
				{ primaryNodeId: database.nodeId },
			);
		if (switchover)
			refuse(
				'switchover-active',
				'A planned switchover is in progress; wait for it to finish before arming auto.',
				{ switchoverStep: switchover.switchoverStep },
			);
		if (database.syncState !== 'steady')
			refuse(
				'sync-transition-open',
				'A sync-set transition is open, so the database is non-promotable; close it before arming auto.',
				{ syncState: database.syncState },
			);
		if (!latestAttempt)
			refuse('no-drill', 'No failover drill has run for this database; run one before arming auto.');
		else {
			if (latestAttempt.status === 'running')
				refuse(
					'drill-running',
					'The latest failover drill is still running; wait for it to finish before arming auto.',
					{ drillId: latestAttempt.id },
				);
			if (latestAttempt.status === 'failed')
				refuse('drill-failed', 'The latest failover drill did not pass; fix it and run another.', {
					drillId: latestAttempt.id,
					status: latestAttempt.status,
				});
		}
		if (latestPassed) {
			if (latestPassed.finishedAt === null || latestPassed.timeToWritableMs === null)
				refuse(
					'drill-unmeasured',
					'The latest passed drill has no finished time or no measured time to writable; run a complete drill.',
					{ drillId: latestPassed.id, finishedAt: iso(latestPassed.finishedAt), timeToWritableMs: latestPassed.timeToWritableMs },
				);
			else if (latestPassed.timeToWritableMs > 30_000)
				refuse(
					'drill-too-slow',
					'The latest passed drill was not writable within 30 s; fix the time-to-writable bound and run another.',
					{ drillId: latestPassed.id, timeToWritableMs: latestPassed.timeToWritableMs, maxMs: 30_000 },
				);
			if (latestPassed.durability === 'sync' && latestPassed.lostCommits !== 0)
				refuse(
					'drill-lost-commits',
					latestPassed.lostCommits === null
						? 'The latest passed sync drill did not measure lost commits (its probe or count did not complete); RPO 0 is not proven.'
						: 'The latest passed sync drill lost acknowledged commits; RPO 0 is not proven.',
					{ drillId: latestPassed.id, durability: latestPassed.durability, lostCommits: latestPassed.lostCommits },
				);
			if (!latestPassed.arbiterTested || latestPassed.arbiterTestedAt === null)
				refuse(
					'arbiter-untested',
					'The latest passed drill did not prove an arbiter compare-and-swap; run the drill with the arbiter.',
					{ drillId: latestPassed.id },
				);
			else if (latestPassed.finishedAt !== null && drillAge !== null && drillAge > DRILL_MAX_AGE_MS)
				refuse('drill-stale', 'The latest passed drill is older than 30 days; run a fresh one.', {
					drillId: latestPassed.id,
					finishedAt: iso(latestPassed.finishedAt),
					maxAgeDays: 30,
				});
		} else if (latestAttempt && latestAttempt.status === 'passed') {
			// A passed row that the passed-drill query did not return cannot be trusted.
			refuse('drill-failed', 'The latest drill is marked passed but could not be read as a passed drill.', {
				drillId: latestAttempt.id,
			});
		}

		return { evidence, refusals, latestAttempt, latestPassed };
	}

	#latestDrill(databaseId: string): DrillRow | null {
		return (
			this.ctx.db
				.select()
				.from(databaseFailoverDrills)
				.where(eq(databaseFailoverDrills.databaseId, databaseId))
				.orderBy(desc(databaseFailoverDrills.startedAt), desc(databaseFailoverDrills.id))
				.limit(1)
				.get() ?? null
		);
	}

	#latestPassedDrill(databaseId: string): DrillRow | null {
		return (
			this.ctx.db
				.select()
				.from(databaseFailoverDrills)
				.where(
					and(
						eq(databaseFailoverDrills.databaseId, databaseId),
						eq(databaseFailoverDrills.status, 'passed'),
					),
				)
				.orderBy(desc(databaseFailoverDrills.finishedAt), desc(databaseFailoverDrills.id))
				.limit(1)
				.get() ?? null
		);
	}

	/** The drill an arming request explicitly names; only a passed drill of this database counts. */
	#passedDrill(databaseId: string, drillId: string): DrillRow | null {
		return (
			this.ctx.db
				.select()
				.from(databaseFailoverDrills)
				.where(
					and(
						eq(databaseFailoverDrills.id, drillId),
						eq(databaseFailoverDrills.databaseId, databaseId),
						eq(databaseFailoverDrills.status, 'passed'),
					),
				)
				.get() ?? null
		);
	}

	/** A promotion is in flight; a drill and a switchover are mutually exclusive with it. */
	#activeFailover(databaseId: string): boolean {
		return Boolean(
			this.ctx.db
				.select({ id: databaseFailovers.id })
				.from(databaseFailovers)
				.where(
					and(
						eq(databaseFailovers.databaseId, databaseId),
						inArray(databaseFailovers.status, ['pending', 'promoting']),
					),
				)
				.get(),
		);
	}

	#drillView(row: DrillRow): DatabaseFailoverDrill {
		return {
			id: row.id,
			databaseId: row.databaseId,
			drillDatabaseId: row.drillDatabaseId,
			status: row.status,
			durability: row.durability,
			startedAt: new Date(row.startedAt).toISOString(),
			finishedAt: iso(row.finishedAt),
			timeToWritableMs: row.timeToWritableMs,
			lostCommits: row.lostCommits,
			generation: row.generation,
			fromNodeId: row.fromNodeId,
			toNodeId: row.toNodeId,
			arbiterTested: row.arbiterTested,
			arbiterTestedAt: iso(row.arbiterTestedAt),
			evidence: parseJson<Record<string, unknown>>(row.evidenceJson, {}),
			message: row.message,
		};
	}

	#allNodes(): NodeView[] {
		const ids = this.ctx.db.select({ id: nodes.id }).from(nodes).orderBy(asc(nodes.id)).all();
		return ids.flatMap((row) => {
			try {
				return [this.ctx.nodes.get(row.id)];
			} catch {
				return [];
			}
		});
	}

	#memberNodeIds(database: DatabaseRow): string[] {
		const replicas = this.ctx.db
			.select({ nodeId: databaseReplicas.nodeId })
			.from(databaseReplicas)
			.where(and(eq(databaseReplicas.databaseId, database.id), isNull(databaseReplicas.removingAt)))
			.all();
		return [...new Set([database.nodeId, ...replicas.map((row) => row.nodeId)])].sort();
	}

	#hasCrossNodeReplica(database: DatabaseRow, byNode: Map<string, NodeView>): boolean {
		const replicas = this.ctx.db
			.select({ nodeId: databaseReplicas.nodeId, status: databaseReplicas.status })
			.from(databaseReplicas)
			.where(and(eq(databaseReplicas.databaseId, database.id), isNull(databaseReplicas.removingAt)))
			.all();
		return replicas.some(
			(row) =>
				row.nodeId !== database.nodeId &&
				databaseReplicaReadable(row.status) &&
				byNode.get(row.nodeId)?.status === 'online',
		);
	}

	#activeSwitchover(databaseId: string) {
		return (
			this.ctx.db
				.select()
				.from(databaseFailovers)
				.where(
					and(
						eq(databaseFailovers.databaseId, databaseId),
						eq(databaseFailovers.kind, 'switchover'),
						inArray(databaseFailovers.status, ['pending', 'promoting']),
						isNotNull(databaseFailovers.switchoverStep),
					),
				)
				.get() ?? null
		);
	}

	#require(principal: Principal, databaseName: string, permission: Permission): DatabaseRow {
		const database = this.ctx.databases.requireRow(principal, databaseName);
		this.ctx.iam.require(principal, permission, { type: 'database', id: database.id });
		return database;
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function iso(value: number | null | undefined): string | null {
	return value === null || value === undefined ? null : new Date(value).toISOString();
}
