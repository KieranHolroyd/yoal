import * as z from 'zod';

/**
 * App errors (docs/APP-ERRORS.md): the app-facing error tracker, Sentry-compatible at the ingest
 * edge and stored in Yoal's SQLite. Issues belong to a Yoal project; reads need `project:read`,
 * writes `project:update`.
 */

export const appErrorStatuses = ['unresolved', 'resolved', 'ignored'] as const;
export type AppErrorStatus = (typeof appErrorStatuses)[number];

/** A target is either a Yoal project (DSN injected automatically) or a standalone off-platform app. */
export const appErrorTargetKinds = ['project', 'standalone'] as const;
export type AppErrorTargetKind = (typeof appErrorTargetKinds)[number];

export const appErrorLevels = ['fatal', 'error', 'warning', 'info', 'debug'] as const;
export type AppErrorLevel = (typeof appErrorLevels)[number];

/** The issue-list time window. `all` keeps quiet issues visible until retention removes them. */
export const appErrorRanges = ['24h', '7d', '30d', 'all'] as const;
export type AppErrorRange = (typeof appErrorRanges)[number];

export interface AppErrorFrameView {
	fn: string;
	file: string;
	line: number | null;
	column: number | null;
	inApp: boolean;
}

export interface AppErrorExceptionView {
	type: string;
	value: string;
	frames: AppErrorFrameView[];
}

export interface AppErrorEventView {
	id: string;
	issueId: string;
	/** The Sentry event id, 32 hex characters. */
	eventId: string;
	at: number;
	level: AppErrorLevel;
	message: string;
	exceptions: AppErrorExceptionView[];
	method: string | null;
	/** Path only: query strings are never stored. */
	path: string | null;
	release: string | null;
	environment: string | null;
	tags: Record<string, string>;
	/** Browser, OS and runtime only. */
	contexts: Record<string, string>;
	extra: unknown;
	userId: string | null;
	platform: string | null;
	sdk: string | null;
}

export interface AppErrorIssueView {
	id: string;
	projectId: string;
	/** The target this issue belongs to (a Yoal project id or an `ext_…` standalone id). */
	targetId?: string;
	targetName?: string;
	targetKind?: AppErrorTargetKind;
	/** The project's slug for a linked target; null for standalone targets. */
	projectSlug?: string | null;
	platform: string;
	environment: string;
	/** The exception type, or `Message` for a message event. */
	name: string;
	message: string;
	/** Where it happened: the transaction, or the top in-app frame. */
	culprit: string | null;
	level: AppErrorLevel;
	status: AppErrorStatus;
	count: number;
	/** Events in the last 24 hours. */
	count24h: number;
	firstSeenAt: number;
	lastSeenAt: number;
	firstRelease: string | null;
	lastRelease: string | null;
	/** Set when a resolved issue happened again (it is unresolved now). */
	regressedAt: number | null;
	resolvedAt: number | null;
	resolvedBy: string | null;
	/** The person working on it (D434); null when nobody is. */
	assigneeId?: string | null;
	assigneeName?: string | null;
}

/** A release string matched to the deployment it names (D434). */
export interface AppErrorReleaseLink {
	release: string;
	deploymentId: string;
	shortId: string;
	projectSlug: string;
	/** `/projects/<slug>/deployments/<id>`. */
	href: string;
}

/** Someone an issue can be assigned to: a member of the org. */
export interface AppErrorAssignee {
	userId: string;
	name: string;
	email: string | null;
}

export interface AppErrorSummary {
	unresolved: number;
	resolved: number;
	ignored: number;
	/** Events across every issue in the last 24 hours. */
	events24h: number;
}

export interface AppErrorListView {
	issues: AppErrorIssueView[];
	summary: AppErrorSummary;
	/** One bucket per hour for the last 24 hours, oldest first. */
	hourly: number[];
	/** Pass back as `before` for the next page; null on the last page. */
	nextBefore: number | null;
	/** Pass back as `offset` for the next page; null on the last page. */
	nextOffset: number | null;
	/** Distinct environments seen in this project, most recent first. */
	environments: string[];
	/** Distinct releases seen in this project, most recent first. */
	releases: string[];
}

export interface AppErrorDetail {
	issue: AppErrorIssueView;
	events: AppErrorEventView[];
	/** Hourly counts for the last 24 hours, oldest first. */
	hourly: number[];
	/** Daily counts for the last 14 days, oldest first. */
	daily: number[];
	/** First and last release matched to deployments of the linked project, when they can be. */
	releaseLinks?: { first: AppErrorReleaseLink | null; last: AppErrorReleaseLink | null };
	/** Org members the caller can assign the issue to; empty when the caller cannot change it. */
	assignees?: AppErrorAssignee[];
}

