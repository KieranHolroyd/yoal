import * as z from 'zod';
import { isValidTimeZone, parseSchedule } from './cron.ts';

/**
 * The cron service (docs/CRON.md, D282–D289): org-owned schedules that call a typed target, with a
 * run history.
 *
 * A schedule is a name, an expression (five fields in an IANA zone, a nickname, `@every` or `@at`;
 * D283), a target and a retry policy. Each call is a run. Targets that only a node can reach
 * (databases, apps, functions, queues) run as node tasks (D124, D288); `http` runs from the control
 * plane with a pinned, public-only egress check (D284). A schedule runs as a stored principal that
 * is re-checked on every run (D285).
 *
 * Secrets never sit in a target: header values and the signing secret are sealed with the org key
 * and are write-only. Views carry header *names* only.
 */

/** Agents that run `database.call` (D286). */
export const CRON_DB_CAPABILITY = 'cron-db';
/** Agents that run `workload.invoke` (D287). */
export const WORKLOAD_INVOKE_CAPABILITY = 'workload-invoke';

export const cronLimits = {
	/** Schedules per org, whatever the quota says. */
	perOrg: 200,
	/** Finished runs kept per schedule. */
	runsKept: 100,
	minTimeoutSeconds: 1,
	/** The ceiling for database calls. */
	maxTimeoutSeconds: 900,
	/** The ceiling for every other target. */
	maxRequestTimeoutSeconds: 300,
	maxRetries: 10,
	/** HTTP runs in flight at once, per org and per control plane. */
	inFlightHttpPerOrg: 10,
	inFlightHttpTotal: 100,
	/** Open node tasks cron may hold per org (a budget separate from the dashboard tools'). */
	openNodeTasksPerOrg: 50,
	requestBodyBytes: 64 * 1024,
	headers: 30,
	headerValueBytes: 8 * 1024,
	/** Response bytes kept on a run (body or first row). */
	responseBytes: 16 * 1024,
	databaseArgs: 20,
	databaseArgBytes: 16 * 1024,
	redirects: 3,
	/** A run's lease is its timeout plus this, so a crashed control plane's runs come back. */
	leaseGraceMs: 2 * 60_000,
	/** A queued run nobody started within this long fails. */
	pickupMs: 10 * 60_000,
	/** Default consecutive failed occurrences before the `cron_failing` system alert fires. */
	failingAlertRuns: 3,
	maxPauseAfterFailures: 100,
} as const;

export const cronTargetTypes = ['http', 'database', 'queue', 'function', 'app', 'job'] as const;
export type CronTargetType = (typeof cronTargetTypes)[number];

export const cronConcurrencyPolicies = ['forbid', 'allow', 'replace'] as const;
export type CronConcurrency = (typeof cronConcurrencyPolicies)[number];

/** `none`: a missed occurrence runs once when the dispatcher catches up. `skip`: it is recorded skipped. */
export const cronCatchUpPolicies = ['none', 'skip'] as const;
export type CronCatchUp = (typeof cronCatchUpPolicies)[number];

/** `transient`: network errors, timeouts, 408, 425, 429 and 5xx. `any`: every failure. */
export const cronRetryOn = ['transient', 'any'] as const;
export type CronRetryOn = (typeof cronRetryOn)[number];

export const cronRunTriggers = ['schedule', 'manual', 'retry', 'test'] as const;
export type CronRunTrigger = (typeof cronRunTriggers)[number];

export const cronRunStatuses = ['queued', 'running', 'succeeded', 'failed', 'timeout', 'cancelled', 'skipped'] as const;
export type CronRunStatus = (typeof cronRunStatuses)[number];

export function cronRunDone(status: CronRunStatus): boolean {
	return status !== 'queued' && status !== 'running';
}

export const cronHttpMethods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type CronHttpMethod = (typeof cronHttpMethods)[number];

// -------------------------------------------------------------------- fields

export const cronNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(63)
	.regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'Use lowercase letters, digits and single hyphens; start and end with a letter or digit.')
	.refine((name) => !name.includes('--'), 'Double hyphens are not allowed.')
	.refine((name) => !['runs', 'all', 'preview', 'new'].includes(name), 'That name is reserved (it is a path in the API or dashboard); pick another.');

export const cronTimeZoneSchema = z
	.string()
	.trim()
	.min(1)
	.max(64)
	.refine(isValidTimeZone, 'Use an IANA time zone such as UTC, Europe/London or America/New_York.');

