import * as z from 'zod';
import { cronScheduleExpressionSchema, cronTimeZoneSchema } from './cron-schedule.ts';
import { nextScheduleTime } from './cron.ts';

/**
 * Outside-in monitoring and alert routing (docs/ALERTS.md §8–§12, D420–D426):
 *
 * - recurring maintenance windows on the alert silences model (D420);
 * - recommended alerts offered after a project's first successful deploy (D421);
 * - per-org notification channels (D422);
 * - uptime checks, an alert rule kind with probe locations and compact results (D423, D424);
 * - public status pages rendered as static releases (D425, D426).
 *
 * Shared by the REST API, the dashboard, the agent's uptime probe loop and the core services.
 */

// --- recurring silences (D420) ------------------------------------------------------------------

/** A silence that repeats: an occurrence starts at each schedule fire time and lasts `durationMinutes`. */
export const alertSilenceRecurrenceSchema = z.object({
	/** Five cron fields or a nickname (`@daily`, `@weekly`), as cron schedules take (D283). */
	schedule: cronScheduleExpressionSchema,
	/** How long each occurrence lasts, minutes (up to a week). */
	durationMinutes: z.number().int().min(1).max(7 * 24 * 60),
	/** IANA zone the schedule is read in. */
	timeZone: cronTimeZoneSchema.default('UTC'),
});
export type AlertSilenceRecurrence = z.infer<typeof alertSilenceRecurrenceSchema>;

/**
 * The occurrence of a recurring window that covers `now`, or null. An occurrence starting at `t`
 * covers `[t, t + duration)`, so one covers `now` exactly when the first fire time strictly after
 * `now − duration` is at or before `now`.
 */
export function recurringSilenceActive(recurrence: AlertSilenceRecurrence, now: number): { startsAt: number; endsAt: number } | null {
	const duration = recurrence.durationMinutes * 60_000;
	let start: number | null;
	try {
		start = nextScheduleTime(recurrence.schedule, now - duration, { timeZone: recurrence.timeZone });
	} catch {
		return null;
	}
	if (start === null || start > now) return null;
	return { startsAt: start, endsAt: start + duration };
}

/** The occurrence in force now, else the next one to start (null when the schedule never fires again). */
export function recurringSilenceNext(recurrence: AlertSilenceRecurrence, now: number): { startsAt: number; endsAt: number } | null {
	const active = recurringSilenceActive(recurrence, now);
	if (active) return active;
	try {
		const start = nextScheduleTime(recurrence.schedule, now, { timeZone: recurrence.timeZone });
		return start === null ? null : { startsAt: start, endsAt: start + recurrence.durationMinutes * 60_000 };
	} catch {
		return null;
	}
}

// --- per-org notification channels (D422) ---------------------------------------------------------

/** Channel kinds an org can add; each uses the same notifier class as the platform's channel. */
export const orgChannelKinds = ['slack', 'discord', 'webhook', 'email', 'ntfy'] as const;
export type OrgChannelKind = (typeof orgChannelKinds)[number];

function isUrl(value: string): boolean {
	try {
		new URL(value);
		return true;
	} catch {
		return false;
	}
}

const httpsUrl = z
	.string()
	.trim()
	.max(2_048)
	.refine(isUrl, 'Must be a URL.')
	.refine((value) => /^https:\/\//i.test(value), 'Use an https:// URL.');

const EMAIL = /^[^\s@<>"]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}$/i;

/** What each kind needs. Every field is sealed with the org's data key at rest (D18). */
export const orgChannelConfigSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('slack'), url: httpsUrl }),
	z.object({ kind: z.literal('discord'), url: httpsUrl }),
	z.object({
		kind: z.literal('webhook'),
		url: httpsUrl,
		/** Signs each request with `X-Yoal-Signature`, like the platform webhook. */
		secret: z.string().max(256).optional(),
	}),
	z.object({
		kind: z.literal('email'),
		to: z.array(z.string().trim().regex(EMAIL, 'Must be an email address')).min(1).max(10),
	}),
	z.object({
		kind: z.literal('ntfy'),
		url: httpsUrl,
		token: z.string().max(256).optional(),
	}),
]);
export type OrgChannelConfig = z.infer<typeof orgChannelConfigSchema>;

export const orgChannelCreateSchema = z.object({
	name: z.string().trim().min(1).max(60),
	enabled: z.boolean().default(true),
	config: orgChannelConfigSchema,
});
export type OrgChannelCreateInput = z.input<typeof orgChannelCreateSchema>;

