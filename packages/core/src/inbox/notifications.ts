import {
	defaultNotificationPreferences,
	hasPermission,
	inboxLimits,
	isValidTimeZone,
	notificationListQuerySchema,
	notificationPreferencesSchema,
	notificationTopicInfo,
	roles,
	topicChannelEnabled,
	topicInDigest,
	type ActivitySubject,
	type NotificationAction,
	type NotificationAudience,
	type NotificationFilter,
	type NotificationInput,
	type NotificationPreferences,
	type NotificationSeverity,
	type NotificationView,
	type Permission,
	type Principal,
	type Role,
} from '@yoal/contracts';
import type { CoreContext } from '../context.ts';
import { ValidationError } from '../errors.ts';
import { newId, parseJson } from '../util.ts';
import type { InboxBus } from './bus.ts';

interface NotificationRow {
	id: string;
	topic: string;
	severity: NotificationSeverity;
	title: string;
	body: string | null;
	org_id: string | null;
	audience_type: 'user' | 'org' | 'platform';
	audience_id: string | null;
	audience_permission: string | null;
	href: string | null;
	actions_json: string | null;
	subject_kind: string | null;
	subject_id: string | null;
	subject_label: string | null;
	activity_id: string | null;
	group_key: string | null;
	actor_user_id: string | null;
	notify_actor: number;
	count: number;
	created_at: number;
	updated_at: number;
	read_at?: number | null;
	archived_at?: number | null;
	snoozed_until?: number | null;
}

/** What the control plane plugs in to reach people outside the dashboard. */
export interface InboxDelivery {
	/** Web Push to every device the given people subscribed (D108 keys). */
	push?(userIds: string[], payload: { title: string; body: string; url: string; tag: string; severity: NotificationSeverity }): Promise<void>;
	/** Email through the platform mail transport (D238). */
	email?(to: string[], message: { subject: string; text: string }): Promise<void>;
}

interface Recipient {
	userId: string;
	email: string | null;
}

const MAX_RECIPIENTS = 500;
/** Lines in one held or digest email; the rest are counted, not listed. */
const DIGEST_MAX_ITEMS = 50;
/** Queued email older than this is dropped unsent (the bell still has it). */
const DIGEST_QUEUE_DAYS = 7;

/** A stored preferences document, or the defaults when there is none or it does not validate. */
function parsePreferences(json: string | undefined): NotificationPreferences {
	if (json === undefined) return structuredClone(defaultNotificationPreferences);
	const parsed = notificationPreferencesSchema.safeParse(parseJson(json, {}));
	return parsed.success ? parsed.data : structuredClone(defaultNotificationPreferences);
}

function clip(value: string | null | undefined, max: number): string | null {
	if (value === null || value === undefined) return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** Only dashboard-relative links or https URLs are stored; anything else is dropped. */
export function safeHref(href: string | null | undefined): string | null {
	if (!href) return null;
	if (href.startsWith('/') && !href.startsWith('//')) return href.slice(0, 1000);
	try {
		const url = new URL(href);
		return url.protocol === 'https:' ? url.toString().slice(0, 1000) : null;
	} catch {
		return null;
	}
}

/** Minutes since midnight of an `HH:MM` string. */
function minutesOf(value: string): number {
	const [h, m] = value.split(':').map(Number);
	return (h ?? 0) * 60 + (m ?? 0);
}

/** A person's local date (`YYYY-MM-DD`) and hour in an IANA zone; UTC when the zone is unknown. */
export function localClock(timezone: string | null | undefined, now: number): { date: string; hour: number } {
	const format = (timeZone: string) =>
		new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(
			new Date(now),
		);
	let parts: Intl.DateTimeFormatPart[];
	try {
		parts = format(timezone || 'UTC');
	} catch {
		parts = format('UTC');
	}
	const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
	return { date: `${part('year')}-${part('month')}-${part('day')}`, hour: Number(part('hour')) % 24 };
}

/** The queued rows that are still unread and not archived. */
function unreadOnly(rows: NotificationRow[]): NotificationRow[] {
	return rows.filter((row) => !row.read_at && !row.archived_at);
}

/** Inside a person's quiet hours right now? */
export function inQuietHours(preferences: NotificationPreferences, now: number): boolean {
	const quiet = preferences.quietHours;
	if (!quiet?.enabled) return false;
	let local: number;
	try {
		const parts = new Intl.DateTimeFormat('en-GB', {
			timeZone: quiet.timezone || 'UTC',
			hour: '2-digit',
			minute: '2-digit',
			hourCycle: 'h23',
		}).formatToParts(new Date(now));
		const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0);
		const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 0);
		local = hour * 60 + minute;
	} catch {
		return false;
	}
	const start = minutesOf(quiet.start);
	const end = minutesOf(quiet.end);
	if (start === end) return false;
	return start < end ? local >= start && local < end : local >= start || local < end;
}