/** Any schedule expression the shared parser accepts (D283). */
export const cronScheduleExpressionSchema = z
	.string()
	.trim()
	.min(1)
	.max(120)
	.superRefine((value, ctx) => {
		try {
			parseSchedule(value);
		} catch (error) {
			ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error) });
		}
	});

const headerNameSchema = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/, 'Header names are letters, digits and -_.');

/** Headers Yoal sets itself, or that would break the request. */
const RESERVED_HEADERS = new Set([
	'host',
	'content-length',
	'transfer-encoding',
	'connection',
	'upgrade',
	'te',
	'trailer',
	'keep-alive',
	'proxy-authorization',
	'x-yoal-internal',
	'x-yoal-signature',
]);

export const cronHeadersSchema = z
	.record(headerNameSchema, z.string().max(cronLimits.headerValueBytes))
	.superRefine((headers, ctx) => {
		const entries = Object.entries(headers);
		if (entries.length > cronLimits.headers) ctx.addIssue({ code: 'custom', message: `At most ${cronLimits.headers} headers.` });
		const seen = new Set<string>();
		for (const [name, value] of entries) {
			const lower = name.toLowerCase();
			if (RESERVED_HEADERS.has(lower) || lower.startsWith('yoal-cron-'))
				ctx.addIssue({ code: 'custom', path: [name], message: `${name} is set by Yoal; leave it out.` });
			if (/[\r\n\u0000]/.test(value)) ctx.addIssue({ code: 'custom', path: [name], message: 'Header values cannot contain newlines.' });
			if (seen.has(lower)) ctx.addIssue({ code: 'custom', path: [name], message: `${name} is listed twice.` });
			seen.add(lower);
		}
	});

const bodySchema = z
	.string()
	.max(cronLimits.requestBodyBytes)
	.refine((value) => new TextEncoder().encode(value).byteLength <= cronLimits.requestBodyBytes, `Bodies are at most ${cronLimits.requestBodyBytes / 1024} KiB.`);

const pathSchema = z
	.string()
	.max(2048)
	.default('/')
	.refine((value) => value.startsWith('/'), 'The path starts with /.')
	.refine((value) => !/^\/__yoal(\/|$)/i.test(value.split('?')[0] ?? ''), 'Paths under /__yoal/ are internal to Yoal.');

const resourceName = z.string().trim().min(1).max(64);

/** `2xx`, `2xx-3xx`, or the exact codes that count as success. */
export const cronSuccessStatusesSchema = z.union([
	z.enum(['2xx', '2xx-3xx']),
	z.array(z.number().int().min(100).max(599)).min(1).max(20),
]);
export type CronSuccessStatuses = z.infer<typeof cronSuccessStatusesSchema>;

export function cronStatusOk(status: number, accepted: CronSuccessStatuses): boolean {
	if (accepted === '2xx') return status >= 200 && status < 300;
	if (accepted === '2xx-3xx') return status >= 200 && status < 400;
	return accepted.includes(status);
}

/** One or two identifiers: `fn` or `schema.fn`. Quoted per engine by the node (D286). */
export const sqlIdentifierPattern = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
export const databaseFunctionNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(127)
	.refine((value) => {
		const parts = value.split('.');
		return parts.length <= 2 && parts.every((part) => sqlIdentifierPattern.test(part));
	}, 'Name a function as name or schema.name (letters, digits, _ and $; no quotes).');

export const databaseCallArgSchema = z.union([
	z.string().max(cronLimits.databaseArgBytes),
	z.number().finite(),
	z.boolean(),
	z.null(),
]);
export type DatabaseCallArg = z.infer<typeof databaseCallArgSchema>;

export const databaseCallModes = ['select', 'call'] as const;
export type DatabaseCallMode = (typeof databaseCallModes)[number];

// -------------------------------------------------------------------- targets

const httpMethodBody = <T extends z.ZodRawShape>(shape: T) =>
	z.strictObject(shape).superRefine((value, ctx) => {
		const record = value as { method?: string; body?: string };
		if (record.body !== undefined && (record.method === 'GET' || record.method === 'HEAD'))
			ctx.addIssue({ code: 'custom', path: ['body'], message: 'GET and HEAD requests have no body.' });
	});

export const cronHttpTargetSchema = httpMethodBody({
	type: z.literal('http'),
	url: z.string().trim().min(1).max(2048),
	method: z.enum(cronHttpMethods).default('POST'),
	/** Write-only. On update, leaving it out keeps the stored headers; `{}` removes them. */
	headers: cronHeadersSchema.optional(),
	body: bodySchema.optional(),
	successStatuses: cronSuccessStatusesSchema.default('2xx'),
	/** Add `X-Yoal-Signature` with a per-schedule secret, returned once. */
	sign: z.boolean().default(false),
});

