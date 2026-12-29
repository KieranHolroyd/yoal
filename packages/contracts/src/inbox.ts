import * as z from 'zod';

/**
 * The notification centre (docs/NOTIFICATIONS.md, D307–D314).
 *
 * Three record kinds share one bell, one stream and one set of surfaces:
 *
 * - **Activities** (`act_…`): one row per piece of long-running work, whatever runs it (a mass
 *   operation, a flow, a build, a deployment, a backup, a self-update, a node update, a pipeline
 *   run). The owning service keeps its own domain tables; the activity is the uniform mirror that
 *   the bell, `/activity`, REST, MCP and the CLI read. "Jobs" in the product sense; the word
 *   `jobs` already names project cron jobs (docs/SCHEDULER.md), so the record is an activity.
 * - **Notifications** (`ntf_…`): a message for an audience (one person, an org's holders of a
 *   permission, or platform admins), with a topic, a severity, a link and optional actions. Each
 *   person keeps their own read, archived and snoozed state. Repeats with the same `groupKey`
 *   inside the group window fold into one notification with a count.
 * - **Notices**: standing conditions computed on read (What's new pending, storage not set up,
 *   shared-domain mode, an org suspended, an update available, a migration awaiting approval).
 *   They need attention until the condition clears, so they are never stored.
 */

export const ACTIVITY_ID_PREFIX = 'act_';
export const NOTIFICATION_ID_PREFIX = 'ntf_';
export const isActivityId = (id: string): boolean => id.startsWith(ACTIVITY_ID_PREFIX);
export const isNotificationId = (id: string): boolean => id.startsWith(NOTIFICATION_ID_PREFIX);

export const inboxLimits = {
	/** Notifications returned per page. */
	pageSize: 50,
	pageSizeMax: 200,
	/** Recent finished activities the bell keeps. */
	recentActivities: 25,
	/** Repeats inside this window fold into one notification (same groupKey + audience). */
	groupWindowMs: 6 * 60 * 60 * 1000,
	/** Notifications older than this are deleted by the maintenance sweep. */
	notificationRetentionDays: 30,
	/** An activity still `running` with no update for this long is marked `failed` (lost). */
	staleActivityMs: 6 * 60 * 60 * 1000,
	/** The longest `?wait=` on GET /activities/:id. */
	waitSecondsMax: 25,
	/** Free-text field caps. */
	titleMax: 200,
	bodyMax: 2000,
	messageMax: 500,
	actionsMax: 3,
	stepsMax: 20,
	/** Lines a source's log view returns. */
	logLinesMax: 2000,
	/** Activities a person can follow at once. */
	followsMax: 200,
} as const;

// ── Activities ────────────────────────────────────────────────────────────────────────────────

export const activityStatuses = ['queued', 'running', 'waiting', 'succeeded', 'partial', 'failed', 'cancelled'] as const;
export type ActivityStatus = (typeof activityStatuses)[number];
export const terminalActivityStatuses: readonly ActivityStatus[] = ['succeeded', 'partial', 'failed', 'cancelled'];
export const isTerminalActivity = (status: string): boolean =>
	(terminalActivityStatuses as readonly string[]).includes(status);

/**
 * Which service owns the work. The source owns cancel, retry and log for its activities; the
 * activity service never changes domain state itself.
 */
export const activitySources = [
	'operation',
	'flow',
	'build',
	'deployment',
	'pipeline',
	'backup',
	'restore',
	'self-update',
	'node-update',
	'node-drain',
	'node-join',
	'disk',
	'pool',
	'kubernetes',
	'platform-config',
	'drill',
	'database',
	'cloud-shell',
	'system',
] as const;
export type ActivitySource = (typeof activitySources)[number];

/** Who sees an activity: members of its org, platform admins, or only the person who started it. */
export const activityVisibilities = ['org', 'platform', 'private'] as const;
export type ActivityVisibility = (typeof activityVisibilities)[number];

