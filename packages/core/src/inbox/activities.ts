import {
	activityFinishTopic,
	activityListQuerySchema,
	activitySeverity,
	inboxLimits,
	isTerminalActivity,
	type ActivityInput,
	type ActivityPatch,
	type ActivitySource,
	type ActivityStatus,
	type ActivityStep,
	type ActivityView,
	type NotificationTopic,
	type Principal,
} from '@yoal/contracts';
import type { CoreContext } from '../context.ts';
import { ConflictError, NotFoundError } from '../errors.ts';
import { newId, parseJson } from '../util.ts';
import type { InboxBus } from './bus.ts';
import type { NotificationService } from './notifications.ts';

interface ActivityRow {
	id: string;
	org_id: string | null;
	source: ActivitySource;
	source_id: string;
	kind: string;
	title: string;
	status: ActivityStatus;
	visibility: 'org' | 'platform' | 'private';
	message: string | null;
	progress_done: number | null;
	progress_total: number | null;
	progress_failed: number | null;
	steps_json: string | null;
	subject_kind: string | null;
	subject_id: string | null;
	subject_label: string | null;
	actor_type: string;
	actor_id: string | null;
	actor_name: string | null;
	href: string | null;
	cancellable: number;
	has_log: number;
	error: string | null;
	notify: 'default' | 'never' | 'always';
	created_at: number;
	started_at: number | null;
	updated_at: number;
	finished_at: number | null;
	notified_at: number | null;
	/** Populated by `#readable` via LEFT JOIN so list/overview avoid per-row follower lookups (D516). */
	is_following?: number;
}

/** What a source registers so the centre can stop its work or show its log. */
export interface ActivitySourceHandler {
	cancel?(principal: Principal, sourceId: string): Promise<void> | void;
	log?(principal: Principal, sourceId: string): Promise<string[]> | string[];
	/** Re-read the domain state and update the mirror (used before `?wait` and on boot). */
	refresh?(sourceId: string): Promise<void> | void;
}

/** Broadcast the finish to an org audience in addition to (or instead of) followers. */
export interface ActivityBroadcast {
	failure?: NotificationTopic;
	success?: NotificationTopic;
	/** Only org members holding this permission hear the broadcast. */
	permission?: string;
}

const clip = (value: string | null | undefined, max: number): string | null => {
	if (value === null || value === undefined) return null;
	const trimmed = String(value).trim();
	if (!trimmed) return null;
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
};

function statusWord(status: ActivityStatus): string {
	switch (status) {
		case 'succeeded':
			return 'finished';
		case 'partial':
			return 'partly failed';
		case 'failed':
			return 'failed';
		case 'cancelled':
			return 'was cancelled';
		default:
			return status;
	}
}

/**
 * Activities: the uniform mirror of long-running work (docs/NOTIFICATIONS.md §2).
 *
 * Sources call `track` when work starts and `update` at each transition; both are upserts keyed
 * by (source, sourceId) and never throw into the source. Reaching a terminal status stamps
 * `finished_at`, then notifies followers (once: `notified_at` guards restarts) and, when the
 * source asked for it, broadcasts a domain topic to the org.
 */
export class ActivityService {
	readonly #handlers = new Map<ActivitySource, ActivitySourceHandler>();
	readonly #broadcasts = new Map<string, ActivityBroadcast>();
	#etaCache = new Map<string, { at: number; ms: number | null }>();

	constructor(
		private readonly ctx: CoreContext,
		private readonly bus: InboxBus,
		private readonly notifications: NotificationService,
	) {}

	registerSource(source: ActivitySource, handler: ActivitySourceHandler): void {
		this.#handlers.set(source, handler);
	}

	// ── writes (never throw into the source) ─────────────────────────────────────────────────

	/** Start (or re-assert) a source's activity. Returns the activity id, or null if the write failed. */
	track(input: ActivityInput & { broadcast?: ActivityBroadcast }): string | null {
		try {
			return this.#upsert(input, true);
		} catch (error) {
			console.error(`[inbox] could not track ${input.source}:${input.sourceId}:`, (error as Error).message);
			return null;
		}
	}