export const cronDatabaseTargetSchema = z.strictObject({
	type: z.literal('database'),
	database: resourceName,
	function: databaseFunctionNameSchema,
	args: z.array(databaseCallArgSchema).max(cronLimits.databaseArgs).default([]),
	/** `select`: `SELECT fn(…)`. `call`: `CALL proc(…)`. */
	mode: z.enum(databaseCallModes).default('select'),
	/** PostgreSQL only: `SET LOCAL ROLE` to this role (one the owner is a member of). */
	role: z
		.string()
		.trim()
		.regex(sqlIdentifierPattern, 'A role is a plain identifier (letters, digits, _ and $).')
		.optional(),
});

export const cronQueueTargetSchema = z
	.strictObject({
		type: z.literal('queue'),
		broker: resourceName,
		queue: z
			.string()
			.min(1)
			.max(63)
			.regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'Queue names are lowercase letters, digits and hyphens (at most 63).'),
		body: bodySchema.default('{}'),
		contentType: z.enum(['json', 'text']).default('json'),
		delaySeconds: z.number().int().min(0).max(43_200).optional(),
	})
	.superRefine((value, ctx) => {
		if (value.contentType !== 'json') return;
		try {
			JSON.parse(value.body.replaceAll(/\{\{\s*\w+\s*\}\}/g, '0'));
		} catch {
			ctx.addIssue({ code: 'custom', path: ['body'], message: 'The body is not valid JSON. Send it as text, or fix the JSON.' });
		}
	});

export const cronFunctionTargetSchema = z
	.strictObject({
		type: z.literal('function'),
		project: resourceName,
		/** Run one of the function's declared crons (`controller.cron`) instead of a request. */
		cron: z.string().trim().min(1).max(120).optional(),
		method: z.enum(cronHttpMethods).default('POST'),
		path: pathSchema,
		headers: cronHeadersSchema.optional(),
		body: bodySchema.optional(),
		successStatuses: cronSuccessStatusesSchema.default('2xx'),
	})
	.superRefine((value, ctx) => {
		if (value.body !== undefined && (value.method === 'GET' || value.method === 'HEAD'))
			ctx.addIssue({ code: 'custom', path: ['body'], message: 'GET and HEAD requests have no body.' });
		if (value.cron && (value.body !== undefined || (value.headers && Object.keys(value.headers).length > 0)))
			ctx.addIssue({ code: 'custom', path: ['cron'], message: 'A cron run takes no body or headers; leave them out or drop `cron`.' });
	});

export const cronAppTargetSchema = httpMethodBody({
	type: z.literal('app'),
	project: resourceName,
	method: z.enum(cronHttpMethods).default('POST'),
	path: pathSchema,
	headers: cronHeadersSchema.optional(),
	body: bodySchema.optional(),
	successStatuses: cronSuccessStatusesSchema.default('2xx'),
});

export const cronJobTargetSchema = z.strictObject({
	type: z.literal('job'),
	project: resourceName,
	job: z.string().trim().min(1).max(40),
});

export const cronTargetSchema = z.discriminatedUnion('type', [
	cronHttpTargetSchema,
	cronDatabaseTargetSchema,
	cronQueueTargetSchema,
	cronFunctionTargetSchema,
	cronAppTargetSchema,
	cronJobTargetSchema,
]);
export type CronTargetInput = z.input<typeof cronTargetSchema>;
export type CronTarget = z.infer<typeof cronTargetSchema>;

/** A stored target: headers are replaced by their names (the values are sealed). */
export type CronStoredTarget =
	| (Omit<Extract<CronTarget, { type: 'http' }>, 'headers'> & { headerNames: string[] })
	| Extract<CronTarget, { type: 'database' }>
	| Extract<CronTarget, { type: 'queue' }>
	| (Omit<Extract<CronTarget, { type: 'function' }>, 'headers'> & { headerNames: string[] })
	| (Omit<Extract<CronTarget, { type: 'app' }>, 'headers'> & { headerNames: string[] })
	| Extract<CronTarget, { type: 'job' }>;

// -------------------------------------------------------------------- create / update

/** Who a schedule runs as: its creator (default) or one of the org's service accounts (D285). */
export const cronRunAsSchema = z.union([
	z.literal('creator'),
	z.strictObject({ serviceAccount: z.string().trim().min(1).max(64) }),
]);
export type CronRunAsInput = z.infer<typeof cronRunAsSchema>;