/**
 * Notifications: audience-addressed messages with per-person receipts (docs/NOTIFICATIONS.md §3).
 *
 * Publishing never fails the caller: a write error is logged and `null` returned. Delivery to push
 * and email runs after the insert, off the caller's path, filtered by each recipient's topic
 * preferences and quiet hours.
 */
export class NotificationService {
	#delivery: InboxDelivery = {};
	#orgNames = new Map<string, { name: string; at: number }>();

	constructor(
		private readonly ctx: CoreContext,
		private readonly bus: InboxBus,
	) {}

	setDelivery(delivery: InboxDelivery): void {
		this.#delivery = delivery;
	}

	// ── publish ───────────────────────────────────────────────────────────────────────────────

	publish(input: NotificationInput): NotificationView | null {
		try {
			return this.#publish(input);
		} catch (error) {
			console.error('[inbox] could not publish a notification:', (error as Error).message);
			return null;
		}
	}

	#publish(input: NotificationInput): NotificationView | null {
		const title = clip(input.title, inboxLimits.titleMax);
		if (!title) throw new ValidationError('A notification needs a title.');
		const now = this.ctx.now();
		const audience = input.audience;
		const audienceId = audience.type === 'user' ? audience.userId : audience.type === 'org' ? audience.orgId : null;
		const audiencePermission =
			audience.type === 'org' ? (audience.permission ?? null) : audience.type === 'platform' ? (audience.capability ?? null) : null;
		const severity = input.severity ?? 'info';
		const body = clip(input.body ?? null, inboxLimits.bodyMax);
		const actions = (input.actions ?? [])
			.slice(0, inboxLimits.actionsMax)
			.map((action) => ({ label: clip(action.label, 40) ?? 'Open', href: safeHref(action.href), primary: action.primary ?? false }))
			.filter((action): action is { label: string; href: string; primary: boolean } => action.href !== null);
		const orgId = input.orgId ?? (audience.type === 'org' ? audience.orgId : null);