export interface AppErrorUsageView {
	/** `YYYY-MM`. */
	month: string;
	accepted: number;
	dropped: number;
	ignored: number;
	/** Monthly accepted-event cap for the project. */
	limit: number;
}

export interface AppErrorSettingsView {
	enabled: boolean;
	/** `https://<public-key>@<origin>/ingest/<dsn-project-id>`, null until enabled. */
	dsn: string | null;
	publicKey: string | null;
	sampleRate: number;
	notify: boolean;
	usage: AppErrorUsageView;
}

/** One target in the top-level Errors service. */
export interface AppErrorTargetView {
	/** The internal target id: the Yoal project id for a linked target, or `ext_…` standalone. */
	id: string;
	kind: AppErrorTargetKind;
	name: string;
	/** The linked project id (null for standalone targets). */
	projectId: string | null;
	/** The linked project's slug (null for standalone targets). */
	projectSlug: string | null;
	dsnProjectId: number;
	dsn: string | null;
	publicKey: string | null;
	enabled: boolean;
	/** Created by the organisation's auto-link setting rather than by hand. */
	autoLinked: boolean;
	sampleRate: number;
	notify: boolean;
	usage: AppErrorUsageView;
	unresolved: number;
	events24h: number;
	lastSeenAt: number | null;
	firstSeenAt: number | null;
	/** Event counts for the last 7 days, oldest first. */
	daily: number[];
}

/** The top-level service page's configuration and target list. */
export interface AppErrorServiceView {
	/** When on, every current and future project gets a linked target and an injected DSN. */
	autoLink: boolean;
	targets: AppErrorTargetView[];
	summary: {
		unresolved: number;
		resolved: number;
		ignored: number;
		events24h: number;
		new24h: number;
		/** Targets with at least one event in the last 24 hours. */
		reporting24h: number;
		targets: number;
	};
	/** Event counts for the last 14 days, oldest first. */
	daily: number[];
	/** New-issue counts for the last 14 days, oldest first. */
	newDaily: number[];
	/** Event counts for the last 24 hours, oldest first. */
	hourly: number[];
}

export const appErrorTargetCreateSchema = z.object({
	name: z.string().trim().min(1).max(100),
});
export type AppErrorTargetCreate = z.infer<typeof appErrorTargetCreateSchema>;

export const appErrorTargetUpdateSchema = z.object({
	name: z.string().trim().min(1).max(100).optional(),
	enabled: z.boolean().optional(),
	sampleRate: z.number().min(0).max(1).optional(),
	notify: z.boolean().optional(),
});
export type AppErrorTargetUpdate = z.infer<typeof appErrorTargetUpdateSchema>;

export const appErrorSorts = ['last_seen', 'first_seen', 'events'] as const;
export type AppErrorSort = (typeof appErrorSorts)[number];

export const appErrorListQuerySchema = z.object({
	status: z.enum([...appErrorStatuses, 'all']).default('unresolved'),
	level: z.enum(appErrorLevels).optional(),
	environment: z.string().trim().max(40).optional(),
	release: z.string().trim().max(200).optional(),
	/** Standalone target or linked project id (top-level page only). */
	target: z.string().trim().max(100).optional(),
	q: z.string().trim().max(200).optional(),
	range: z.enum(appErrorRanges).default('all'),
	sort: z.enum(appErrorSorts).default('last_seen'),
	/** `me`: assigned to the caller; `unassigned`: nobody (D434). */
	assigned: z.enum(['me', 'unassigned']).optional(),
	before: z.coerce.number().int().positive().optional(),
	offset: z.coerce.number().int().min(0).optional(),
	limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type AppErrorListQuery = z.input<typeof appErrorListQuerySchema>;

export const appErrorStatusUpdateSchema = z.object({
	ids: z.array(z.string().trim().min(1).max(64)).min(1).max(500),
	status: z.enum(appErrorStatuses),
});
export type AppErrorStatusUpdate = z.infer<typeof appErrorStatusUpdateSchema>;

/** Assign an issue to an org member, or clear it with null (D434). */
export const appErrorAssignSchema = z.object({
	assigneeId: z.string().trim().min(1).max(64).nullable(),
});
export type AppErrorAssign = z.infer<typeof appErrorAssignSchema>;

export const appErrorSettingsUpdateSchema = z.object({
	enabled: z.boolean().optional(),
	sampleRate: z.number().min(0).max(1).optional(),
	notify: z.boolean().optional(),
});
export type AppErrorSettingsUpdate = z.infer<typeof appErrorSettingsUpdateSchema>;

/** The default monthly cap; a policy can lower it later without a migration. */
export const APP_ERROR_MONTHLY_LIMIT = 100_000;