const timeoutSchema = z.number().int().min(cronLimits.minTimeoutSeconds).max(cronLimits.maxTimeoutSeconds);

export const cronScheduleCreateSchema = z
	.strictObject({
		name: cronNameSchema,
		description: z.string().trim().max(500).optional(),
		schedule: cronScheduleExpressionSchema,
		timezone: cronTimeZoneSchema.default('UTC'),
		target: cronTargetSchema,
		/** Seconds one call may take; database calls up to 15 min, everything else up to 5 min. */
		timeoutSeconds: timeoutSchema.default(30),
		maxRetries: z.number().int().min(0).max(cronLimits.maxRetries).default(0),
		retryOn: z.enum(cronRetryOn).default('transient'),
		concurrency: z.enum(cronConcurrencyPolicies).default('forbid'),
		catchUp: z.enum(cronCatchUpPolicies).default('none'),
		/** Pause the schedule after this many consecutive failed occurrences; null never pauses. */
		pauseAfterFailures: z.number().int().min(1).max(cronLimits.maxPauseAfterFailures).nullable().default(null),
		/** Keep the response body (or first row) on each run, cut to 16 KiB. */
		storeResponse: z.boolean().default(true),
		runAs: cronRunAsSchema.default('creator'),
		/** `http` only: allow private, loopback and link-local addresses and plain http. Platform admins only. */
		allowPrivateNetwork: z.boolean().default(false),
		enabled: z.boolean().default(true),
	})
	.superRefine((input, ctx) => checkTimeout(input.target.type, input.timeoutSeconds, ctx))
	.describe('A cron schedule.');
export type CronScheduleCreate = z.input<typeof cronScheduleCreateSchema>;
export type CronScheduleCreateParsed = z.infer<typeof cronScheduleCreateSchema>;

export const cronScheduleUpdateSchema = z
	.strictObject({
		description: z.string().trim().max(500).nullable().optional(),
		schedule: cronScheduleExpressionSchema.optional(),
		timezone: cronTimeZoneSchema.optional(),
		/** Replaces the target. For http/function/app, leaving `headers` out keeps the stored values. */
		target: cronTargetSchema.optional(),
		timeoutSeconds: timeoutSchema.optional(),
		maxRetries: z.number().int().min(0).max(cronLimits.maxRetries).optional(),
		retryOn: z.enum(cronRetryOn).optional(),
		concurrency: z.enum(cronConcurrencyPolicies).optional(),
		catchUp: z.enum(cronCatchUpPolicies).optional(),
		pauseAfterFailures: z.number().int().min(1).max(cronLimits.maxPauseAfterFailures).nullable().optional(),
		storeResponse: z.boolean().optional(),
		runAs: cronRunAsSchema.optional(),
		allowPrivateNetwork: z.boolean().optional(),
		enabled: z.boolean().optional(),
	})
	.refine((input) => Object.keys(input).length > 0, 'Nothing to update.');
export type CronScheduleUpdate = z.input<typeof cronScheduleUpdateSchema>;

function checkTimeout(type: CronTargetType, timeoutSeconds: number, ctx: z.RefinementCtx): void {
	if (type !== 'database' && timeoutSeconds > cronLimits.maxRequestTimeoutSeconds)
		ctx.addIssue({
			code: 'custom',
			path: ['timeoutSeconds'],
			message: `Only database calls may take longer than ${cronLimits.maxRequestTimeoutSeconds / 60} minutes.`,
		});
}

/** The effective ceiling for a target type. */
export function cronMaxTimeoutSeconds(type: CronTargetType): number {
	return type === 'database' ? cronLimits.maxTimeoutSeconds : cronLimits.maxRequestTimeoutSeconds;
}

export const cronPreviewSchema = z.strictObject({
	schedule: cronScheduleExpressionSchema,
	timezone: cronTimeZoneSchema.default('UTC'),
	count: z.number().int().min(1).max(20).default(5),
});
export type CronPreviewInput = z.input<typeof cronPreviewSchema>;

export const cronPreviewViewSchema = z.object({
	schedule: z.string(),
	timezone: z.string(),
	kind: z.enum(['cron', 'every', 'at']),
	/** ISO times; empty when it never fires again. */
	times: z.array(z.string()),
	/** The same times as wall-clock strings in the zone, e.g. "Wed 2 Dec 09:00". */
	local: z.array(z.string()),
	/** Smallest gap between runs in the preview, in seconds; null for one run or none. */
	intervalSeconds: z.number().int().nullable(),
});
export type CronPreviewView = z.infer<typeof cronPreviewViewSchema>;

