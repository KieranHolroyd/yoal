/* eslint-disable svelte/prefer-svelte-reactivity -- listener maps and timestamps here are not reactive state; reactive lists are $state arrays replaced on change */
import { browser } from '$app/env';
import { SvelteMap } from 'svelte/reactivity';
import {
	isTerminalActivity,
	type ActivityStatus,
	type ActivityView,
	type InboxSnapshot,
	type NoticeView,
	type NotificationPreferences,
	type NotificationSeverity,
	type NotificationView
} from '@yoal/contracts';

/**
 * The dashboard's notification centre state (docs/NOTIFICATIONS.md §8). One instance per tab,
 * fed by `GET /api/v1/inbox/stream` (SSE) with a polling fallback, shared by the bell, the panel,
 * the `/activity` and `/notifications` pages, live toasts and any page that follows a job.
 *
 * Besides the server's records it keeps two client-only lists:
 * - **local activities**: work that runs in this browser (uploads, downloads), shown beside server
 *   jobs so "what is running" has one answer;
 * - **session entries**: the results of actions taken in this tab (every toast), so a toast that
 *   vanished can be read again from the bell.
 */

export type InboxTab = 'inbox' | 'activity';
export type StreamState = 'idle' | 'connecting' | 'live' | 'polling' | 'offline';

export interface LocalActivity {
	id: string;
	title: string;
	status: ActivityStatus;
	message: string | null;
	progress: { done: number; total: number; failed: number } | null;
	startedAt: string;
	finishedAt: string | null;
	error: string | null;
	cancel?: () => void;
	href?: string | null;
}

export interface SessionEntry {
	id: string;
	severity: NotificationSeverity;
	title: string;
	body: string | null;
	at: string;
	href?: string | null;
}

export interface LocalActivityHandle {
	readonly id: string;
	update(patch: Partial<Pick<LocalActivity, 'title' | 'message' | 'progress' | 'status'>>): void;
	succeed(message?: string | null): void;
	fail(error: string): void;
	cancelled(): void;
}

const SESSION_KEY = 'yoal.inbox.session';
const SESSION_MAX = 50;
const POLL_MS = 20_000;
const RETRY_STREAM_MS = 60_000;
/** While work runs (an update restarting the control plane, say), fall back and retry faster. */
const BUSY_POLL_MS = 3_000;
const BUSY_RETRY_STREAM_MS = 10_000;

type ActivityListener = (activity: ActivityView) => void;