export const activityStepStates = ['pending', 'running', 'done', 'failed', 'skipped'] as const;
export type ActivityStepState = (typeof activityStepStates)[number];

export interface ActivityStep {
	key: string;
	label: string;
	state: ActivityStepState;
}

export interface ActivitySubject {
	/** `project`, `database`, `node`, `platform`, … */
	kind: string;
	id: string;
	label?: string;
}

export interface ActivityActor {
	type: 'user' | 'apiKey' | 'agent' | 'system' | string;
	id: string | null;
	name: string | null;
}

export interface ActivityView {
	id: string;
	/** Null for platform work (self-update, node updates, platform prune). */
	orgId: string | null;
	source: ActivitySource;
	/** The owning service's id for the work (`op_…`, `flw_…`, a build id, …). */
	sourceId: string;
	/** What kind of work, e.g. `database.move`, `project.delete`, `self-update`, `build`. */
	kind: string;
	title: string;
	status: ActivityStatus;
	visibility: ActivityVisibility;
	/** Latest one-line progress ("Copying data", "Waiting for the node"). */
	message: string | null;
	/** Item progress when the source counts items; null when it does not. */
	progress: { done: number; total: number; failed: number } | null;
	/** Ordered phases when the source has them (the updater, a flow's known steps). */
	steps: ActivityStep[] | null;
	subject: ActivitySubject | null;
	actor: ActivityActor;
	/** Where the source shows this work in full (a deployment page, Platform → Updates). */
	href: string | null;
	/** The source can stop it now. */
	cancellable: boolean;
	/** The source can show a log for it (`GET /activities/:id/log`). */
	hasLog: boolean;
	/** Error text when it failed. */
	error: string | null;
	/** Only for the person reading: they get a notification when it finishes. */
	following: boolean;
	createdAt: string;
	startedAt: string | null;
	updatedAt: string;
	finishedAt: string | null;
	/** Estimated finish when the source can tell (median of recent runs of the same kind). */
	etaAt: string | null;
}

/** What a source passes when it starts or updates its mirror. All fields but the key are optional on update. */
export interface ActivityInput {
	source: ActivitySource;
	sourceId: string;
	kind: string;
	title: string;
	orgId: string | null;
	visibility?: ActivityVisibility;
	status?: ActivityStatus;
	message?: string | null;
	progress?: { done: number; total: number; failed?: number } | null;
	steps?: ActivityStep[] | null;
	subject?: ActivitySubject | null;
	actor?: Partial<ActivityActor> | null;
	href?: string | null;
	cancellable?: boolean;
	hasLog?: boolean;
	error?: string | null;
	/** Override the default notification on finish (see `activityFinishTopic`). */
	notify?: 'default' | 'never' | 'always';
}

export type ActivityPatch = Partial<Omit<ActivityInput, 'source' | 'sourceId'>>;