// -------------------------------------------------------------------- views

export const cronRunViewSchema = z.object({
	id: z.string(),
	scheduleId: z.string(),
	scheduleName: z.string(),
	trigger: z.enum(cronRunTriggers),
	attempt: z.number().int().positive(),
	status: z.enum(cronRunStatuses),
	/** The occurrence this run belongs to (manual and test runs: when they were asked for). */
	scheduledFor: z.string(),
	runAt: z.string(),
	startedAt: z.string().nullable(),
	finishedAt: z.string().nullable(),
	durationMs: z.number().int().nonnegative().nullable(),
	/** HTTP status for http/function/app; null otherwise. */
	statusCode: z.number().int().nullable(),
	/** What came back: response body (http/app/function), first row (database), task result (queue), job run (job). */
	result: z.unknown().nullable(),
	error: z.string().nullable(),
	/** The node task or job run that carried it, when the target runs on a node. */
	nodeTaskId: z.string().nullable(),
	jobRunId: z.string().nullable(),
	createdBy: z.string().nullable(),
	createdAt: z.string(),
});
export type CronRunView = z.infer<typeof cronRunViewSchema>;

export const cronScheduleStatuses = ['active', 'paused', 'failing', 'finished'] as const;
export type CronScheduleStatus = (typeof cronScheduleStatuses)[number];

export const cronScheduleViewSchema = z.object({
	id: z.string(),
	name: z.string(),
	description: z.string().nullable(),
	schedule: z.string(),
	timezone: z.string(),
	/** The target, with header names instead of values. */
	target: z.record(z.string(), z.unknown()),
	targetType: z.enum(cronTargetTypes),
	/** A one-line description of the target, e.g. "POST https://example.com/…" or "app-db: SELECT public.fn(2 args)". */
	targetLabel: z.string(),
	timeoutSeconds: z.number().int().positive(),
	maxRetries: z.number().int().nonnegative(),
	retryOn: z.enum(cronRetryOn),
	concurrency: z.enum(cronConcurrencyPolicies),
	catchUp: z.enum(cronCatchUpPolicies),
	pauseAfterFailures: z.number().int().nullable(),
	storeResponse: z.boolean(),
	allowPrivateNetwork: z.boolean(),
	/** `http` with `sign`: the secret exists (never returned here). */
	signed: z.boolean(),
	runAs: z.object({ kind: z.enum(['user', 'serviceAccount']), id: z.string(), name: z.string().nullable() }),
	enabled: z.boolean(),
	status: z.enum(cronScheduleStatuses),
	/** Why it is paused (by a person, auto-pause, one-shot done or lost access). */
	pausedReason: z.string().nullable(),
	consecutiveFailures: z.number().int().nonnegative(),
	nextRunAt: z.string().nullable(),
	lastRun: cronRunViewSchema.nullable(),
	createdBy: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
});
export type CronScheduleView = z.infer<typeof cronScheduleViewSchema>;

/** Create (and rotate) answers carry the signing secret once. */
export type CronScheduleCreated = CronScheduleView & { signingSecret?: string };

/** One row of **All schedules**: every timetable in the org, whatever owns it. */
export const scheduleOverviewKinds = ['cron', 'job', 'function-cron', 'pipeline', 'database-backup'] as const;
export type ScheduleOverviewKind = (typeof scheduleOverviewKinds)[number];

export const scheduleOverviewItemSchema = z.object({
	kind: z.enum(scheduleOverviewKinds),
	/** The schedule's own name (job, cron schedule, workflow) or the owner's for crons and backups. */
	name: z.string(),
	/** What it belongs to: a project slug, database name, repository, or null for cron schedules. */
	owner: z.string().nullable(),
	schedule: z.string(),
	timezone: z.string(),
	enabled: z.boolean(),
	nextRunAt: z.string().nullable(),
	/** A short description of what it does. */
	detail: z.string(),
	/** Dashboard path to manage it. */
	href: z.string().nullable(),
});
export type ScheduleOverviewItem = z.infer<typeof scheduleOverviewItemSchema>;

/** Body templating (§3.1): only these placeholders, nothing else is evaluated. */
export const cronTemplateVariables = ['scheduledTime', 'runId', 'attempt', 'scheduleName'] as const;

export function renderCronTemplate(text: string, values: Record<(typeof cronTemplateVariables)[number], string>): string {
	return text.replaceAll(/\{\{\s*(scheduledTime|runId|attempt|scheduleName)\s*\}\}/g, (_, key: keyof typeof values) => values[key]);
}