async function post(url: string, body?: unknown, method = 'POST'): Promise<unknown> {
	const response = await fetch(url, {
		method,
		headers: body === undefined ? {} : { 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	const data = await response.json().catch(() => ({}));
	if (!response.ok)
		throw new Error(
			(data as { message?: string }).message ?? `Request failed (${response.status})`
		);
	return data;
}

export class InboxStore {
	state = $state<StreamState>('idle');
	unread = $state(0);
	notifications = $state<NotificationView[]>([]);
	notices = $state<NoticeView[]>([]);
	active = $state<ActivityView[]>([]);
	recent = $state<ActivityView[]>([]);
	local = $state<LocalActivity[]>([]);
	session = $state<SessionEntry[]>([]);
	open = $state(false);
	tab = $state<InboxTab>('inbox');
	/** Activities fetched on their own (a detail page, a followed job not in the bell's window). */
	readonly tracked = new SvelteMap<string, ActivityView>();
	/** The ids that changed most recently, for a short highlight. */
	flash = $state<string | null>(null);
	preferences = $state<Pick<NotificationPreferences, 'desktop'>>({ desktop: true });
	loaded = $state(false);

	#source: EventSource | null = null;
	#errors = 0;
	#pollTimer: ReturnType<typeof setTimeout> | null = null;
	#retryTimer: ReturnType<typeof setTimeout> | null = null;
	#listeners = new Map<string, Set<ActivityListener>>();
	#matchers = new Set<{ match: (activity: ActivityView) => boolean; listener: ActivityListener }>();
	#started = false;

	readonly runningCount = $derived(
		this.active.filter((a) => !isTerminalActivity(a.status)).length +
			this.local.filter((a) => !isTerminalActivity(a.status)).length
	);
	/** Notices that ask for a decision or warn; info notices do not light the badge. */
	readonly attentionCount = $derived(
		this.notices.filter((n) => n.severity === 'critical' || n.severity === 'warning').length
	);
	readonly badge = $derived(this.unread + this.attentionCount);
	readonly banners = $derived(this.notices.filter((n) => n.presentation === 'banner'));

	// ── lifecycle ─────────────────────────────────────────────────────────────────────────────

	start(): void {
		if (!browser || this.#started) return;
		this.#started = true;
		try {
			const saved = sessionStorage.getItem(SESSION_KEY);
			if (saved) this.session = JSON.parse(saved) as SessionEntry[];
		} catch {
			/* private mode */
		}
		void fetch('/api/v1/notifications/preferences')
			.then((r) => (r.ok ? r.json() : null))
			.then((data: { preferences?: NotificationPreferences } | null) => {
				if (data?.preferences) this.preferences = { desktop: data.preferences.desktop };
			})
			.catch(() => undefined);
		this.#connect();
		document.addEventListener('visibilitychange', this.#onVisible);
	}

	stop(): void {
		this.#source?.close();
		this.#source = null;
		if (this.#pollTimer) clearTimeout(this.#pollTimer);
		if (this.#retryTimer) clearTimeout(this.#retryTimer);
		this.#pollTimer = null;
		this.#retryTimer = null;
		this.#started = false;
		if (browser) document.removeEventListener('visibilitychange', this.#onVisible);
		this.state = 'idle';
	}

	#onVisible = () => {
		if (document.visibilityState === 'visible' && this.state !== 'live') void this.refresh();
	};

	#connect(): void {
		if (typeof EventSource === 'undefined') {
			this.#poll();
			return;
		}
		this.state = 'connecting';
		const source = new EventSource('/api/v1/inbox/stream');
		this.#source = source;
		source.addEventListener('snapshot', (event) => {
			this.#errors = 0;
			this.state = 'live';
			if (this.#pollTimer) {
				clearTimeout(this.#pollTimer);
				this.#pollTimer = null;
			}
			this.#apply(JSON.parse((event as MessageEvent).data) as InboxSnapshot);
		});
		source.addEventListener('activity', (event) =>
			this.#upsert(
				(JSON.parse((event as MessageEvent).data) as { activity: ActivityView }).activity,
				true
			)
		);
		source.addEventListener('notification', (event) => {
			const data = JSON.parse((event as MessageEvent).data) as {
				notification: NotificationView;
				unread: number;
			};
			this.#receive(data.notification, data.unread);
		});
		source.addEventListener('receipts', (event) => {
			const data = JSON.parse((event as MessageEvent).data) as {
				ids: string[] | 'all';
				state: string;
				unread: number;
			};
			this.#applyReceipts(data.ids, data.state, data.unread);
		});
		source.addEventListener('notices', (event) => {
			this.notices = (
				JSON.parse((event as MessageEvent).data) as { notices: NoticeView[] }
			).notices;
		});
		source.onerror = () => {
			this.#errors += 1;
			// EventSource retries on its own; after a few failures fall back to polling and try the
			// stream again later (a proxy that buffers SSE, or the control plane restarting).
			if (this.#errors >= 3 && this.state !== 'polling') {
				source.close();
				this.#source = null;
				this.#poll();
				this.#retryTimer = setTimeout(
					() => {
						this.#retryTimer = null;
						if (this.#started && !this.#source) this.#connect();
					},
					this.runningCount > 0 ? BUSY_RETRY_STREAM_MS : RETRY_STREAM_MS
				);
			}
		};
	}

	#poll(): void {
		this.state = 'polling';
		void this.refresh();
		if (!this.#pollTimer) this.#schedulePoll();
	}

	/** The fallback's next snapshot: soon while work runs, so its end is not missed for long. */
	#schedulePoll(): void {
		this.#pollTimer = setTimeout(
			() => {
				this.#pollTimer = null;
				if (this.state !== 'polling' && this.state !== 'offline') return;
				// A hidden tab skips the snapshot fetch; #onVisible refreshes when it is shown again.
				if (document.visibilityState === 'visible') void this.refresh();
				this.#schedulePoll();
			},
			this.runningCount > 0 ? BUSY_POLL_MS : POLL_MS
		);
	}

	/** Load a fresh snapshot (polling mode, tab focus, after an action that changed many rows). */
	async refresh(): Promise<void> {
		try {
			const response = await fetch('/api/v1/inbox', { cache: 'no-store' });
			if (!response.ok) throw new Error(String(response.status));
			this.#apply((await response.json()) as InboxSnapshot);
			if (this.state === 'offline') this.state = this.#source ? 'live' : 'polling';
		} catch {
			if (this.state === 'polling') this.state = 'offline';
		}
	}

	#apply(snapshot: InboxSnapshot): void {
		this.unread = snapshot.unread;
		this.notifications = snapshot.notifications;
		this.notices = snapshot.notices;
		this.active = snapshot.activities.active;
		this.recent = snapshot.activities.recent;
		for (const activity of [...snapshot.activities.active, ...snapshot.activities.recent])
			this.#emit(activity);
		this.loaded = true;
	}

	// ── activities ────────────────────────────────────────────────────────────────────────────

	#upsert(activity: ActivityView, live: boolean): void {
		const previous = this.activity(activity.id);
		const finished = isTerminalActivity(activity.status);
		this.active = finished
			? this.active.filter((a) => a.id !== activity.id)
			: upsertList(this.active, activity);
		this.recent = finished
			? upsertList(this.recent, activity).slice(0, 25)
			: this.recent.filter((a) => a.id !== activity.id);
		if (this.tracked.has(activity.id)) this.tracked.set(activity.id, activity);
		if (live && previous && !isTerminalActivity(previous.status) && finished) {
			this.flash = activity.id;
			setTimeout(() => {
				if (this.flash === activity.id) this.flash = null;
			}, 4000);
			if (activity.following)
				this.#desktop(
					activity.title + ' ' + doneWord(activity.status),
					activity.error ?? activity.message ?? '',
					activity.href ?? `/activity/${activity.id}`,
					activity.id
				);
		}
		this.#emit(activity);
	}

	/** The latest view of an activity this tab knows about. */
	activity(id: string): ActivityView | undefined {
		return (
			this.active.find((a) => a.id === id) ??
			this.recent.find((a) => a.id === id) ??
			this.tracked.get(id)
		);
	}

	/** Fetch and keep one activity live (detail pages, toasts, pages following a job). */
	async track(id: string): Promise<ActivityView | null> {
		try {
			const data = (await (
				await fetch(`/api/v1/activities/${encodeURIComponent(id)}`, { cache: 'no-store' })
			).json()) as { activity?: ActivityView };
			if (!data.activity) return null;
			this.tracked.set(id, data.activity);
			this.#emit(data.activity);
			return data.activity;
		} catch {
			return null;
		}
	}

	/** Call `listener` with every update of one activity; returns an unsubscribe. */
	watch(id: string, listener: ActivityListener): () => void {
		const set = this.#listeners.get(id) ?? new Set();
		set.add(listener);
		this.#listeners.set(id, set);
		const current = this.activity(id);
		if (current) listener(current);
		else void this.track(id);
		return () => {
			set.delete(listener);
			if (set.size === 0) this.#listeners.delete(id);
		};
	}

	/**
	 * Call `refresh` (debounced) whenever an activity matching `match` changes: pages that show
	 * the state a job changes (nodes during an update or drain) refresh on the job's events
	 * instead of polling. Returns an unsubscribe, so it fits an `$effect`.
	 */
	refreshOn(
		match: (activity: ActivityView) => boolean,
		refresh: () => unknown,
		delayMs = 600
	): () => void {
		let timer: ReturnType<typeof setTimeout> | null = null;
		const entry = {
			match,
			listener: () => {
				if (timer) clearTimeout(timer);
				timer = setTimeout(() => {
					timer = null;
					void refresh();
				}, delayMs);
			}
		};
		this.#matchers.add(entry);
		return () => {
			if (timer) clearTimeout(timer);
			this.#matchers.delete(entry);
		};
	}

	#emit(activity: ActivityView): void {
		for (const entry of this.#matchers) {
			try {
				if (entry.match(activity)) entry.listener(activity);
			} catch (error) {
				console.error('[inbox] activity matcher failed', error);
			}
		}
		for (const listener of this.#listeners.get(activity.id) ?? []) {
			try {
				listener(activity);
			} catch (error) {
				console.error('[inbox] activity listener failed', error);
			}
		}
	}

	async cancel(id: string): Promise<void> {
		const data = (await post(`/api/v1/activities/${encodeURIComponent(id)}/cancel`)) as {
			activity: ActivityView;
		};
		this.#upsert(data.activity, false);
	}

	async follow(id: string, on: boolean): Promise<void> {
		const data = (await post(
			`/api/v1/activities/${encodeURIComponent(id)}/follow`,
			undefined,
			on ? 'POST' : 'DELETE'
		)) as { activity: ActivityView };
		this.#upsert(data.activity, false);
		if (on) void this.askDesktopPermission();
	}

	// ── local (browser) activities ────────────────────────────────────────────────────────────

	startLocal(input: {
		title: string;
		message?: string | null;
		total?: number;
		cancel?: () => void;
		href?: string | null;
	}): LocalActivityHandle {
		const id = `local_${Math.random().toString(36).slice(2, 10)}`;
		this.local = [
			{
				id,
				title: input.title,
				status: 'running' as ActivityStatus,
				message: input.message ?? null,
				progress: input.total ? { done: 0, total: input.total, failed: 0 } : null,
				startedAt: new Date().toISOString(),
				finishedAt: null,
				error: null,
				cancel: input.cancel,
				href: input.href ?? null
			},
			...this.local
		].slice(0, 30);
		const patch = (changes: Partial<LocalActivity>) => {
			this.local = this.local.map((a) => (a.id === id ? { ...a, ...changes } : a));
		};
		const finish = (status: ActivityStatus, message: string | null, error: string | null) => {
			patch({ status, message, error, finishedAt: new Date().toISOString(), cancel: undefined });
			const entry = this.local.find((a) => a.id === id);
			if (entry)
				this.record({
					severity:
						status === 'succeeded' ? 'success' : status === 'cancelled' ? 'warning' : 'critical',
					title: `${entry.title} ${doneWord(status)}`,
					body: error ?? message,
					href: entry.href ?? null
				});
		};
		return {
			id,
			update: (changes) => patch(changes),
			succeed: (message = null) => finish('succeeded', message, null),
			fail: (error) => finish('failed', null, error),
			cancelled: () => finish('cancelled', null, null)
		};
	}

	clearLocal(): void {
		this.local = this.local.filter((a) => !isTerminalActivity(a.status));
	}

	// ── notifications ─────────────────────────────────────────────────────────────────────────

	#receive(notification: NotificationView, unread: number): void {
		const existed = this.notifications.some((n) => n.id === notification.id);
		this.notifications = [
			notification,
			...this.notifications.filter((n) => n.id !== notification.id)
		].slice(0, 100);
		this.unread = unread;
		this.flash = notification.id;
		setTimeout(() => {
			if (this.flash === notification.id) this.flash = null;
		}, 4000);
		if (!existed || notification.count > 1)
			this.#desktop(
				notification.title,
				notification.body ?? '',
				notification.href ?? '/notifications',
				notification.id,
				notification.severity
			);
	}

	#applyReceipts(ids: string[] | 'all', state: string, unread: number): void {
		const now = new Date().toISOString();
		const hit = (n: NotificationView) => ids === 'all' || ids.includes(n.id);
		this.notifications = this.notifications
			.map((n) => {
				if (!hit(n)) return n;
				if (state === 'read') return { ...n, readAt: n.readAt ?? now };
				if (state === 'unread') return { ...n, readAt: null, archivedAt: null, snoozedUntil: null };
				if (state === 'archived') return { ...n, archivedAt: now, readAt: n.readAt ?? now };
				if (state === 'unarchived') return { ...n, archivedAt: null };
				if (state === 'snoozed') return { ...n, snoozedUntil: now };
				return n;
			})
			.filter((n) => !(hit(n) && (state === 'archived' || state === 'snoozed')));
		this.unread = unread;
	}

	/**
	 * `newlyRead` (state `read`) lists what the call took from unread to read, so a caller can
	 * offer Undo by marking exactly those unread again (D372).
	 */
	async mark(
		ids: string[] | 'all',
		state: 'read' | 'unread' | 'archive' | 'unarchive'
	): Promise<{ newlyRead: string[] }> {
		const map = {
			read: 'read',
			unread: 'unread',
			archive: 'archived',
			unarchive: 'unarchived'
		} as const;
		const before = { notifications: this.notifications, unread: this.unread };
		const delta =
			ids === 'all' ? 0 : this.notifications.filter((n) => ids.includes(n.id) && !n.readAt).length;
		this.#applyReceipts(
			ids,
			map[state],
			state === 'read' || state === 'archive'
				? ids === 'all'
					? 0
					: Math.max(0, this.unread - delta)
				: this.unread
		);
		try {
			const result = (await post(
				`/api/v1/notifications/${state}`,
				ids === 'all' ? { all: true } : { ids }
			)) as { unread: number; newlyRead?: string[] };
			this.unread = result.unread;
			return { newlyRead: result.newlyRead ?? [] };
		} catch (error) {
			this.notifications = before.notifications;
			this.unread = before.unread;
			throw error;
		}
	}

	async snooze(ids: string[], until: Date): Promise<void> {
		this.#applyReceipts(ids, 'snoozed', this.unread);
		const result = (await post('/api/v1/notifications/snooze', {
			ids,
			until: until.toISOString()
		})) as { unread: number };
		this.unread = result.unread;
	}

	async dismissNotice(notice: NoticeView): Promise<void> {
		this.notices = this.notices.filter((n) => n.id !== notice.id);
		await post(`/api/v1/notices/${notice.id}`, { version: notice.version });
	}

	// ── session log (toasts) ──────────────────────────────────────────────────────────────────

	record(entry: Omit<SessionEntry, 'id' | 'at'> & { at?: string }): void {
		if (!browser) return;
		const item: SessionEntry = {
			id: `s_${Math.random().toString(36).slice(2, 10)}`,
			at: entry.at ?? new Date().toISOString(),
			...entry
		};
		this.session = [item, ...this.session].slice(0, SESSION_MAX);
		try {
			sessionStorage.setItem(SESSION_KEY, JSON.stringify(this.session));
		} catch {
			/* quota or private mode */
		}
	}

	clearSession(): void {
		this.session = [];
		try {
			sessionStorage.removeItem(SESSION_KEY);
		} catch {
			/* ignore */
		}
	}

	// ── panel ─────────────────────────────────────────────────────────────────────────────────

	show(tab?: InboxTab): void {
		if (tab) this.tab = tab;
		this.open = true;
	}

	// ── desktop notifications ─────────────────────────────────────────────────────────────────

	async askDesktopPermission(): Promise<NotificationPermission | 'unsupported'> {
		if (!browser || typeof Notification === 'undefined') return 'unsupported';
		if (Notification.permission === 'default') return Notification.requestPermission();
		return Notification.permission;
	}

	#desktop(
		title: string,
		body: string,
		href: string,
		tag: string,
		severity: NotificationSeverity = 'info'
	): void {
		if (!browser || typeof Notification === 'undefined' || !this.preferences.desktop) return;
		if (document.visibilityState === 'visible' || Notification.permission !== 'granted') return;
		if (severity === 'info' && !tag.startsWith('act_')) return;
		try {
			const shown = new Notification(title, { body, tag, icon: '/icons/icon-192.png' });
			shown.onclick = () => {
				window.focus();
				window.location.assign(href);
				shown.close();
			};
		} catch {
			/* some browsers only allow notifications from a service worker */
		}
	}
}

function upsertList(list: ActivityView[], activity: ActivityView): ActivityView[] {
	const index = list.findIndex((a) => a.id === activity.id);
	if (index === -1) return [activity, ...list];
	const next = [...list];
	next[index] = activity;
	return next;
}

export function doneWord(status: ActivityStatus): string {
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

/** The tab's centre. Only started in the browser by the dashboard layout. */
export const inbox = new InboxStore();