export const activityListQuerySchema = z.object({
	status: z.enum(['active', 'finished', 'failed', 'all']).default('all'),
	source: z.enum(activitySources).optional(),
	kind: z.string().max(80).optional(),
	subjectKind: z.string().max(40).optional(),
	subjectId: z.string().max(200).optional(),
	mine: z.coerce.boolean().optional(),
	before: z.string().max(40).optional(),
	limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type ActivityListQuery = z.input<typeof activityListQuerySchema>;

// ── Notifications ─────────────────────────────────────────────────────────────────────────────

export const notificationSeverities = ['info', 'success', 'warning', 'critical'] as const;
export type NotificationSeverity = (typeof notificationSeverities)[number];

/** Channels a notification can reach besides the bell, which every notification reaches. */
export const notificationChannels = ['inApp', 'push', 'email'] as const;
export type NotificationChannel = (typeof notificationChannels)[number];

export type NotificationAudience =
	| { type: 'user'; userId: string }
	/** Members of the org; with a permission, only those who hold it. */
	| { type: 'org'; orgId: string; permission?: string }
	/** Platform admins; with a capability, only those who hold it. */
	| { type: 'platform'; capability?: string };

export interface NotificationAction {
	label: string;
	href: string;
	primary?: boolean;
}

/** Topic groups, for the preferences page. */
export const notificationTopicGroups = ['jobs', 'deploys', 'data', 'alerts', 'platform', 'access'] as const;
export type NotificationTopicGroup = (typeof notificationTopicGroups)[number];

export interface NotificationTopicInfo {
	id: string;
	group: NotificationTopicGroup;
	label: string;
	description: string;
	/** Channel defaults; a person's preference overrides them. */
	defaults: Record<NotificationChannel, boolean>;
	/** The in-app channel cannot be turned off for this topic (security and access topics). */
	required?: boolean;
}

const channels = (inApp: boolean, push: boolean, email: boolean) => ({ inApp, push, email });

/**
 * The topic catalogue. A topic is what a person subscribes to; adding one needs no migration, and
 * an unknown stored topic is shown under its id with the `system` defaults.
 */
export const notificationTopics = [
	{ id: 'activity.succeeded', group: 'jobs', label: 'A job I follow finished', description: 'Work you started or chose to follow completed.', defaults: channels(true, false, false) },
	{ id: 'activity.failed', group: 'jobs', label: 'A job I follow failed', description: 'Work you started or chose to follow failed, partly failed or was cancelled.', defaults: channels(true, true, false) },
	{ id: 'deployment.failed', group: 'deploys', label: 'Deployment failed', description: 'A deployment or its build failed in your organisation.', defaults: channels(true, true, false) },
	{ id: 'deployment.promoted', group: 'deploys', label: 'Deployment promoted', description: 'A deployment went live in production.', defaults: channels(false, false, false) },
	{ id: 'pipeline.failed', group: 'deploys', label: 'Pipeline failed', description: 'A pipeline run failed.', defaults: channels(true, false, false) },
	{ id: 'cron.failed', group: 'jobs', label: 'Scheduled job failed or paused', description: 'A cron schedule’s run failed for good, it was paused after repeated failures, or it recovered.', defaults: channels(true, false, false) },
	{ id: 'backup.failed', group: 'data', label: 'Backup or restore failed', description: 'A database backup, restore or drill failed.', defaults: channels(true, true, true) },
	{ id: 'database.failover', group: 'data', label: 'Database failover', description: 'A database primary changed or a promotion needs a decision.', defaults: channels(true, true, false) },
	{ id: 'alert.firing', group: 'alerts', label: 'Alert firing', description: 'An alert rule or built-in alert started firing.', defaults: channels(true, false, false) },
	{ id: 'error.assigned', group: 'alerts', label: 'An app error was assigned to me', description: 'Someone assigned an app error issue to you.', defaults: channels(true, true, false) },
	{ id: 'alert.resolved', group: 'alerts', label: 'Alert resolved', description: 'A firing alert recovered.', defaults: channels(true, false, false) },
	{ id: 'update.available', group: 'platform', label: 'Update available', description: 'A newer Yoal release is available on this host’s channel.', defaults: channels(true, false, false) },
	{ id: 'update.finished', group: 'platform', label: 'Update finished', description: 'The control plane or a node finished updating, or rolled back.', defaults: channels(true, true, false) },
	{ id: 'ai.budget', group: 'alerts', label: 'AI key budget', description: 'An AI key used 80% of a daily or monthly budget, or ran out (its calls get 429 until the period resets).', defaults: channels(true, false, true) },
	{ id: 'node.status', group: 'platform', label: 'Node health', description: 'A node went offline, came back, or finished draining.', defaults: channels(true, false, false) },
	{ id: 'access.request', group: 'access', label: 'Access requests and decisions', description: 'Someone asked for access you can approve, or your request was decided.', defaults: channels(true, true, true), required: true },
	{ id: 'org.status', group: 'access', label: 'Organisation status', description: 'Your organisation was suspended, scheduled for deletion or restored.', defaults: channels(true, false, true), required: true },
	{ id: 'system', group: 'platform', label: 'Other platform messages', description: 'Anything else the platform needs to tell you.', defaults: channels(true, false, false) },
] as const satisfies readonly NotificationTopicInfo[];

export type NotificationTopic = (typeof notificationTopics)[number]['id'];

export function notificationTopicInfo(id: string): NotificationTopicInfo {
	return (notificationTopics as readonly NotificationTopicInfo[]).find((topic) => topic.id === id) ??
		(notificationTopics as readonly NotificationTopicInfo[]).find((topic) => topic.id === 'system')!;
}

export interface NotificationInput {
	topic: NotificationTopic;
	severity?: NotificationSeverity;
	title: string;
	body?: string | null;
	audience: NotificationAudience;
	/** Shown beside the title; null for platform-wide messages. */
	orgId?: string | null;
	href?: string | null;
	actions?: NotificationAction[];
	subject?: ActivitySubject | null;
	activityId?: string | null;
	/** Same key + audience inside the group window → one notification with a count. */
	groupKey?: string | null;
	/** Person who caused it; never notified about their own action unless `notifyActor`. */
	actorUserId?: string | null;
	notifyActor?: boolean;
}

export interface NotificationView {
	id: string;
	topic: string;
	severity: NotificationSeverity;
	title: string;
	body: string | null;
	orgId: string | null;
	orgName: string | null;
	href: string | null;
	actions: NotificationAction[];
	subject: ActivitySubject | null;
	activityId: string | null;
	/** How many repeats folded into this one. */
	count: number;
	createdAt: string;
	/** Latest repeat. */
	updatedAt: string;
	readAt: string | null;
	archivedAt: string | null;
	snoozedUntil: string | null;
}

export const notificationFilters = ['inbox', 'unread', 'archived', 'all'] as const;
export type NotificationFilter = (typeof notificationFilters)[number];

export const notificationListQuerySchema = z.object({
	filter: z.enum(notificationFilters).default('inbox'),
	topic: z.string().max(80).optional(),
	severity: z.enum(notificationSeverities).optional(),
	before: z.string().max(40).optional(),
	limit: z.coerce.number().int().min(1).max(inboxLimits.pageSizeMax).default(inboxLimits.pageSize),
});

export const notificationMarkSchema = z.union([
	z.object({ ids: z.array(z.string().max(64)).min(1).max(500) }),
	z.object({ all: z.literal(true) }),
]);

export const notificationSnoozeSchema = z.object({
	ids: z.array(z.string().max(64)).min(1).max(100),
	/** ISO time, at most 30 days ahead. */
	until: z.string().datetime(),
});

// ── Notices ───────────────────────────────────────────────────────────────────────────────────

export const noticeIds = [
	'org-status',
	'shared-domain',
	'storage-onboarding',
	'whats-new',
	'update-available',
	'update-approval',
	'update-running',
	// Recommended alerts after a project's first deploy (docs/ALERTS.md §8, D421).
	'alerts-recommended',
	'usage-reporting-failing',
] as const;
export type NoticeId = (typeof noticeIds)[number];

export interface NoticeView {
	id: NoticeId;
	severity: NotificationSeverity;
	title: string;
	body: string;
	href: string | null;
	actionLabel: string | null;
	/**
	 * `banner`: the condition changes how the whole dashboard behaves (an org suspended), so the
	 * shell shows it above every page as well as in the bell. `inbox`: the bell only.
	 */
	presentation: 'banner' | 'inbox';
	/** Paths where the notice is not repeated as a banner (the page that resolves it). */
	hideOn: string[];
	/** A person can hide it until its `version` changes. */
	dismissible: boolean;
	/** Changes when the condition changes meaningfully (a newer release), un-hiding a dismissed notice. */
	version: string;
	/** How many things the notice stands for (changes to review), for menu badges. */
	count?: number;
}

// ── Preferences ───────────────────────────────────────────────────────────────────────────────

export const notificationPreferencesSchema = z.object({
	topics: z.record(
		z.string().max(80),
		z.object({ inApp: z.boolean(), push: z.boolean(), email: z.boolean() }).partial(),
	),
	/** Local quiet hours: push and email wait until they end (critical severity still goes). */
	quietHours: z
		.object({
			enabled: z.boolean(),
			start: z.string().regex(/^\d{2}:\d{2}$/),
			end: z.string().regex(/^\d{2}:\d{2}$/),
			timezone: z.string().max(64),
		})
		.nullable()
		.default(null),
	/**
	 * A daily email, at `hour` local time, of what reached you only in the bell: topics with both push
	 * and email off, and still unread (D437). Off when null or missing.
	 */
	digest: z
		.object({
			enabled: z.boolean(),
			hour: z.number().int().min(0).max(23),
			timezone: z.string().max(64),
		})
		.nullable()
		.optional(),
	/** Show a desktop notification from an open dashboard tab when it is in the background. */
	desktop: z.boolean().default(true),
	/** Follow every activity you start (default) so you hear when it ends. */
	followOwn: z.boolean().default(true),
	/**
	 * Dashboard cards this person dismissed, such as the Overview's "Get started" checklist (D370).
	 * Kept here because this is the one per-person document the dashboard already stores. Saving
	 * preferences without the key keeps the stored list (`setPreferences`).
	 */
	dismissedCards: z.array(z.string().min(1).max(80)).max(50).default([]),
});
export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>;

export const defaultNotificationPreferences: NotificationPreferences = {
	topics: {},
	quietHours: null,
	desktop: true,
	followOwn: true,
	dismissedCards: [],
};

/** Does this topic go into a person's daily digest? Only when it reaches them nowhere live (D437). */
export function topicInDigest(preferences: NotificationPreferences, topic: string): boolean {
	if (!preferences.digest?.enabled) return false;
	return (
		topicChannelEnabled(preferences, topic, 'inApp') &&
		!topicChannelEnabled(preferences, topic, 'push') &&
		!topicChannelEnabled(preferences, topic, 'email')
	);
}

/** Resolve whether one topic reaches one channel for a person. */
export function topicChannelEnabled(
	preferences: NotificationPreferences,
	topic: string,
	channel: NotificationChannel,
): boolean {
	const info = notificationTopicInfo(topic);
	if (channel === 'inApp' && info.required) return true;
	return preferences.topics[topic]?.[channel] ?? info.defaults[channel];
}

// ── The inbox snapshot and stream ─────────────────────────────────────────────────────────────

export interface InboxSnapshot {
	unread: number;
	notifications: NotificationView[];
	notices: NoticeView[];
	activities: { active: ActivityView[]; recent: ActivityView[] };
	/** Monotonic cursor; the stream resumes from it. */
	cursor: number;
	serverTime: string;
}

/** Server-sent events on `GET /api/v1/inbox/stream`. */
export type InboxEvent =
	| { type: 'activity'; activity: ActivityView }
	| { type: 'notification'; notification: NotificationView; unread: number }
	| { type: 'receipts'; ids: string[] | 'all'; state: 'read' | 'unread' | 'archived' | 'unarchived' | 'snoozed'; unread: number }
	| { type: 'notices'; notices: NoticeView[] };

/** The topic an activity's finish publishes to its followers. */
export function activityFinishTopic(status: ActivityStatus): NotificationTopic | null {
	if (status === 'succeeded') return 'activity.succeeded';
	if (status === 'failed' || status === 'partial' || status === 'cancelled') return 'activity.failed';
	return null;
}

export function activitySeverity(status: ActivityStatus): NotificationSeverity {
	if (status === 'succeeded') return 'success';
	if (status === 'failed') return 'critical';
	if (status === 'partial' || status === 'cancelled') return 'warning';
	return 'info';
}
