import { and, count, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import { databaseBackups, databases } from '@yoal/db';
import { databaseCapabilities, databaseEngineRegistry, type DatabaseTableStat, type Principal } from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import type { DatabaseRow } from './databases.ts';
import { buildSystemPrincipal } from './iam/system.ts';
import { parseJson, randomToken } from './util.ts';

/**
 * Scheduled backup verification (D414, docs/BACKUPS.md). For every database with backups on and
 * a verify interval (weekly by default), the maintenance tick restores the newest good backup into
 * a scratch copy through the ordinary restore-to-new path (so placement and capacity admission are
 * the same as a person's restore), waits for the node to report the restore, then for a sanity
 * query, and finally deletes and purges the copy. A pass sets the source's `lastVerifiedAt`; a
 * failure is recorded on the source and raised as a `backup.failed` notification.
 *
 * The sanity query is the agent's statistics sample: the monitor role lists the user tables of the
 * restored copy, the same query every running database answers each minute. A copy with no tables
 * while its source has some fails. Only Postgres is held to the query: other engines pass once the
 * restore reports success and the copy is running, because a node whose agent predates their
 * sampler (D524) would never send one and fail every run.
 */

const DAY_MS = 86_400_000;
/** At most this many scratch copies at once, platform-wide. */
export const VERIFY_MAX_CONCURRENT = 2;
/** A run that has not finished in this window fails, and its copy is removed. */
export const VERIFY_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** A skipped run (no backup yet, no capacity) is tried again after this long. */
export const VERIFY_RETRY_MS = DAY_MS;

/** The first run of a database, spread across its interval so a fleet does not verify at once. */
export function firstVerifyAt(id: string, now: number, intervalDays: number): number {
	let hash = 0;
	for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return now + (hash % Math.max(1, intervalDays * 24)) * 3_600_000;
}

/** A scratch copy's name: `<source>-verify-<4>`, cut to the engine's name limit. */
export function scratchName(source: string, maxLength: number, suffix: string): string {
	const tail = `-verify-${suffix}`;
	const base = source.slice(0, Math.max(1, maxLength - tail.length)).replace(/-+$/, '');
	return `${base}${tail}`;
}

export type VerifyProgress = { state: 'waiting' } | { state: 'ok'; note: string } | { state: 'failed'; error: string };

export interface VerifyProgressInput {
	now: number;
	startedAt: number;
	/** The scratch copy, or null when it is gone. */
	scratch: Pick<DatabaseRow, 'status' | 'pendingRestoreId' | 'message' | 'statsAt' | 'deletedAt'> & { tableCount: number } | null;
	/** The node reported the restore into this copy as successful. */
	restored: boolean;
	/** Whether the run waits for the sanity query (Postgres). */
	metrics: boolean;
	sourceTableCount: number;
}

/** Where a running verification stands. Pure, so the rules are tested without a node. */
export function verifyProgress(input: VerifyProgressInput): VerifyProgress {
	const { scratch } = input;
	const late = input.now - input.startedAt > VERIFY_TIMEOUT_MS;
	if (!scratch || scratch.deletedAt !== null)
		return { state: 'failed', error: 'The scratch copy was removed before the check finished.' };
	if (scratch.pendingRestoreId !== null)
		return late ? { state: 'failed', error: 'The restore did not finish within 2 hours.' } : { state: 'waiting' };
	if (!input.restored) return { state: 'failed', error: scratch.message ?? 'The restore failed on the node.' };
	if (scratch.status !== 'running')
		return late
			? { state: 'failed', error: `The restored copy did not start (it is ${scratch.status}).` }
			: { state: 'waiting' };
	if (!input.metrics) return { state: 'ok', note: 'The restore finished and the copy started.' };
	if (scratch.statsAt === null || scratch.statsAt < input.startedAt)
		return late ? { state: 'failed', error: 'The sanity query never answered on the restored copy.' } : { state: 'waiting' };
	if (input.sourceTableCount > 0 && scratch.tableCount === 0)
		return {
			state: 'failed',
			error: `The restored copy has no tables; the database has ${input.sourceTableCount}.`,
		};
	return {
		state: 'ok',
		note: `The restore finished and the sanity query saw ${scratch.tableCount} table${scratch.tableCount === 1 ? '' : 's'}.`,
	};
}

export interface VerifyTickReport {
	started: number;
	finished: number;
	skipped: number;
}

export class DatabaseBackupVerifier {
	constructor(private readonly ctx: CoreContext) {}

	private system(orgId: string): Principal {
		return buildSystemPrincipal('system:backup-verify', orgId);
	}

	/** Run the next verification now (`database:update`); it starts on the next maintenance tick. */
	verifyNow(principal: Principal, name: string): void {
		const row = this.ctx.databases.requireRow(principal, name);
		this.ctx.iam.require(principal, 'database:update', { type: 'database', id: row.id });
		if (!databaseCapabilities(row.engine).backups) return;
		this.ctx.db
			.update(databases)
			.set({ nextVerifyAt: this.ctx.now(), updatedAt: this.ctx.now() })
			.where(eq(databases.id, row.id))
			.run();
		this.ctx.audit.record({ principal, action: 'database.backup-verify-now', resource: 'database', resourceId: row.id, args: { name }, result: 'ok' });
	}

	/** One maintenance pass: advance runs in flight, then start due ones within the concurrency cap. */
	tick(now = this.ctx.now()): VerifyTickReport {
		const report: VerifyTickReport = { started: 0, finished: 0, skipped: 0 };
		const running = this.ctx.db.select().from(databases).where(isNotNull(databases.verifyScratchId)).all();
		for (const source of running) {
			try {
				if (this.advance(source, now)) report.finished++;
			} catch (error) {
				console.error(`[backup-verify] ${source.name}:`, error);
			}
		}
		let inFlight = this.ctx.db.select({ n: count() }).from(databases).where(isNotNull(databases.verifyScratchId)).get()?.n ?? 0;
		const candidates = this.ctx.db
			.select()
			.from(databases)
			.where(
				and(
					isNull(databases.deletedAt),
					eq(databases.backupEnabled, true),
					isNull(databases.verifySourceId),
					isNull(databases.verifyScratchId),
					isNull(databases.pendingRestoreId),
				),
			)
			.all()
			.filter((row) => row.verifyIntervalDays > 0 && databaseCapabilities(row.engine).backups)
			.sort((a, b) => (a.nextVerifyAt ?? 0) - (b.nextVerifyAt ?? 0));
		for (const source of candidates) {
			if (source.nextVerifyAt === null) {
				this.update(source.id, { nextVerifyAt: firstVerifyAt(source.id, now, source.verifyIntervalDays) }, now);
				continue;
			}
			if (source.nextVerifyAt > now || inFlight >= VERIFY_MAX_CONCURRENT) continue;
			const outcome = this.start(source, now);
			if (outcome === 'started') {
				report.started++;
				inFlight++;
			} else report.skipped++;
		}
		return report;
	}

	private update(id: string, set: Partial<typeof databases.$inferInsert>, now: number): void {
		this.ctx.db.update(databases).set({ ...set, updatedAt: now }).where(eq(databases.id, id)).run();
	}

	private skip(source: DatabaseRow, reason: string, now: number): 'skipped' {
		this.update(source.id, { lastVerifyAt: now, lastVerifyStatus: 'skipped', lastVerifyError: reason, nextVerifyAt: now + VERIFY_RETRY_MS }, now);
		return 'skipped';
	}

	private start(source: DatabaseRow, now: number): 'started' | 'skipped' {
		const backup = this.ctx.db
			.select()
			.from(databaseBackups)
			.where(and(eq(databaseBackups.databaseId, source.id), eq(databaseBackups.status, 'ok')))
			.orderBy(desc(databaseBackups.createdAt))
			.get();
		if (!backup) return this.skip(source, 'No completed backup to verify yet.', now);
		const info = databaseEngineRegistry[source.engine];
		const name = scratchName(source.name, info.maxNameLength, randomToken(4).toLowerCase().replace(/[^a-z0-9]/g, 'x'));
		const system = this.system(source.orgId);
		let scratch;
		try {
			// The ordinary restore path: same admission, placement and quota as a person's restore.
			scratch = this.ctx.databases.restoreBackup(system, source.name, backup.id, {
				name,
				memoryMb: Math.max(128, info.minMemoryMb),
				storageMb: source.storageMb,
			});
		} catch (error) {
			// No node with room, a quota, a removed target: try again tomorrow, no alert.
			return this.skip(source, `Could not start the scratch restore: ${(error as Error).message}`, now);
		}
		this.update(scratch.id, { verifySourceId: source.id }, now);
		this.update(source.id, { verifyScratchId: scratch.id, verifyBackupId: backup.id, verifyStartedAt: now }, now);
		this.ctx.audit.record({
			principal: system,
			action: 'database.backup-verify-start',
			resource: 'database',
			resourceId: source.id,
			args: { name: source.name, backupId: backup.id, scratch: name },
			result: 'ok',
		});
		return 'started';
	}

	/** Returns true when the run finished (either way). */
	private advance(source: DatabaseRow, now: number): boolean {
		const scratch = this.ctx.db.select().from(databases).where(eq(databases.id, source.verifyScratchId!)).get() ?? null;
		const backup = source.verifyBackupId
			? this.ctx.db.select().from(databaseBackups).where(eq(databaseBackups.id, source.verifyBackupId)).get()
			: undefined;
		const progress = verifyProgress({
			now,
			startedAt: source.verifyStartedAt ?? now,
			scratch: scratch ? { ...scratch, tableCount: parseJson<DatabaseTableStat[]>(scratch.statsJson, []).length } : null,
			restored: Boolean(scratch && backup?.restoredDatabaseId === scratch.id),
			metrics: databaseCapabilities(source.engine).monitorRole,
			sourceTableCount: parseJson<DatabaseTableStat[]>(source.statsJson, []).length,
		});
		if (progress.state === 'waiting') return false;
		this.removeScratch(source, scratch);
		const ok = progress.state === 'ok';
		const next = source.verifyIntervalDays > 0 ? now + source.verifyIntervalDays * DAY_MS : null;
		this.update(
			source.id,
			{
				verifyScratchId: null,
				verifyBackupId: null,
				verifyStartedAt: null,
				lastVerifyAt: now,
				lastVerifyStatus: ok ? 'ok' : 'failed',
				lastVerifyError: ok ? null : progress.error,
				nextVerifyAt: next,
				...(ok ? { lastVerifiedAt: now } : {}),
			},
			now,
		);
		this.ctx.audit.record({
			principal: this.system(source.orgId),
			action: ok ? 'database.backup-verify-ok' : 'database.backup-verify-failed',
			resource: 'database',
			resourceId: source.id,
			args: { name: source.name, backupId: source.verifyBackupId, ...(ok ? { note: progress.note } : {}) },
			result: ok ? 'ok' : 'error',
			...(ok ? {} : { error: progress.error }),
		});
		if (!ok) {
			try {
				this.ctx.inbox?.notifications.publish({
					topic: 'backup.failed',
					severity: 'critical',
					title: `Backup of ${source.name} failed its restore check`,
					body: `${progress.error} The newest backup (${source.verifyBackupId ?? 'unknown'}) may not restore; check the Backups tab and take a fresh backup.`,
					audience: { type: 'org', orgId: source.orgId, permission: 'database:read' },
					orgId: source.orgId,
					href: `/databases/${encodeURIComponent(source.name)}?tab=backups`,
					subject: { kind: 'database', id: source.id, label: source.name },
					groupKey: `backup-verify:${source.id}`,
				});
			} catch (error) {
				console.error('[backup-verify] notification failed:', (error as Error).message);
			}
		}
		this.ctx.projects.bump(source.orgId);
		return true;
	}

	/** Delete and purge the scratch copy; the node removes its data on the next pull. */
	private removeScratch(source: DatabaseRow, scratch: DatabaseRow | null): void {
		if (!scratch || scratch.purgeRequestedAt) return;
		const system = this.system(source.orgId);
		try {
			if (!scratch.deletedAt) this.ctx.databases.delete(system, scratch.name);
			this.ctx.databases.purgeNow(system, scratch.name);
		} catch (error) {
			console.error(`[backup-verify] could not remove ${scratch.name}:`, (error as Error).message);
		}
	}
}