		let id: string | null = null;
		if (input.groupKey) {
			const existing = this.ctx.sqlite
				.query<{ id: string }, [string, string, string | null, string | null, number]>(
					`SELECT id FROM notifications
					 WHERE group_key = ? AND audience_type = ? AND audience_id IS ? AND audience_permission IS ? AND updated_at >= ?
					 ORDER BY updated_at DESC LIMIT 1`,
				)
				.get(input.groupKey, audience.type, audienceId, audiencePermission, now - inboxLimits.groupWindowMs);
			if (existing) {
				id = existing.id;
				this.ctx.sqlite.run(
					`UPDATE notifications SET count = count + 1, updated_at = ?, title = ?, body = ?, severity = ?, href = COALESCE(?, href), actions_json = ? WHERE id = ?`,
					[now, title, body, severity, safeHref(input.href), actions.length ? JSON.stringify(actions) : null, id],
				);
				// A repeat is news again for everyone who had read or archived it.
				this.ctx.sqlite.run('DELETE FROM notification_receipts WHERE notification_id = ? AND snoozed_until IS NULL', [id]);
			}
		}
		if (!id) {
			id = newId('ntf_');
			this.ctx.sqlite.run(
				`INSERT INTO notifications (id, topic, severity, title, body, org_id, audience_type, audience_id, audience_permission, href,
				   actions_json, subject_kind, subject_id, subject_label, activity_id, group_key, actor_user_id, notify_actor, count, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
				[
					id,
					input.topic,
					severity,
					title,
					body,
					orgId,
					audience.type,
					audienceId,
					audiencePermission,
					safeHref(input.href),
					actions.length ? JSON.stringify(actions) : null,
					input.subject?.kind ?? null,
					input.subject?.id ?? null,
					input.subject?.label ?? null,
					input.activityId ?? null,
					input.groupKey ?? null,
					input.actorUserId ?? null,
					input.notifyActor ? 1 : 0,
					now,
					now,
				],
			);
		}
		this.bus.publish({ kind: 'notification', notificationId: id, audienceType: audience.type, audienceId });
		const row = this.#row(id);
		if (row) void this.#deliver(row).catch((error) => console.error('[inbox] delivery failed:', (error as Error).message));
		return row ? this.#view(row) : null;
	}

	// ── read ──────────────────────────────────────────────────────────────────────────────────

	/** Whether this principal is in a stored notification's audience. */
	visibleTo(principal: Principal, row: Pick<NotificationRow, 'audience_type' | 'audience_id' | 'audience_permission' | 'actor_user_id' | 'notify_actor'>): boolean {
		if (row.audience_type !== 'user' && !row.notify_actor && row.actor_user_id && row.actor_user_id === principal.userId) return false;
		if (row.audience_type === 'user') return row.audience_id === principal.userId;
		if (row.audience_type === 'org') {
			if (row.audience_id !== principal.orgId) return false;
			return !row.audience_permission || hasPermission(principal, row.audience_permission as Permission);
		}
		if (row.audience_type === 'platform') {
			const iam = this.ctx.platformIam;
			if (!iam) return Boolean(principal.platformAdmin);
			return row.audience_permission ? iam.allows(principal, row.audience_permission) : iam.canView(principal);
		}
		return false;
	}

	#platformReader(principal: Principal): number {
		try {
			return this.ctx.platformIam ? (this.ctx.platformIam.canView(principal) ? 1 : 0) : principal.platformAdmin ? 1 : 0;
		} catch {
			return 0;
		}
	}

	/**
	 * The newest `limit` notifications this principal may see. Visibility (audience permission,
	 * own-actor rows) is checked in JS, so SQL pages are read until enough visible rows are found
	 * or the audience is exhausted; a page of invisible newer rows never hides older visible ones.
	 */
	#candidates(principal: Principal, where: string, params: Array<string | number | null>, limit: number): NotificationRow[] {
		const batch = limit * 3 + 20;
		const platform = this.#platformReader(principal);
		const visible: NotificationRow[] = [];
		for (let offset = 0; visible.length < limit; offset += batch) {
			const rows = this.ctx.sqlite
				.query<NotificationRow, Array<string | number | null>>(
					`SELECT n.*, r.read_at, r.archived_at, r.snoozed_until
					 FROM notifications n
					 LEFT JOIN notification_receipts r ON r.notification_id = n.id AND r.user_id = ?
					 WHERE ((n.audience_type = 'user' AND n.audience_id = ?) OR (n.audience_type = 'org' AND n.audience_id = ?) OR (n.audience_type = 'platform' AND ? = 1))
					 ${where}
					 ORDER BY n.updated_at DESC, n.id DESC
					 LIMIT ? OFFSET ?`,
				)
				.all(principal.userId, principal.userId, principal.orgId, platform, ...params, batch, offset);
			for (const row of rows) {
				if (this.visibleTo(principal, row)) visible.push(row);
				if (visible.length === limit) break;
			}
			if (rows.length < batch) break;
		}
		return visible;
	}

	#filterSql(filter: NotificationFilter, now: number): { sql: string; params: Array<string | number> } {
		const live = '(r.snoozed_until IS NULL OR r.snoozed_until <= ?)';
		switch (filter) {
			case 'unread':
				return { sql: `AND r.read_at IS NULL AND r.archived_at IS NULL AND ${live}`, params: [now] };
			case 'archived':
				return { sql: 'AND r.archived_at IS NOT NULL', params: [] };
			case 'all':
				return { sql: '', params: [] };
			default:
				return { sql: `AND r.archived_at IS NULL AND ${live}`, params: [now] };
		}
	}

	list(principal: Principal, raw: unknown = {}): { notifications: NotificationView[]; unread: number; next: string | null } {
		const query = notificationListQuerySchema.parse(raw ?? {});
		const now = this.ctx.now();
		const filter = this.#filterSql(query.filter, now);
		const extra: string[] = [filter.sql];
		const params: Array<string | number | null> = [...filter.params];
		if (query.topic) {
			extra.push('AND n.topic = ?');
			params.push(query.topic);
		}
		if (query.severity) {
			extra.push('AND n.severity = ?');
			params.push(query.severity);
		}
		if (query.before) {
			const before = Date.parse(query.before);
			if (Number.isFinite(before)) {
				extra.push('AND n.updated_at < ?');
				params.push(before);
			}
		}
		const rows = this.#candidates(principal, extra.join(' '), params, query.limit + 1);
		const page = rows.slice(0, query.limit);
		return {
			notifications: page.map((row) => this.#view(row)),
			unread: this.unreadCount(principal),
			next: rows.length > query.limit ? new Date(page.at(-1)!.updated_at).toISOString() : null,
		};
	}

	get(principal: Principal, id: string): NotificationView | null {
		const row = this.#row(id, principal.userId);
		return row && this.visibleTo(principal, row) ? this.#view(row) : null;
	}

	/**
	 * Unread, not archived, not snoozed. Capped at 999 (the badge shows 99+).
	 * Visibility depends only on the audience columns and own-actor fields, so the rows are
	 * counted per distinct audience shape (GROUP BY) and each shape is checked once in JS: no
	 * payloads are loaded and no page loop runs.
	 */
	unreadCount(principal: Principal): number {
		const filter = this.#filterSql('unread', this.ctx.now());
		const platform = this.#platformReader(principal);
		const shapes = this.ctx.sqlite
			.query<
				Pick<NotificationRow, 'audience_type' | 'audience_id' | 'audience_permission' | 'actor_user_id' | 'notify_actor'> & { total: number },
				Array<string | number | null>
			>(
				`SELECT n.audience_type, n.audience_id, n.audience_permission, n.actor_user_id, n.notify_actor, COUNT(*) AS total
				 FROM notifications n
				 LEFT JOIN notification_receipts r ON r.notification_id = n.id AND r.user_id = ?
				 WHERE ((n.audience_type = 'user' AND n.audience_id = ?) OR (n.audience_type = 'org' AND n.audience_id = ?) OR (n.audience_type = 'platform' AND ? = 1))
				 ${filter.sql}
				 GROUP BY n.audience_type, n.audience_id, n.audience_permission, n.actor_user_id, n.notify_actor`,
			)
			.all(principal.userId, principal.userId, principal.orgId, platform, ...filter.params);
		let total = 0;
		for (const shape of shapes) if (this.visibleTo(principal, shape)) total += shape.total;
		return Math.min(total, 999);
	}

	// ── receipts ──────────────────────────────────────────────────────────────────────────────

	#visibleRows(principal: Principal, ids: string[] | 'all'): NotificationRow[] {
		if (ids === 'all') return this.#candidates(principal, 'AND r.archived_at IS NULL', [], 2000);
		if (ids.length === 0) return [];
		const byId = new Map<string, NotificationRow>();
		const unique = [...new Set(ids)];
		for (let i = 0; i < unique.length; i += 400) {
			const chunk = unique.slice(i, i + 400);
			const placeholders = chunk.map(() => '?').join(', ');
			for (const row of this.ctx.sqlite
				.query<NotificationRow, [string, ...string[]]>(
					`SELECT n.*, r.read_at, r.archived_at, r.snoozed_until FROM notifications n
					 LEFT JOIN notification_receipts r ON r.notification_id = n.id AND r.user_id = ?
					 WHERE n.id IN (${placeholders})`,
				)
				.all(principal.userId, ...chunk)) {
				if (this.visibleTo(principal, row)) byId.set(row.id, row);
			}
		}
		return ids.flatMap((id) => {
			const row = byId.get(id);
			return row ? [row] : [];
		});
	}

	/**
	 * `newlyRead` (state `read` only) lists the notifications this call took from unread to read,
	 * leaving out snoozed ones, so "Mark all read" can be undone exactly (D372): marking those
	 * unread again restores the inbox without touching anything that was already read.
	 */
	mark(
		principal: Principal,
		ids: string[] | 'all',
		state: 'read' | 'unread' | 'archived' | 'unarchived',
	): { changed: number; unread: number; newlyRead?: string[] } {
		const now = this.ctx.now();
		const rows = this.#visibleRows(principal, ids);
		const targets = rows.map((row) => row.id);
		const newlyRead =
			state === 'read'
				? rows
						.filter(
							(row) =>
								(row.read_at ?? null) === null &&
								!(row.snoozed_until !== null && row.snoozed_until !== undefined && row.snoozed_until > now),
						)
						.map((row) => row.id)
				: undefined;
		const write = this.ctx.sqlite.transaction(() => {
			for (const id of targets) {
				const set =
					state === 'read'
						? 'read_at = COALESCE(read_at, ?)'
						: state === 'unread'
							? 'read_at = NULL, archived_at = NULL, snoozed_until = NULL, updated_at = ?'
							: state === 'archived'
								? 'archived_at = ?, read_at = COALESCE(read_at, excluded.archived_at)'
								: 'archived_at = NULL, updated_at = ?';
				this.ctx.sqlite.run(
					`INSERT INTO notification_receipts (notification_id, user_id, read_at, archived_at, updated_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT (notification_id, user_id) DO UPDATE SET ${set}${state === 'read' || state === 'archived' ? ', updated_at = excluded.updated_at' : ''}`,
					[
						id,
						principal.userId,
						state === 'read' || state === 'archived' ? now : null,
						state === 'archived' ? now : null,
						now,
						...(state === 'read' || state === 'archived' || state === 'unread' || state === 'unarchived' ? [now] : []),
					],
				);
			}
		});
		write();
		this.bus.publish({ kind: 'receipts', userId: principal.userId, ids: ids === 'all' ? 'all' : targets, state });
		return { changed: targets.length, unread: this.unreadCount(principal), ...(newlyRead ? { newlyRead } : {}) };
	}

	snooze(principal: Principal, ids: string[], until: string): { changed: number; unread: number } {
		const at = Date.parse(until);
		const now = this.ctx.now();
		if (!Number.isFinite(at) || at <= now) throw new ValidationError('Snooze until a time in the future.');
		if (at > now + 30 * 24 * 60 * 60 * 1000) throw new ValidationError('Snooze for at most 30 days.');
		const targets = this.#visibleRows(principal, ids).map((row) => row.id);
		const write = this.ctx.sqlite.transaction(() => {
			for (const id of targets)
				this.ctx.sqlite.run(
					`INSERT INTO notification_receipts (notification_id, user_id, snoozed_until, updated_at) VALUES (?, ?, ?, ?)
					 ON CONFLICT (notification_id, user_id) DO UPDATE SET snoozed_until = excluded.snoozed_until, read_at = NULL, updated_at = excluded.updated_at`,
					[id, principal.userId, at, now],
				);
		});
		write();
		this.bus.publish({ kind: 'receipts', userId: principal.userId, ids: targets, state: 'snoozed' });
		return { changed: targets.length, unread: this.unreadCount(principal) };
	}

	// ── preferences ───────────────────────────────────────────────────────────────────────────

	preferences(userId: string): NotificationPreferences {
		try {
			const row = this.ctx.sqlite
				.query<{ preferences_json: string }, [string]>('SELECT preferences_json FROM notification_preferences WHERE user_id = ?')
				.get(userId);
			return parsePreferences(row?.preferences_json);
		} catch {
			return structuredClone(defaultNotificationPreferences);
		}
	}

	/** `preferences()` for many people in one query (chunked), keyed by user id. */
	#preferencesFor(userIds: string[]): Map<string, NotificationPreferences> {
		const out = new Map<string, NotificationPreferences>();
		const unique = [...new Set(userIds)];
		for (let i = 0; i < unique.length; i += 400) {
			const chunk = unique.slice(i, i + 400);
			try {
				const rows = this.ctx.sqlite
					.query<{ user_id: string; preferences_json: string }, string[]>(
						`SELECT user_id, preferences_json FROM notification_preferences WHERE user_id IN (${chunk.map(() => '?').join(', ')})`,
					)
					.all(...chunk);
				for (const row of rows) out.set(row.user_id, parsePreferences(row.preferences_json));
			} catch {
				// Same fallback as preferences(): these people get the defaults.
			}
		}
		// Anyone without a stored row (or whose chunk failed) gets the defaults, as preferences() does.
		for (const userId of unique) if (!out.has(userId)) out.set(userId, parsePreferences(undefined));
		return out;
	}

	setPreferences(principal: Principal, raw: unknown): NotificationPreferences {
		const parsed = notificationPreferencesSchema.safeParse(raw);
		if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid preferences.');
		const preferences = parsed.data;
		// The preferences page sends channels and quiet hours only; it must not undo a dismissed card.
		if (!(typeof raw === 'object' && raw !== null && 'dismissedCards' in raw))
			preferences.dismissedCards = this.preferences(principal.userId).dismissedCards;
		for (const zone of [preferences.quietHours?.timezone, preferences.digest?.timezone]) {
			if (zone !== undefined && !isValidTimeZone(zone)) throw new ValidationError(`Unknown time zone "${zone}".`);
		}
		// Required topics keep their in-app channel no matter what was sent.
		for (const [topic, choice] of Object.entries(preferences.topics)) {
			if (notificationTopicInfo(topic).required && choice.inApp === false) delete choice.inApp;
		}
		this.ctx.sqlite.run(
			`INSERT INTO notification_preferences (user_id, preferences_json, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT (user_id) DO UPDATE SET preferences_json = excluded.preferences_json, updated_at = excluded.updated_at`,
			[principal.userId, JSON.stringify(preferences), this.ctx.now()],
		);
		return preferences;
	}

	/**
	 * Hide or show one dashboard card for this person (D370), keeping the rest of their
	 * preferences as stored. Returns the dismissed list after the change.
	 */
	setCardDismissed(principal: Principal, card: string, dismissed: boolean): string[] {
		const id = card.trim();
		if (!id || id.length > 80) throw new ValidationError('Unknown card.');
		const preferences = this.preferences(principal.userId);
		const rest = preferences.dismissedCards.filter((entry) => entry !== id);
		// Newest last; the oldest entries fall off at the schema's limit.
		preferences.dismissedCards = (dismissed ? [...rest, id] : rest).slice(-50);
		this.ctx.sqlite.run(
			`INSERT INTO notification_preferences (user_id, preferences_json, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT (user_id) DO UPDATE SET preferences_json = excluded.preferences_json, updated_at = excluded.updated_at`,
			[principal.userId, JSON.stringify(preferences), this.ctx.now()],
		);
		return preferences.dismissedCards;
	}

	// ── delivery ──────────────────────────────────────────────────────────────────────────────

	/** People in an audience, for push and email (in-app reads resolve the audience on read). */
	recipients(audience: { type: string; id: string | null; permission: string | null }): Recipient[] {
		try {
			if (audience.type === 'user' && audience.id) {
				const row = this.ctx.sqlite.query<{ email: string | null }, [string]>('SELECT email FROM "user" WHERE id = ?').get(audience.id);
				return [{ userId: audience.id, email: row?.email ?? null }];
			}
			if (audience.type === 'org' && audience.id) {
				const rows = this.ctx.sqlite
					.query<{ userId: string; role: string; email: string | null }, [string, number]>(
						'SELECT m.userId AS userId, m.role AS role, u.email AS email FROM member m LEFT JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? LIMIT ?',
					)
					.all(audience.id, MAX_RECIPIENTS);
				return rows
					.filter((row) => {
						if (!audience.permission) return true;
						const granted = roles[row.role as Role] as readonly string[] | undefined;
						return granted?.includes(audience.permission) ?? false;
					})
					.map((row) => ({ userId: row.userId, email: row.email }));
			}
			if (audience.type === 'platform') {
				const rows = this.ctx.sqlite
					.query<{ id: string; email: string | null; role: string | null }, [number]>('SELECT id, email, role FROM "user" WHERE role IS NOT NULL LIMIT ?')
					.all(MAX_RECIPIENTS);
				return rows
					.filter((row) => (row.role ?? '').split(',').some((role) => role.trim() === 'admin'))
					.map((row) => ({ userId: row.id, email: row.email }));
			}
		} catch {
			// The auth tables are missing in some tests and very early in first boot.
		}
		return [];
	}

	async #deliver(row: NotificationRow): Promise<void> {
		const { push, email } = this.#delivery;
		if (!push && !email) return;
		const now = this.ctx.now();
		const people = this.recipients({ type: row.audience_type, id: row.audience_id, permission: row.audience_permission }).filter(
			(person) => row.notify_actor || row.audience_type === 'user' || person.userId !== row.actor_user_id,
		);
		const pushTo: string[] = [];
		const mailTo: string[] = [];
		const preferencesByUser = this.#preferencesFor(people.map((person) => person.userId));
		for (const person of people) {
			const preferences = preferencesByUser.get(person.userId) ?? structuredClone(defaultNotificationPreferences);
			const wantsMail = Boolean(email && person.email && topicChannelEnabled(preferences, row.topic, 'email'));
			// Quiet hours (D437): push is skipped, email is held and sent as one message when they end.
			const toDigest = Boolean(email && person.email && topicInDigest(preferences, row.topic));
			if (row.severity !== 'critical' && inQuietHours(preferences, now)) {
				if (wantsMail) this.#queue(person.userId, row.id, 'quiet');
				else if (toDigest) this.#queue(person.userId, row.id, 'digest');
				continue;
			}
			if (push && topicChannelEnabled(preferences, row.topic, 'push')) pushTo.push(person.userId);
			if (wantsMail) mailTo.push(person.email!);
			else if (toDigest) this.#queue(person.userId, row.id, 'digest');
		}
		const url = row.href ?? '/notifications';
		const text = row.body ? `${row.title}\n\n${row.body}` : row.title;
		await Promise.allSettled([
			push && pushTo.length
				? push(pushTo, { title: row.title, body: row.body ?? '', url, tag: row.group_key ?? row.id, severity: row.severity })
				: Promise.resolve(),
			email && mailTo.length
				? email(mailTo, {
						subject: `Yoal: ${row.title}`,
						text: `${text}\n\n${url.startsWith('/') ? `${this.ctx.config.platformOrigin}${url}` : url}\n\nChange what you receive in Settings → Notification preferences.`,
					})
				: Promise.resolve(),
		]);
	}

	// ── maintenance ───────────────────────────────────────────────────────────────────────────

	/** Delete notifications past retention and receipts that point nowhere. */
	sweep(): number {
		const cutoff = this.ctx.now() - inboxLimits.notificationRetentionDays * 24 * 60 * 60 * 1000;
		const removed = this.ctx.sqlite.run('DELETE FROM notifications WHERE updated_at < ?', [cutoff]).changes;
		this.ctx.sqlite.run(
			"DELETE FROM notification_receipts WHERE notification_id NOT LIKE 'notice:%' AND notification_id NOT IN (SELECT id FROM notifications)",
		);
		this.ctx.sqlite.run(
			'DELETE FROM notification_digest_queue WHERE created_at < ? OR notification_id NOT IN (SELECT id FROM notifications)',
			[this.ctx.now() - DIGEST_QUEUE_DAYS * 24 * 60 * 60 * 1000],
		);
		return removed;
	}

	// ── held email and the daily digest (D437) ────────────────────────────────────────────────

	#queue(userId: string, notificationId: string, reason: 'quiet' | 'digest'): void {
		try {
			// A held email wins over a digest line for the same notification (a grouped repeat).
			this.ctx.sqlite.run(
				`INSERT INTO notification_digest_queue (user_id, notification_id, reason, created_at) VALUES (?, ?, ?, ?)
				 ON CONFLICT (user_id, notification_id) DO UPDATE SET reason = CASE WHEN excluded.reason = 'quiet' THEN 'quiet' ELSE reason END`,
				[userId, notificationId, reason, this.ctx.now()],
			);
		} catch (error) {
			console.error('[inbox] could not queue an email:', (error as Error).message);
		}
	}

	/**
	 * Send held quiet-hours email to people whose quiet hours have ended, and each person's daily
	 * digest once their local digest hour has come. Items already read or archived are left out.
	 * Runs from the maintenance loop (every minute).
	 */
	async digestTick(): Promise<{ held: number; digests: number }> {
		const result = { held: 0, digests: 0 };
		const email = this.#delivery.email;
		if (!email) return result;
		const now = this.ctx.now();
		const users = this.ctx.sqlite
			.query<{ user_id: string }, []>('SELECT DISTINCT user_id FROM notification_digest_queue')
			.all()
			.map((row) => row.user_id);
		for (const userId of users) {
			const preferences = this.preferences(userId);
			const address = this.recipients({ type: 'user', id: userId, permission: null })[0]?.email ?? null;
			if (!address) {
				this.ctx.sqlite.run('DELETE FROM notification_digest_queue WHERE user_id = ?', [userId]);
				continue;
			}
			if (!inQuietHours(preferences, now)) {
				const queued = this.#queued(userId, 'quiet');
				const items = unreadOnly(queued);
				if (items.length) {
					try {
						await email([address], {
							subject: `Yoal: ${items.length === 1 ? items[0]!.title : `${items.length} notifications from your quiet hours`}`,
							text: this.#digestText('Held during your quiet hours:', items),
						});
						result.held += 1;
					} catch (error) {
						// Keep the queue so the next tick retries; other users still get their turn.
						console.error('[inbox] could not send held notifications:', (error as Error).message);
						continue;
					}
				}
				this.#clearQueued(userId, 'quiet', queued);
			}
			const digest = preferences.digest;
			if (!digest?.enabled) {
				this.ctx.sqlite.run("DELETE FROM notification_digest_queue WHERE user_id = ? AND reason = 'digest'", [userId]);
				continue;
			}
			const local = localClock(digest.timezone, now);
			if (local.hour < digest.hour) continue;
			const last = this.ctx.sqlite
				.query<{ last_date: string }, [string]>('SELECT last_date FROM notification_digest_state WHERE user_id = ?')
				.get(userId);
			if (last?.last_date === local.date) continue;
			const queued = this.#queued(userId, 'digest');
			const items = unreadOnly(queued);
			if (items.length) {
				try {
					await email([address], {
						subject: `Yoal digest for ${local.date}: ${items.length} unread`,
						text: this.#digestText(`Unread in your inbox, from topics you don't get by push or email:`, items),
					});
				} catch (error) {
					// Not marked sent, so the next tick retries today's digest.
					console.error('[inbox] could not send the digest:', (error as Error).message);
					continue;
				}
				result.digests += 1;
			}
			this.#clearQueued(userId, 'digest', queued);
			this.ctx.sqlite.run(
				`INSERT INTO notification_digest_state (user_id, last_date, sent_at) VALUES (?, ?, ?)
				 ON CONFLICT (user_id) DO UPDATE SET last_date = excluded.last_date, sent_at = excluded.sent_at`,
				[userId, local.date, now],
			);
		}
		return result;
	}

	/** A person's queued notifications of one kind, read or not. They stay queued until sent. */
	#queued(userId: string, reason: 'quiet' | 'digest'): NotificationRow[] {
		return this.ctx.sqlite
			.query<NotificationRow, [string, string, string]>(
				`SELECT n.*, r.read_at, r.archived_at, r.snoozed_until FROM notification_digest_queue q
				 JOIN notifications n ON n.id = q.notification_id
				 LEFT JOIN notification_receipts r ON r.notification_id = n.id AND r.user_id = ?
				 WHERE q.user_id = ? AND q.reason = ?
				 ORDER BY n.updated_at DESC`,
			)
			.all(userId, userId, reason);
	}

	/** Drop only the queue rows that were read, so items queued while the send was in flight survive. */
	#clearQueued(userId: string, reason: 'quiet' | 'digest', queued: NotificationRow[]): void {
		if (!queued.length) return;
		const ids = queued.map((row) => row.id);
		this.ctx.sqlite.run(
			`DELETE FROM notification_digest_queue WHERE user_id = ? AND reason = ? AND notification_id IN (${ids.map(() => '?').join(', ')})`,
			[userId, reason, ...ids],
		);
	}

	#digestText(intro: string, items: NotificationRow[]): string {
		const origin = this.ctx.config.platformOrigin;
		const lines = items.slice(0, DIGEST_MAX_ITEMS).map((row) => {
			const url = row.href ? (row.href.startsWith('/') ? `${origin}${row.href}` : row.href) : `${origin}/notifications`;
			const flag = row.severity === 'critical' || row.severity === 'warning' ? `[${row.severity}] ` : '';
			const count = row.count > 1 ? ` (×${row.count})` : '';
			const org = this.#orgName(row.org_id);
			return `• ${flag}${row.title}${count}${org ? ` · ${org}` : ''}\n  ${url}`;
		});
		const more = items.length > DIGEST_MAX_ITEMS ? `\n…and ${items.length - DIGEST_MAX_ITEMS} more.` : '';
		return `${intro}\n\n${lines.join('\n')}${more}\n\nOpen your inbox: ${origin}/notifications\nChange what you receive in Settings → Notification preferences.`;
	}

	// ── rows ──────────────────────────────────────────────────────────────────────────────────

	#row(id: string, userId?: string): NotificationRow | null {
		return (
			this.ctx.sqlite
				.query<NotificationRow, [string, string]>(
					`SELECT n.*, r.read_at, r.archived_at, r.snoozed_until FROM notifications n
					 LEFT JOIN notification_receipts r ON r.notification_id = n.id AND r.user_id = ?
					 WHERE n.id = ?`,
				)
				.get(userId ?? '', id) ?? null
		);
	}

	/** Row for the bus: audience only, no receipts. */
	audienceOf(id: string): Pick<NotificationRow, 'audience_type' | 'audience_id' | 'audience_permission' | 'actor_user_id' | 'notify_actor'> | null {
		return (
			this.ctx.sqlite
				.query<NotificationRow, [string]>('SELECT audience_type, audience_id, audience_permission, actor_user_id, notify_actor FROM notifications WHERE id = ?')
				.get(id) ?? null
		);
	}

	#orgName(orgId: string | null): string | null {
		if (!orgId) return null;
		const cached = this.#orgNames.get(orgId);
		const now = this.ctx.now();
		if (cached && now - cached.at < 60_000) return cached.name;
		try {
			const row = this.ctx.sqlite.query<{ name: string }, [string]>('SELECT name FROM organization WHERE id = ?').get(orgId);
			const name = row?.name ?? null;
			if (name) this.#orgNames.set(orgId, { name, at: now });
			return name;
		} catch {
			return null;
		}
	}

	#view(row: NotificationRow): NotificationView {
		const subject: ActivitySubject | null = row.subject_kind && row.subject_id
			? { kind: row.subject_kind, id: row.subject_id, ...(row.subject_label ? { label: row.subject_label } : {}) }
			: null;
		const iso = (value: number | null | undefined) => (value ? new Date(value).toISOString() : null);
		const snoozed = row.snoozed_until && row.snoozed_until > this.ctx.now() ? row.snoozed_until : null;
		return {
			id: row.id,
			topic: row.topic,
			severity: row.severity,
			title: row.title,
			body: row.body,
			orgId: row.org_id,
			orgName: this.#orgName(row.org_id),
			href: row.href,
			actions: parseJson<NotificationAction[]>(row.actions_json, []),
			subject,
			activityId: row.activity_id,
			count: row.count,
			createdAt: new Date(row.created_at).toISOString(),
			updatedAt: new Date(row.updated_at).toISOString(),
			readAt: iso(row.read_at),
			archivedAt: iso(row.archived_at),
			snoozedUntil: iso(snoozed),
		};
	}
}

export type { NotificationAudience };