	/** Update a source's activity; a missing row is ignored (the work predates tracking). */
	update(source: ActivitySource, sourceId: string, patch: ActivityPatch & { broadcast?: ActivityBroadcast }): string | null {
		try {
			return this.#upsert({ ...(patch as ActivityInput), source, sourceId }, false);
		} catch (error) {
			console.error(`[inbox] could not update ${source}:${sourceId}:`, (error as Error).message);
			return null;
		}
	}

	#upsert(input: Partial<ActivityInput> & { source: ActivitySource; sourceId: string; broadcast?: ActivityBroadcast }, create: boolean): string | null {
		const now = this.ctx.now();
		const existing = this.#bySource(input.source, input.sourceId);
		if (!existing && !create) return null;
		if (input.broadcast) this.#broadcasts.set(`${input.source}:${input.sourceId}`, input.broadcast);
		const status = input.status ?? existing?.status ?? 'queued';
		const terminal = isTerminalActivity(status);
		// A finished activity is not reopened by a late, out-of-order update.
		if (existing?.finished_at && !terminal && input.status) return existing.id;
		const running = status === 'running' || status === 'waiting';
		const progress = input.progress === undefined ? undefined : input.progress;
		const steps = input.steps === undefined ? undefined : input.steps ? input.steps.slice(0, inboxLimits.stepsMax) : null;