/** A partial update; a config without secret fields keeps the stored ones (`url`, `secret`, `token`). */
export const orgChannelUpdateSchema = z.object({
	name: z.string().trim().min(1).max(60).optional(),
	enabled: z.boolean().optional(),
	config: orgChannelConfigSchema.optional(),
});
export type OrgChannelUpdateInput = z.input<typeof orgChannelUpdateSchema>;

/** The prefix org channel names carry in a rule's `channels`, beside platform notifier names. */
export const ORG_CHANNEL_PREFIX = 'org:';

export interface OrgChannelView {
	id: string;
	/** What a rule's `channels` lists to pick it: `org:<id>`. */
	ref: string;
	name: string;
	kind: OrgChannelKind;
	enabled: boolean;
	/** Masked destination (`hooks.slack.com/…/abcd`, `a…@example.com`); secrets never leave the server. */
	target: string;
	createdAt: string;
	updatedAt: string;
	lastUsedAt: string | null;
	lastResult: string | null;
}

export interface OrgChannelsView {
	channels: OrgChannelView[];
	/** Platform notifier names (`email`, `slack`, …) used when the org has no enabled channel. */
	platformChannels: string[];
	canEdit: boolean;
}

// --- uptime checks (D423, D424) -----------------------------------------------------------------

export const uptimeMethods = ['GET', 'HEAD', 'POST'] as const;
export type UptimeMethod = (typeof uptimeMethods)[number];

/** `control` probes from the control plane; `node:<id>` from that node's agent. */
export const UPTIME_CONTROL_LOCATION = 'control';
export const uptimeLocationSchema = z
	.string()
	.regex(/^(control|node:[A-Za-z0-9_-]{1,80})$/, 'A location is "control" or "node:<node id>".');

export const uptimeLimits = {
	/** Raw results are kept this long; daily rollups (for 90-day bars) much longer. */
	rawRetentionDays: 14,
	dailyRetentionDays: 400,
	/** Body bytes read when looking for `bodyContains`. */
	bodyBytes: 256 * 1024,
	maxLocations: 10,
} as const;