		let id: string;
		if (!existing) {
			id = newId('act_');
			const actor = input.actor ?? {};
			this.ctx.sqlite.run(
				`INSERT INTO activities (id, org_id, source, source_id, kind, title, status, visibility, message, progress_done, progress_total,
				   progress_failed, steps_json, subject_kind, subject_id, subject_label, actor_type, actor_id, actor_name, href, cancellable,
				   has_log, error, notify, created_at, started_at, updated_at, finished_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					id,
					input.orgId ?? null,
					input.source,
					input.sourceId,
					clip(input.kind, 80) ?? input.source,
					clip(input.title, inboxLimits.titleMax) ?? input.source,
					status,
					input.visibility ?? 'org',
					clip(input.message ?? null, inboxLimits.messageMax),
					progress?.done ?? null,
					progress?.total ?? null,
					progress?.failed ?? null,
					steps ? JSON.stringify(steps) : null,
					input.subject?.kind ?? null,
					input.subject?.id ?? null,
					clip(input.subject?.label ?? null, 120),
					actor.type ?? 'system',
					actor.id ?? null,
					clip(actor.name ?? (actor.type === 'user' || actor.type === undefined ? this.#userName(actor.id) : null), 120),
					input.href ?? null,
					input.cancellable ? 1 : 0,
					input.hasLog ? 1 : 0,
					clip(input.error ?? null, inboxLimits.messageMax),
					input.notify ?? 'default',
					now,
					running || terminal ? now : null,
					now,
					terminal ? now : null,
				],
			);
			if (actor.type === 'user' && actor.id && this.notifications.preferences(actor.id).followOwn) this.#follow(id, actor.id);
		} else {
			id = existing.id;
			const sets: string[] = ['status = ?', 'updated_at = ?'];
			const params: Array<string | number | null> = [status, now];
			const set = (column: string, value: string | number | null) => {
				sets.push(`${column} = ?`);
				params.push(value);
			};
			if (input.title !== undefined) set('title', clip(input.title, inboxLimits.titleMax) ?? existing.title);
			if (input.kind !== undefined) set('kind', clip(input.kind, 80) ?? existing.kind);
			if (input.orgId !== undefined) set('org_id', input.orgId);
			if (input.visibility !== undefined) set('visibility', input.visibility);
			if (input.message !== undefined) set('message', clip(input.message, inboxLimits.messageMax));
			if (progress !== undefined) {
				set('progress_done', progress?.done ?? null);
				set('progress_total', progress?.total ?? null);
				set('progress_failed', progress?.failed ?? null);
			}
			if (steps !== undefined) set('steps_json', steps ? JSON.stringify(steps) : null);
			if (input.subject !== undefined) {
				set('subject_kind', input.subject?.kind ?? null);
				set('subject_id', input.subject?.id ?? null);
				set('subject_label', clip(input.subject?.label ?? null, 120));
			}
			if (input.href !== undefined) set('href', input.href);
			if (input.cancellable !== undefined) set('cancellable', input.cancellable ? 1 : 0);
			if (input.hasLog !== undefined) set('has_log', input.hasLog ? 1 : 0);
			if (input.error !== undefined) set('error', clip(input.error, inboxLimits.messageMax));
			if (input.notify !== undefined) set('notify', input.notify);
			if ((running || terminal) && !existing.started_at) set('started_at', now);
			if (terminal && !existing.finished_at) {
				set('finished_at', now);
				if (input.cancellable === undefined) set('cancellable', 0);
			}
			params.push(id);
			this.ctx.sqlite.run(`UPDATE activities SET ${sets.join(', ')} WHERE id = ?`, params);
		}
		const row = this.#row(id)!;
		// A mirror that re-reports the same state each tick (a drain, a poll) wakes nobody.
		if (existing && sameActivity(existing, row)) return id;
		this.bus.publish({ kind: 'activity', activityId: id, orgId: row.org_id, visibility: row.visibility, actorId: row.actor_id });
		if (row.finished_at && !row.notified_at) this.#announce(row);
		return id;
	}

	#announce(row: ActivityRow): void {
		this.ctx.sqlite.run('UPDATE activities SET notified_at = ? WHERE id = ? AND notified_at IS NULL', [this.ctx.now(), row.id]);
		if (row.notify === 'never') return;
		const key = `${row.source}:${row.source_id}`;
		const broadcast = this.#broadcasts.get(key);
		this.#broadcasts.delete(key);
		const severity = activitySeverity(row.status);
		const title = `${row.title} ${statusWord(row.status)}`;
		const body = row.status === 'succeeded' ? row.message : (row.error ?? row.message);
		const href = row.href ?? `/activity/${row.id}`;
		const subject = row.subject_kind && row.subject_id ? { kind: row.subject_kind, id: row.subject_id, ...(row.subject_label ? { label: row.subject_label } : {}) } : null;
		const broadcastTopic = row.status === 'succeeded' ? broadcast?.success : row.status === 'failed' || row.status === 'partial' ? broadcast?.failure : undefined;
		let broadcasted = false;
		if (broadcastTopic && row.org_id) {
			this.notifications.publish({
				topic: broadcastTopic,
				severity,
				title,
				body,
				orgId: row.org_id,
				audience: { type: 'org', orgId: row.org_id, ...(broadcast?.permission ? { permission: broadcast.permission } : {}) },
				href,
				subject,
				activityId: row.id,
				groupKey: `${broadcastTopic}:${row.kind}:${row.subject_id ?? row.id}`,
				// The person who started it hears through their follow instead, with the personal wording.
				actorUserId: row.actor_type === 'user' ? row.actor_id : null,
			});
			broadcasted = true;
		}
		const topic = activityFinishTopic(row.status);
		if (!topic) return;
		const followers = this.ctx.sqlite
			.query<{ user_id: string }, [string]>('SELECT user_id FROM activity_followers WHERE activity_id = ?')
			.all(row.id)
			.map((follower) => follower.user_id);
		for (const userId of followers) {
			// Org members who are not the actor already heard through the broadcast.
			if (broadcasted && userId !== row.actor_id) continue;
			this.notifications.publish({
				topic,
				severity,
				title,
				body,
				orgId: row.org_id,
				audience: { type: 'user', userId },
				href,
				subject,
				activityId: row.id,
			});
		}
	}

	// ── reads ─────────────────────────────────────────────────────────────────────────────────

	canRead(principal: Principal, row: Pick<ActivityRow, 'visibility' | 'org_id' | 'actor_id'>): boolean {
		if (row.visibility === 'platform') {
			try {
				return this.ctx.platformIam ? this.ctx.platformIam.canView(principal) : Boolean(principal.platformAdmin);
			} catch {
				return false;
			}
		}
		if (row.visibility === 'private') return row.actor_id === principal.userId;
		return row.org_id === principal.orgId;
	}

	/** A person's display name for the actor line, when the source did not give one. */
	#userName(userId: string | null | undefined): string | null {
		if (!userId) return null;
		try {
			const row = this.ctx.sqlite
				.query<{ name: string | null; email: string | null }, [string]>('SELECT name, email FROM "user" WHERE id = ?')
				.get(userId);
			return row?.name?.trim() || row?.email?.split('@')[0] || null;
		} catch {
			return null;
		}
	}

	get(principal: Principal, id: string): ActivityView {
		const row = this.#row(id);
		if (!row || !this.canRead(principal, row)) throw new NotFoundError('Activity');
		return this.#view(row, principal);
	}

	/** The activity a source is mirrored by, if the reader can see it. */
	forSource(principal: Principal, source: ActivitySource, sourceId: string): ActivityView | null {
		const row = this.#bySource(source, sourceId);
		return row && this.canRead(principal, row) ? this.#view(row, principal) : null;
	}

	/** Where a source's mirror stands, without a reader (the host's own bookkeeping). */
	stateOf(source: ActivitySource, sourceId: string): { id: string; status: ActivityStatus; finished: boolean } | null {
		const row = this.#bySource(source, sourceId);
		return row ? { id: row.id, status: row.status, finished: row.finished_at !== null } : null;
	}

	/** A source's unfinished activities, for sources that mirror a condition rather than a job row. */
	openFor(source: ActivitySource): Array<{ sourceId: string; total: number | null }> {
		return this.ctx.sqlite
			.query<{ source_id: string; progress_total: number | null }, [string]>(
				'SELECT source_id, progress_total FROM activities WHERE source = ? AND finished_at IS NULL',
			)
			.all(source)
			.map((row) => ({ sourceId: row.source_id, total: row.progress_total }));
	}

	/** Raw row for the bus listener (visibility check before rendering). */
	peek(id: string): Pick<ActivityRow, 'visibility' | 'org_id' | 'actor_id'> | null {
		return this.#row(id);
	}

	#readable(principal: Principal, where: string, params: Array<string | number | null>, limit: number): ActivityRow[] {
		let platform = 0;
		try {
			platform = (this.ctx.platformIam ? this.ctx.platformIam.canView(principal) : principal.platformAdmin) ? 1 : 0;
		} catch {
			platform = 0;
		}
		return this.ctx.sqlite
			.query<ActivityRow, Array<string | number | null>>(
				`SELECT a.*, (f.activity_id IS NOT NULL) AS is_following
				 FROM activities a
				 LEFT JOIN activity_followers f ON f.activity_id = a.id AND f.user_id = ?
				 WHERE ((a.visibility = 'org' AND a.org_id = ?) OR (a.visibility = 'platform' AND ? = 1) OR (a.visibility = 'private' AND a.actor_id = ?))
				 ${where}
				 ORDER BY a.updated_at DESC LIMIT ?`,
			)
			.all(principal.userId, principal.orgId, platform, principal.userId, ...params, limit);
	}

	list(principal: Principal, raw: unknown = {}): { activities: ActivityView[]; next: string | null } {
		const query = activityListQuerySchema.parse(raw ?? {});
		const where: string[] = [];
		const params: Array<string | number | null> = [];
		if (query.status === 'active') where.push('AND a.finished_at IS NULL');
		if (query.status === 'finished') where.push('AND a.finished_at IS NOT NULL');
		if (query.status === 'failed') where.push("AND a.status IN ('failed','partial')");
		if (query.source) {
			where.push('AND a.source = ?');
			params.push(query.source);
		}
		if (query.kind) {
			where.push('AND a.kind = ?');
			params.push(query.kind);
		}
		if (query.subjectKind) {
			where.push('AND a.subject_kind = ?');
			params.push(query.subjectKind);
		}
		if (query.subjectId) {
			where.push('AND a.subject_id = ?');
			params.push(query.subjectId);
		}
		if (query.mine) {
			where.push('AND a.actor_id = ?');
			params.push(principal.userId);
		}
		if (query.before) {
			const before = Date.parse(query.before);
			if (Number.isFinite(before)) {
				where.push('AND a.updated_at < ?');
				params.push(before);
			}
		}
		const rows = this.#readable(principal, where.join(' '), params, query.limit + 1);
		const page = rows.slice(0, query.limit);
		return {
			activities: page.map((row) => this.#view(row, principal)),
			next: rows.length > query.limit ? new Date(page.at(-1)!.updated_at).toISOString() : null,
		};
	}

	/** Running work plus the most recent finished, for the bell. */
	overview(principal: Principal): { active: ActivityView[]; recent: ActivityView[] } {
		const active = this.#readable(principal, 'AND a.finished_at IS NULL', [], 50).map((row) => this.#view(row, principal));
		const recent = this.#readable(principal, 'AND a.finished_at IS NOT NULL', [], inboxLimits.recentActivities).map((row) => this.#view(row, principal));
		return { active, recent };
	}

	/** Hold until the activity is terminal (or the wait runs out). */
	async wait(principal: Principal, id: string, seconds: number, signal?: AbortSignal): Promise<ActivityView> {
		let view = this.get(principal, id);
		if (seconds <= 0 || isTerminalActivity(view.status)) return view;
		const deadline = Date.now() + Math.min(seconds, inboxLimits.waitSecondsMax) * 1000;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(done, Math.max(0, deadline - Date.now()));
			const unsubscribe = this.bus.subscribe((event) => {
				if (event.kind === 'activity' && event.activityId === id) {
					const row = this.#row(id);
					if (row?.finished_at) done();
				}
			});
			signal?.addEventListener('abort', done, { once: true });
			function done() {
				clearTimeout(timer);
				unsubscribe();
				resolve();
			}
		});
		view = this.get(principal, id);
		return view;
	}

	// ── actions ───────────────────────────────────────────────────────────────────────────────

	follow(principal: Principal, id: string): ActivityView {
		const view = this.get(principal, id);
		const count = this.ctx.sqlite
			.query<{ n: number }, [string]>('SELECT count(*) AS n FROM activity_followers WHERE user_id = ?')
			.get(principal.userId)!.n;
		if (count >= inboxLimits.followsMax) {
			// Forget the oldest follows of finished work first.
			this.ctx.sqlite.run(
				`DELETE FROM activity_followers WHERE user_id = ? AND activity_id IN (
				   SELECT f.activity_id FROM activity_followers f JOIN activities a ON a.id = f.activity_id
				   WHERE f.user_id = ? AND a.finished_at IS NOT NULL ORDER BY f.created_at ASC LIMIT 20)`,
				[principal.userId, principal.userId],
			);
		}
		this.#follow(view.id, principal.userId);
		return { ...view, following: true };
	}

	unfollow(principal: Principal, id: string): ActivityView {
		const view = this.get(principal, id);
		this.ctx.sqlite.run('DELETE FROM activity_followers WHERE activity_id = ? AND user_id = ?', [view.id, principal.userId]);
		return { ...view, following: false };
	}

	#follow(activityId: string, userId: string): void {
		this.ctx.sqlite.run('INSERT OR IGNORE INTO activity_followers (activity_id, user_id, created_at) VALUES (?, ?, ?)', [activityId, userId, this.ctx.now()]);
	}

	async cancel(principal: Principal, id: string): Promise<ActivityView> {
		const row = this.#row(id);
		if (!row || !this.canRead(principal, row)) throw new NotFoundError('Activity');
		if (row.finished_at) throw new ConflictError('It has already finished.');
		const handler = this.#handlers.get(row.source);
		if (!row.cancellable || !handler?.cancel) throw new ConflictError('This work cannot be stopped from here.');
		await handler.cancel(principal, row.source_id);
		return this.get(principal, id);
	}

	async log(principal: Principal, id: string): Promise<{ lines: string[]; truncated: boolean }> {
		const row = this.#row(id);
		if (!row || !this.canRead(principal, row)) throw new NotFoundError('Activity');
		const handler = this.#handlers.get(row.source);
		if (!row.has_log || !handler?.log) return { lines: [], truncated: false };
		const lines = await handler.log(principal, row.source_id);
		return { lines: lines.slice(-inboxLimits.logLinesMax), truncated: lines.length > inboxLimits.logLinesMax };
	}

	// ── maintenance ───────────────────────────────────────────────────────────────────────────

	/**
	 * Fail activities whose source stopped reporting, and delete finished ones past the
	 * operation-history policy.
	 */
	sweep(historyDays: number): { lost: number; removed: number } {
		const now = this.ctx.now();
		const stale = this.ctx.sqlite
			.query<{ source: ActivitySource; source_id: string }, [number]>(
				"SELECT source, source_id FROM activities WHERE finished_at IS NULL AND updated_at < ? AND source NOT IN ('self-update')",
			)
			.all(now - inboxLimits.staleActivityMs);
		for (const row of stale)
			this.update(row.source, row.source_id, { status: 'failed', error: 'It stopped reporting progress.', notify: 'never' });
		const cutoff = now - Math.max(1, historyDays) * 24 * 60 * 60 * 1000;
		const removed = this.ctx.sqlite.run('DELETE FROM activities WHERE finished_at IS NOT NULL AND finished_at < ?', [cutoff]).changes;
		this.ctx.sqlite.run('DELETE FROM activity_followers WHERE activity_id NOT IN (SELECT id FROM activities)');
		return { lost: stale.length, removed };
	}

	// ── rows ──────────────────────────────────────────────────────────────────────────────────

	#row(id: string): ActivityRow | null {
		return this.ctx.sqlite.query<ActivityRow, [string]>('SELECT * FROM activities WHERE id = ?').get(id) ?? null;
	}

	#bySource(source: string, sourceId: string): ActivityRow | null {
		return this.ctx.sqlite.query<ActivityRow, [string, string]>('SELECT * FROM activities WHERE source = ? AND source_id = ?').get(source, sourceId) ?? null;
	}

	/** Median duration of the last ten successful runs of a kind, cached for a minute. */
	#medianMs(kind: string): number | null {
		const now = this.ctx.now();
		const cached = this.#etaCache.get(kind);
		if (cached && now - cached.at < 60_000) return cached.ms;
		const rows = this.ctx.sqlite
			.query<{ ms: number }, [string]>(
				`SELECT finished_at - started_at AS ms FROM activities
				 WHERE kind = ? AND status = 'succeeded' AND started_at IS NOT NULL AND finished_at IS NOT NULL
				 ORDER BY finished_at DESC LIMIT 10`,
			)
			.all(kind)
			.map((row) => row.ms)
			.sort((a, b) => a - b);
		const ms = rows.length >= 3 ? rows[Math.floor(rows.length / 2)]! : null;
		this.#etaCache.set(kind, { at: now, ms });
		return ms;
	}

	#view(row: ActivityRow, principal?: Principal): ActivityView {
		const iso = (value: number | null) => (value ? new Date(value).toISOString() : null);
		let etaAt: string | null = null;
		if (!row.finished_at && row.started_at) {
			if (row.progress_total && row.progress_done && row.progress_done > 0 && row.progress_done < row.progress_total) {
				const elapsed = this.ctx.now() - row.started_at;
				etaAt = iso(row.started_at + Math.round((elapsed / row.progress_done) * row.progress_total));
			} else {
				const median = this.#medianMs(row.kind);
				if (median !== null && row.started_at + median > this.ctx.now()) etaAt = iso(row.started_at + median);
			}
		}
		const following =
			row.is_following !== undefined
				? Boolean(row.is_following)
				: principal
					? Boolean(
							this.ctx.sqlite
								.query<{ n: number }, [string, string]>('SELECT 1 AS n FROM activity_followers WHERE activity_id = ? AND user_id = ?')
								.get(row.id, principal.userId),
						)
					: false;
		return {
			id: row.id,
			orgId: row.org_id,
			source: row.source,
			sourceId: row.source_id,
			kind: row.kind,
			title: row.title,
			status: row.status,
			visibility: row.visibility,
			message: row.message,
			progress:
				row.progress_total !== null
					? { done: row.progress_done ?? 0, total: row.progress_total, failed: row.progress_failed ?? 0 }
					: null,
			steps: parseJson<ActivityStep[] | null>(row.steps_json, null),
			subject: row.subject_kind && row.subject_id ? { kind: row.subject_kind, id: row.subject_id, ...(row.subject_label ? { label: row.subject_label } : {}) } : null,
			actor: { type: row.actor_type, id: row.actor_id, name: row.actor_name },
			href: row.href,
			cancellable: Boolean(row.cancellable) && !row.finished_at && Boolean(this.#handlers.get(row.source)?.cancel),
			hasLog: Boolean(row.has_log) && Boolean(this.#handlers.get(row.source)?.log),
			error: row.error,
			following,
			createdAt: new Date(row.created_at).toISOString(),
			startedAt: iso(row.started_at),
			updatedAt: new Date(row.updated_at).toISOString(),
			finishedAt: iso(row.finished_at),
			etaAt,
		};
	}
}

/** Two rows of one activity that differ only in `updated_at`. */
function sameActivity(before: ActivityRow, after: ActivityRow): boolean {
	for (const key of Object.keys(after) as Array<keyof ActivityRow>) {
		if (key === 'updated_at') continue;
		if (before[key] !== after[key]) return false;
	}
	return true;
}