/** The check an uptime rule runs (rule `kind: 'uptime'`). The rule's interval is the check interval. */
export const uptimeCheckSchema = z.object({
	url: z
		.string()
		.trim()
		.max(2_048)
		.refine(isUrl, 'Must be a URL.')
		.refine((value) => /^https?:\/\//i.test(value), 'Use an http:// or https:// URL.'),
	method: z.enum(uptimeMethods).default('GET'),
	/** Accepted status codes; empty accepts any 2xx or 3xx (redirects are not followed). */
	expectedStatus: z.array(z.number().int().min(100).max(599)).max(20).default([]),
	/** The body must contain this text (ignored for HEAD). */
	bodyContains: z.string().max(200).default(''),
	timeoutSeconds: z.number().int().min(1).max(60).default(10),
	locations: z.array(uptimeLocationSchema).min(1).max(uptimeLimits.maxLocations).default([UPTIME_CONTROL_LOCATION]),
});
export type UptimeCheck = z.infer<typeof uptimeCheckSchema>;
export type UptimeCheckInput = z.input<typeof uptimeCheckSchema>;

/** One probe's outcome, judged against the check. */
export interface UptimeProbeOutcome {
	ok: boolean;
	status: number | null;
	latencyMs: number | null;
	error: string | null;
}

/** Whether a response meets the check (status, then body). Pure, shared by the control plane and agents. */
export function judgeUptimeResponse(check: Pick<UptimeCheck, 'expectedStatus' | 'bodyContains' | 'method'>, status: number, body: string | null): string | null {
	const accepted = check.expectedStatus.length ? check.expectedStatus.includes(status) : status >= 200 && status < 400;
	if (!accepted) return check.expectedStatus.length ? `HTTP ${status}, expected ${check.expectedStatus.join(' or ')}` : `HTTP ${status}`;
	if (check.bodyContains && check.method !== 'HEAD' && !(body ?? '').includes(check.bodyContains)) return `The body does not contain "${check.bodyContains}"`;
	return null;
}

/** What an agent receives for each check placed on its node (`GET /api/agent/uptime`). */
export interface AgentUptimeCheck {
	ruleId: string;
	url: string;
	method: UptimeMethod;
	expectedStatus: number[];
	bodyContains: string;
	timeoutSeconds: number;
	intervalSeconds: number;
}

export const agentUptimeResultsSchema = z.object({
	results: z
		.array(
			z.object({
				ruleId: z.string().min(1).max(64),
				at: z.number().int().min(0),
				ok: z.boolean(),
				status: z.number().int().min(0).max(999).nullable(),
				latencyMs: z.number().int().min(0).max(600_000).nullable(),
				error: z.string().max(500).nullable(),
			}),
		)
		.max(500),
});
export type AgentUptimeResults = z.infer<typeof agentUptimeResultsSchema>;

/** Agents that run uptime probes for the control plane (D424). */
export const UPTIME_PROBE_CAPABILITY = 'uptime-probe';

export interface UptimeLocationSummary {
	location: string;
	label: string;
	lastAt: string | null;
	lastOk: boolean | null;
	lastStatus: number | null;
	lastError: string | null;
	lastLatencyMs: number | null;
}

export interface UptimePoint {
	at: string;
	location: string;
	ok: boolean;
	latencyMs: number | null;
	status: number | null;
	error: string | null;
}

export interface UptimeDay {
	/** `YYYY-MM-DD` (UTC). */
	day: string;
	total: number;
	up: number;
	/** Null on a day with no checks. */
	uptime: number | null;
	avgLatencyMs: number | null;
}

/** The uptime page of a rule: per-location state, recent results, daily bars and percentages. */
export interface UptimeReport {
	ruleId: string;
	locations: UptimeLocationSummary[];
	/** Raw results over the requested range, oldest first. */
	points: UptimePoint[];
	days: UptimeDay[];
	uptime: { day: number | null; week: number | null; month: number | null; quarter: number | null };
}

export interface UptimeLocationOption {
	location: string;
	label: string;
	/** Nodes whose agent does not advertise `uptime-probe` cannot be picked. */
	available: boolean;
	reason?: string;
}

// --- recommended alerts (D421) --------------------------------------------------------------------

export interface AlertRecommendation {
	projectId: string;
	projectSlug: string;
	projectName: string;
	/** The three rule names it would create. */
	rules: Array<{ template: string; name: string; description: string }>;
}

// --- status pages (D425, D426) ------------------------------------------------------------------

export const statusPageVisibilities = ['public', 'private'] as const;
export type StatusPageVisibility = (typeof statusPageVisibilities)[number];

export const statusComponentSchema = z.object({
	name: z.string().trim().min(1).max(80),
	description: z.string().max(300).default(''),
	/** An uptime rule (`alr_…`) or a project (`prj_…`/slug) whose alert rules decide its state. */
	source: z.discriminatedUnion('kind', [
		z.object({ kind: z.literal('uptime'), ruleId: z.string().min(1).max(64) }),
		z.object({ kind: z.literal('project'), projectId: z.string().min(1).max(64) }),
	]),
});
export type StatusComponent = z.infer<typeof statusComponentSchema>;

export const statusPageSlugSchema = z
	.string()
	.trim()
	.min(2)
	.max(40)
	.regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'Use lowercase letters, digits and hyphens.');

export const statusPageCreateSchema = z.object({
	slug: statusPageSlugSchema,
	title: z.string().trim().min(1).max(100),
	description: z.string().max(500).default(''),
	visibility: z.enum(statusPageVisibilities).default('public'),
	components: z.array(statusComponentSchema).max(50).default([]),
});
export type StatusPageCreateInput = z.input<typeof statusPageCreateSchema>;

export const statusPageUpdateSchema = statusPageCreateSchema.omit({ slug: true }).partial();
export type StatusPageUpdateInput = z.input<typeof statusPageUpdateSchema>;

export const statusComponentStates = ['operational', 'degraded', 'outage', 'unknown'] as const;
export type StatusComponentState = (typeof statusComponentStates)[number];

export interface StatusComponentView extends StatusComponent {
	state: StatusComponentState;
	/** 90 days, oldest first; uptime null where nothing was measured. */
	days: Array<{ day: string; uptime: number | null }>;
	uptime90: number | null;
}

export interface StatusIncident {
	component: string;
	title: string;
	severity: 'info' | 'warning' | 'critical';
	since: string;
}

export interface StatusPageView {
	id: string;
	slug: string;
	title: string;
	description: string;
	visibility: StatusPageVisibility;
	components: StatusComponentView[];
	overall: StatusComponentState;
	incidents: StatusIncident[];
	/** The static project that serves it, and its address. */
	projectSlug: string | null;
	url: string | null;
	publishedAt: string | null;
	publishError: string | null;
	createdAt: string;
	updatedAt: string;
	canEdit: boolean;
}
