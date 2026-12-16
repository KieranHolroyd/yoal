import * as z from 'zod';
import { andLogQueries, logExplorerHref, type LogExplorerLink } from './log-links.ts';
import type { LogScopeKind, LogScopeRef } from './log-record.ts';
import { parseLogQuery } from './log-query.ts';
import { builderLogsOf, LOGS_DATASET, logsBuilderOf } from './observability-logs.ts';
import { panelQuerySchema, queryVariablesSchema, type BuilderSpec, type PanelQuery } from './observability.ts';
import { alertSilenceRecurrenceSchema, uptimeCheckSchema, type AlertSilenceRecurrence } from './uptime.ts';

/**
 * Metric alert rules (docs/ALERTS.md, D109): outage and threshold alerts evaluated against the
 * ClickHouse telemetry store, delivered through the platform's notifiers (email, webhook, SMS,
 * chat) and recorded as a per-series state machine with history, silences and acknowledgements.
 *
 * A rule runs one query over a trailing window and compares one number per series with a
 * threshold. Builder queries give one series per `groupBy` combination (one series without
 * group-by). SQL queries (platform admins) give one series per row: the last numeric column is
 * the value, every string column is a label.
 *
 * Shared by the REST API (`/api/v1/alerts/*`), the dashboard UI, MCP tools and the service layer.
 *
 * Log alert kinds (docs/LOGS.md §9.1) sit on the same rules, states and notifiers. Their query is
 * a `logs` builder query (filter text and scopes in `query.builder.logs`) evaluated through the
 * Logs Explorer, not the telemetry store:
 * - `log_count`: matching lines over the window (one series, or one per group-by field), compared
 *   with the threshold. Works in lite mode (SQLite) too.
 * - `log_pattern_new`: patterns never seen in the scope before the window (or before a recent
 *   deploy, with `pattern.afterDeployMinutes`); one series per new pattern whose count meets the
 *   condition. Needs ClickHouse.
 */

export const alertSeverities = ['info', 'warning', 'critical'] as const;
export type AlertSeverity = (typeof alertSeverities)[number];

export const alertOperators = ['gt', 'gte', 'lt', 'lte', 'eq', 'neq'] as const;
export type AlertOperator = (typeof alertOperators)[number];
export const alertOperatorSymbols: Record<AlertOperator, string> = { gt: '>', gte: '≥', lt: '<', lte: '≤', eq: '=', neq: '≠' };

/**
 * What a series without data means. `ok`: nothing is wrong (quiet sites). `nodata`: a distinct
 * "no data" alert (an agent or exporter stopped reporting). `alerting`: treat it as the condition
 * being met (outage rules: a database that stops reporting is down). `keep`: hold the last state.
 */
export const alertNoDataModes = ['ok', 'nodata', 'alerting', 'keep'] as const;
export type AlertNoDataMode = (typeof alertNoDataModes)[number];

/** Per-series states. `pending`: the condition holds but not yet for `forSeconds`. */
export const alertStates = ['normal', 'pending', 'firing', 'nodata'] as const;
export type AlertState = (typeof alertStates)[number];

export type AlertRuleHealth = 'ok' | 'error' | 'unknown';

/**
 * `metric`: a telemetry query (D109). `log_count` and `log_pattern_new` read logs (docs/LOGS.md
 * §9.1). `uptime` is an HTTP check (D423). `error_issue_count` reads app error issues (D435,
 * docs/APP-ERRORS.md §7.2).
 */
export const alertRuleKinds = ['metric', 'log_count', 'log_pattern_new', 'uptime', 'error_issue_count'] as const;
export type AlertRuleKind = (typeof alertRuleKinds)[number];

export function isLogAlertKind(kind: AlertRuleKind | undefined): kind is 'log_count' | 'log_pattern_new' {
	return kind === 'log_count' || kind === 'log_pattern_new';
}

/** An HTTP check from the control plane or nodes (D423); its `uptime` field says what to probe. */
export function isUptimeAlertKind(kind: AlertRuleKind | undefined): kind is 'uptime' {
	return kind === 'uptime';
}

/**
 * The query an uptime rule stores. Uptime rules never run it (their series are probe results), but
 * every rule carries a query, so this is a fixed, harmless builder query.
 */
export function uptimeAlertQuery(): PanelQuery {
	return {
		mode: 'builder',
		builder: { dataset: 'traffic', metrics: [{ field: 'requests', agg: 'sum' }], groupBy: [], filters: [], timeSeries: false, interval: 'auto' },
	};
}

// --- app error issue alerts (D435) -------------------------------------------------------------

/**
 * `error_issue_count` modes. `spike`: one series per issue, its events over the window (from the
 * exact hourly counts, the current hour prorated) compared with the threshold. `regression`: one
 * series per issue that regressed (a resolved issue happened again) within the window, value 1.
 */
export const errorIssueAlertModes = ['spike', 'regression'] as const;
export type ErrorIssueAlertMode = (typeof errorIssueAlertModes)[number];

export const errorIssueAlertSchema = z.object({
	mode: z.enum(errorIssueAlertModes).default('spike'),
});
export type ErrorIssueAlertOptions = z.infer<typeof errorIssueAlertSchema>;

export function isErrorIssueAlertKind(kind: AlertRuleKind | undefined): kind is 'error_issue_count' {
	return kind === 'error_issue_count';
}

/** Dimensions an `error_issue_count` rule may filter on. */
export const errorIssueAlertFilterFields = ['project_id', 'environment', 'level', 'status'] as const;

/**
 * The query of an `error_issue_count` rule: the `app_errors` dataset, one series per issue, with
 * optional filters (a target id, an environment, a level).
 */
export function errorIssueAlertQuery(
	mode: ErrorIssueAlertMode = 'spike',
	filters: { projectId?: string; environment?: string; level?: string } = {},
): PanelQuery {
	return {
		mode: 'builder',
		builder: {
			dataset: 'app_errors',
			metrics: [{ field: mode === 'regression' ? 'regressions' : 'events', agg: 'sum' }],
			groupBy: ['project_id', 'issue_id'],
			filters: [
				...(filters.projectId ? [{ field: 'project_id', op: 'eq' as const, value: filters.projectId }] : []),
				...(filters.environment ? [{ field: 'environment', op: 'eq' as const, value: filters.environment }] : []),
				...(filters.level ? [{ field: 'level', op: 'eq' as const, value: filters.level }] : []),
			],
			timeSeries: false,
			interval: 'auto',
		},
	};
}

/**
 * Whether a rule needs the telemetry store to evaluate. Log rules, app error rules and metric
 * rules over the SQLite datasets (`logs`, `app_errors`, `nodes`) do not, so they keep running on a
 * light install or while ClickHouse is down.
 */
export function alertNeedsTelemetry(spec: Pick<AlertRuleSpec, 'kind' | 'query'>): boolean {
	if (isLogAlertKind(spec.kind) || isErrorIssueAlertKind(spec.kind) || isUptimeAlertKind(spec.kind)) return false;
	if (spec.query.mode !== 'builder') return true;
	return !['logs', 'app_errors', 'nodes'].includes(spec.query.builder.dataset);
}

/** Scopes a log alert may read: tenant scopes only (platform and edge logs are for admins, §10.5). */
export const logAlertScopeKinds: readonly LogScopeKind[] = ['project', 'database', 'storage', 'broker', 'k8s', 'pipeline', 'function'];

/** `log_pattern_new` options. */
export const logPatternAlertSchema = z.object({
	/**
	 * Only look for new patterns while a deploy of a project in scope went live within this many
	 * minutes; the patterns are then "new since the deploy". Null: any time.
	 */
	afterDeployMinutes: z.number().int().min(1).max(1_440).nullable().default(null),
	/** How far back "never seen before" looks, days. */
	lookbackDays: z.number().int().min(1).max(30).default(7),
});
export type LogPatternAlertOptions = z.infer<typeof logPatternAlertSchema>;

const EMAIL = /^[^\s@<>"]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}$/i;

export const alertConditionSchema = z.object({
	op: z.enum(alertOperators),
	threshold: z.number().finite(),
});
export type AlertCondition = z.infer<typeof alertConditionSchema>;

/** Every field of a rule except identity; defaults suit an outage rule evaluated each minute. */
export const alertRuleInputSchema = z.object({
	name: z.string().trim().min(1).max(120),
	description: z.string().max(2_000).default(''),
	enabled: z.boolean().default(true),
	severity: z.enum(alertSeverities).default('warning'),
	/** What the rule evaluates; log kinds take a `logs` builder query. */
	kind: z.enum(alertRuleKinds).default('metric'),
	query: panelQuerySchema,
	/** `log_pattern_new` only. */
	pattern: logPatternAlertSchema.optional(),
	/** `uptime` only: the HTTP check (D423). Each location is one series: 1 up, 0 down. */
	uptime: uptimeCheckSchema.optional(),
	/** `error_issue_count` only (D435). */
	errorIssue: errorIssueAlertSchema.optional(),
	/** Values for `$variables` in the query (a rule made from a dashboard panel keeps them). */
	variables: queryVariablesSchema.default({}),
	condition: alertConditionSchema,
	/** The query reads this trailing window, e.g. "error rate over the last 5 minutes". */
	windowSeconds: z.number().int().min(60).max(86_400).default(300),
	/** How often the rule runs. */
	intervalSeconds: z.number().int().min(60).max(3_600).default(60),
	/** The condition must hold this long before the alert fires (0: on the first evaluation). */
	forSeconds: z.number().int().min(0).max(86_400).default(120),
	/** A firing series stays firing until the condition has been clear this long (anti-flap). */
	keepFiringSeconds: z.number().int().min(0).max(86_400).default(0),
	noData: z.enum(alertNoDataModes).default('ok'),
	/** Re-notify a series that is still firing after this many minutes; 0 notifies once. */
	repeatMinutes: z.number().int().min(0).max(10_080).default(240),
	notifyOnResolve: z.boolean().default(true),
	/** Platform notifier names (`email`, `webhook`, `sms`, `slack`, …). Empty sends to all of them. */
	channels: z.array(z.string().trim().min(1).max(64)).max(20).default([]),
	/** Extra email recipients for this rule, sent through the platform's SMTP settings. */
	emails: z.array(z.string().trim().regex(EMAIL, 'Must be an email address')).max(10).default([]),
	/** A link or short text included in every notification: what to do when it fires. */
	runbook: z.string().max(2_000).default(''),
	/** The panel the rule was made from, for "open in dashboard" links. */
	source: z
		.object({ dashboardId: z.string().max(64), panelId: z.string().max(64) })
		.nullable()
		.default(null),
});
export type AlertRuleInput = z.input<typeof alertRuleInputSchema>;
export type AlertRuleSpec = z.infer<typeof alertRuleInputSchema>;

export const alertRuleCreateSchema = alertRuleInputSchema;

/**
 * Partial update; `version` guards concurrent edits like dashboards do. The other fields pass
 * through unparsed (a `.partial()` would fill in defaults and overwrite them) and are validated
 * after they are merged over the saved rule.
 */
export const alertRuleUpdateSchema = z.object({ version: z.number().int().min(1) }).passthrough();
export type AlertRuleUpdateInput = Partial<AlertRuleInput> & { version: number };

/** Check a builder query is usable as an alert: one metric, one value per series. */
export function alertQueryProblem(query: PanelQuery): string | null {
	if (query.mode === 'sql') return null;
	const spec: BuilderSpec = query.builder;
	if (spec.metrics.length !== 1) return 'An alert query needs exactly one metric: the value compared with the threshold.';
	return null;
}

/**
 * Check a rule's kind matches its query, beyond the schema (which cannot refine without breaking
 * `.partial()`). Returns the field path and message, or null.
 */
export function alertRuleProblem(spec: Pick<AlertRuleSpec, 'kind' | 'query' | 'condition'> & { uptime?: AlertRuleSpec['uptime']; errorIssue?: ErrorIssueAlertOptions }): { path: string; message: string } | null {
	if (isUptimeAlertKind(spec.kind)) {
		if (!spec.uptime) return { path: 'uptime', message: 'An uptime rule needs a check: a URL and where to probe it from.' };
		if (spec.condition.op !== 'lt' || spec.condition.threshold !== 1)
			return { path: 'condition', message: 'An uptime rule fires when a location is down: its condition is "< 1".' };
		return null;
	}
	if (isErrorIssueAlertKind(spec.kind)) return errorIssueRuleProblem(spec);
	const logs = logsBuilderOf(spec.query);
	if (!isLogAlertKind(spec.kind)) {
		if (logs) return { path: 'kind', message: 'A rule over logs is a log alert: pick "Log line count" or "New log pattern".' };
		const problem = alertQueryProblem(spec.query);
		return problem ? { path: 'query', message: problem } : null;
	}
	if (!logs) return { path: 'query', message: 'A log alert needs a log query (the `logs` dataset).' };
	const { q, scopes } = builderLogsOf(logs);
	const parsed = parseLogQuery(q);
	if (!parsed.ok) return { path: 'query.builder.logs.q', message: parsed.error.message };
	if (parsed.ast.pipes.length > 0) return { path: 'query.builder.logs.q', message: 'Log alerts take a filter; remove the pipe stages (`| …`).' };
	const outside = scopes.find((scope) => !logAlertScopeKinds.includes(scope.kind));
	if (outside) return { path: 'query.builder.logs.scopes', message: `Log alerts cannot read ${outside.kind} scopes.` };
	if (spec.kind === 'log_count') {
		if (logs.metrics.length !== 1) return { path: 'query', message: 'A log count alert has one measure: count, or count_distinct of a field.' };
	} else {
		if (logs.groupBy.length > 0) return { path: 'query', message: 'A new-pattern alert has one series per pattern; remove the group-by.' };
		if (spec.condition.op !== 'gte' && spec.condition.op !== 'gt')
			return { path: 'condition', message: 'A new-pattern alert fires when a new pattern appears at least N times: use ≥ or >.' };
	}
	return null;
}

function errorIssueRuleProblem(
	spec: Pick<AlertRuleSpec, 'query' | 'condition'> & { errorIssue?: ErrorIssueAlertOptions },
): { path: string; message: string } | null {
	if (spec.query.mode !== 'builder' || spec.query.builder.dataset !== 'app_errors')
		return { path: 'query', message: 'An app error alert reads the app_errors dataset.' };
	const builder = spec.query.builder;
	const mode = spec.errorIssue?.mode ?? 'spike';
	const field = mode === 'regression' ? 'regressions' : 'events';
	if (builder.metrics.length !== 1 || builder.metrics[0]!.field !== field)
		return { path: 'query', message: `A ${mode} alert measures ${field}.` };
	if (!builder.groupBy.includes('issue_id')) return { path: 'query', message: 'An app error alert has one series per issue: group by issue_id.' };
	const outside = builder.filters.find((filter) => !(errorIssueAlertFilterFields as readonly string[]).includes(filter.field));
	if (outside) return { path: 'query', message: `App error alerts filter on ${errorIssueAlertFilterFields.join(', ')}; not ${outside.field}.` };
	if (mode === 'regression' && spec.condition.op !== 'gte' && spec.condition.op !== 'gt')
		return { path: 'condition', message: 'A regression alert fires when an issue regresses: use ≥ 1.' };
	return null;
}

/** A `logs` builder query for a log alert (or a log panel): filter text, scopes and one measure. */
export function logAlertQuery(input: { q?: string; scopes?: LogScopeRef[]; groupBy?: string[] } = {}): PanelQuery {
	return {
		mode: 'builder',
		builder: {
			dataset: LOGS_DATASET,
			metrics: [{ field: 'count', agg: 'count' }],
			groupBy: input.groupBy ?? [],
			filters: [],
			timeSeries: false,
			interval: 'auto',
			logs: { q: input.q ?? '', scopes: input.scopes ?? [] },
		},
	};
}

/**
 * The Explorer link for a log alert over `[from, to]` (notifications, alert instances, history).
 * `extra` narrows it further (a pattern id, a group's value). Null for metric rules.
 */
export function logAlertExplorerLink(
	spec: Pick<AlertRuleSpec, 'kind' | 'query'>,
	window: { from: number; to: number | null },
	extra = '',
): LogExplorerLink | null {
	if (!isLogAlertKind(spec.kind)) return null;
	const logs = logsBuilderOf(spec.query);
	if (!logs) return null;
	const { q, scopes } = builderLogsOf(logs);
	return {
		q: andLogQueries(q, extra),
		scopes,
		from: window.from,
		to: window.to,
		...(spec.kind === 'log_pattern_new' && !extra ? { mode: 'patterns' as const } : {}),
	};
}

/** `logAlertExplorerLink` as an href (relative, or absolute with `origin`). */
export function logAlertExplorerHref(
	spec: Pick<AlertRuleSpec, 'kind' | 'query'>,
	window: { from: number; to: number | null },
	extra = '',
	origin = '',
): string | null {
	const link = logAlertExplorerLink(spec, window, extra);
	return link ? logExplorerHref(link, origin) : null;
}

export function compareAlert(value: number, condition: AlertCondition): boolean {
	switch (condition.op) {
		case 'gt':
			return value > condition.threshold;
		case 'gte':
			return value >= condition.threshold;
		case 'lt':
			return value < condition.threshold;
		case 'lte':
			return value <= condition.threshold;
		case 'eq':
			return value === condition.threshold;
		case 'neq':
			return value !== condition.threshold;
	}
}

// --- views ------------------------------------------------------------------------------------

export interface AlertInstanceView {
	ruleId: string;
	ruleName: string;
	severity: AlertSeverity;
	/** Stable id of the series within the rule (its sorted labels). */
	fingerprint: string;
	labels: Record<string, string>;
	/** Display names for id labels (`database_id` → the database's name). */
	labelNames: Record<string, string>;
	state: AlertState;
	value: number | null;
	/** When the series entered its current state. */
	since: string;
	/** When the condition started holding (pending/firing), for "down for 12 min". */
	activeSince: string | null;
	lastEvaluatedAt: string;
	notifiedAt: string | null;
	acknowledgedBy: string | null;
	acknowledgedByName: string | null;
	acknowledgedAt: string | null;
	/** The silence muting it now, if any. */
	silencedBy: string | null;
}

export interface AlertRuleSummary extends AlertRuleSpec {
	id: string;
	version: number;
	createdBy: string | null;
	createdByName: string | null;
	createdAt: string;
	updatedAt: string;
	health: AlertRuleHealth;
	lastError: string | null;
	lastEvaluatedAt: string | null;
	/** The worst state across its series. */
	state: AlertState;
	counts: Record<AlertState, number>;
	canEdit: boolean;
	usesSql: boolean;
}

export interface AlertRuleView extends AlertRuleSummary {
	instances: AlertInstanceView[];
}

export type AlertEventKind = 'state' | 'notification' | 'error' | 'system' | 'ack' | 'silence';

export interface AlertEventView {
	id: string;
	kind: AlertEventKind;
	ruleId: string | null;
	ruleName: string | null;
	fingerprint: string | null;
	labels: Record<string, string>;
	from: AlertState | null;
	to: AlertState | null;
	value: number | null;
	severity: AlertSeverity;
	title: string;
	detail: string;
	/** Per-channel outcome for notifications: `{ email: 'ok', webhook: 'HTTP 500' }`. */
	delivery: Record<string, string> | null;
	at: string;
}

export const alertMatcherSchema = z.object({
	label: z.string().min(1).max(64),
	value: z.string().max(500),
});
export type AlertMatcher = z.infer<typeof alertMatcherSchema>;

export const alertSilenceCreateSchema = z
	.object({
		/** Null silences every rule in the org (a maintenance window). */
		ruleId: z.string().max(64).nullable().default(null),
		/** All must match a series' labels; empty matches every series of the rule(s). */
		matchers: z.array(alertMatcherSchema).max(10).default([]),
		startsAt: z.string().datetime({ offset: true }).optional(),
		endsAt: z.string().datetime({ offset: true }).optional(),
		/** Convenience instead of `endsAt`. */
		durationMinutes: z.number().int().min(1).max(60 * 24 * 90).optional(),
		comment: z.string().trim().max(500).default(''),
		/**
		 * A recurring maintenance window (D420): each fire time of `schedule` starts an occurrence of
		 * `durationMinutes`. `endsAt` is then optional and ends the series (no end: until deleted).
		 */
		recurrence: alertSilenceRecurrenceSchema.optional(),
	})
	.refine((value) => value.recurrence !== undefined || value.endsAt !== undefined || value.durationMinutes !== undefined, {
		message: 'Give endsAt or durationMinutes, or a recurrence.',
		path: ['endsAt'],
	});
export type AlertSilenceCreateInput = z.input<typeof alertSilenceCreateSchema>;

export interface AlertSilenceView {
	id: string;
	ruleId: string | null;
	ruleName: string | null;
	matchers: AlertMatcher[];
	startsAt: string;
	endsAt: string;
	comment: string;
	createdBy: string | null;
	createdByName: string | null;
	createdAt: string;
	status: 'active' | 'pending' | 'expired';
	/** A recurring window's schedule (D420); `endsAt` is then when the series stops (far future: never). */
	recurrence?: AlertSilenceRecurrence | null;
	/** Recurring: the occurrence in force now, else the next one. */
	nextStartsAt?: string | null;
	nextEndsAt?: string | null;
}

/** Delivery targets a rule can pick, from the platform's configured notifiers. */
export interface AlertChannelInfo {
	name: string;
	label: string;
}

export interface AlertsOverview {
	/** Telemetry is installed and reachable: rules can evaluate. */
	telemetryAvailable: boolean;
	telemetryError: string | null;
	channels: AlertChannelInfo[];
	/** Email is configured, so per-rule `emails` can be delivered. */
	emailAvailable: boolean;
	canEdit: boolean;
	canSilence: boolean;
	canUseSql: boolean;
	counts: { firing: number; pending: number; nodata: number; rules: number; paused: number; erroring: number; silences: number };
	/** Firing, pending and no-data series, most severe and oldest first. */
	active: AlertInstanceView[];
}

/** Result of evaluating a (possibly unsaved) rule once without changing any state. */
export interface AlertPreview {
	evaluatedAt: string;
	from: string;
	to: string;
	sql: string;
	series: Array<{
		fingerprint: string;
		labels: Record<string, string>;
		labelNames: Record<string, string>;
		value: number | null;
		/** The condition holds now. */
		met: boolean;
		/** The state saved for this series, when previewing a saved rule. */
		state: AlertState | null;
	}>;
	notice?: string;
}

// --- outage presets ---------------------------------------------------------------------------

export interface AlertRuleTemplate {
	id: string;
	title: string;
	description: string;
	rule: AlertRuleInput;
}

const builder = (spec: Partial<BuilderSpec> & Pick<BuilderSpec, 'dataset' | 'metrics'>): PanelQuery => ({
	mode: 'builder',
	builder: { groupBy: [], filters: [], timeSeries: false, interval: 'auto', ...spec },
});

/**
 * One-click outage rules over the built-in datasets. Each is a normal rule afterwards: edit the
 * threshold, add filters, change channels.
 */
export const alertRuleTemplates: AlertRuleTemplate[] = [
	{
		id: 'site_down',
		title: 'Site down (most requests failing)',
		description: 'More than half of a host’s requests return 5xx for 2 minutes.',
		rule: {
			name: 'Site down',
			severity: 'critical',
			query: builder({ dataset: 'traffic', metrics: [{ field: 'error_rate', agg: 'sum' }], groupBy: ['host'] }),
			condition: { op: 'gt', threshold: 0.5 },
			windowSeconds: 180,
			forSeconds: 120,
			keepFiringSeconds: 120,
			runbook: 'Check the latest deployment and roll back if it started with the promote; then the app logs.',
		},
	},
	{
		id: 'high_error_rate',
		title: 'High 5xx error rate',
		description: 'A host’s server error rate stays above 5% for 5 minutes.',
		rule: {
			name: 'High error rate',
			severity: 'warning',
			query: builder({ dataset: 'traffic', metrics: [{ field: 'error_rate', agg: 'sum' }], groupBy: ['host'] }),
			condition: { op: 'gt', threshold: 0.05 },
			windowSeconds: 300,
			forSeconds: 300,
		},
	},
	{
		id: 'slow_responses',
		title: 'Slow responses (p95)',
		description: 'A host’s p95 latency stays above 2 seconds for 5 minutes.',
		rule: {
			name: 'Slow responses',
			severity: 'warning',
			query: builder({ dataset: 'traffic', metrics: [{ field: 'duration_p95_ms', agg: 'sum' }], groupBy: ['host'] }),
			condition: { op: 'gt', threshold: 2_000 },
			windowSeconds: 300,
			forSeconds: 300,
		},
	},
	{
		id: 'traffic_stopped',
		title: 'Traffic stopped',
		description: 'An app that was serving requests gets none for 10 minutes (DNS, proxy or edge outage). Best for apps with steady traffic.',
		rule: {
			name: 'Traffic stopped',
			severity: 'critical',
			// Per project, not per host: preview hosts going quiet is normal.
			query: builder({ dataset: 'traffic', metrics: [{ field: 'requests', agg: 'sum' }], groupBy: ['project_id'] }),
			condition: { op: 'lt', threshold: 1 },
			windowSeconds: 600,
			forSeconds: 0,
			noData: 'alerting',
		},
	},
	{
		id: 'database_down',
		title: 'Database down',
		description: 'A managed database reports down, or stops reporting, for 2 minutes.',
		rule: {
			name: 'Database down',
			severity: 'critical',
			query: builder({ dataset: 'databases', metrics: [{ field: 'up', agg: 'min' }], groupBy: ['database_id'] }),
			condition: { op: 'lt', threshold: 1 },
			windowSeconds: 120,
			forSeconds: 120,
			noData: 'alerting',
		},
	},
	{
		id: 'pooler_down',
		title: 'Connection pooler down',
		description: 'A database’s PgBouncer pooler reports down for 2 minutes.',
		rule: {
			name: 'Database pooler down',
			severity: 'critical',
			query: builder({ dataset: 'databases', metrics: [{ field: 'pooler_up', agg: 'max' }], groupBy: ['database_id'] }),
			condition: { op: 'lt', threshold: 1 },
			windowSeconds: 120,
			forSeconds: 120,
		},
	},
	{
		id: 'database_connections',
		title: 'Database connections near the limit',
		description: 'Open connections above 90% of max_connections for 5 minutes.',
		rule: {
			name: 'Database connections near limit',
			severity: 'warning',
			query: builder({ dataset: 'databases', metrics: [{ field: 'connection_utilization', agg: 'sum' }], groupBy: ['database_id'] }),
			condition: { op: 'gt', threshold: 0.9 },
			windowSeconds: 300,
			forSeconds: 300,
		},
	},
	{
		id: 'database_deadlocks',
		title: 'Database deadlocks',
		description: 'Any deadlock in the last 5 minutes.',
		rule: {
			name: 'Database deadlocks',
			severity: 'warning',
			query: builder({ dataset: 'databases', metrics: [{ field: 'deadlocks', agg: 'sum' }], groupBy: ['database_id'] }),
			condition: { op: 'gt', threshold: 0 },
			windowSeconds: 300,
			forSeconds: 0,
			repeatMinutes: 60,
		},
	},
	{
		id: 'storage_down',
		title: 'Object storage down',
		description: 'A storage instance reports down, or stops reporting, for 2 minutes.',
		rule: {
			name: 'Object storage down',
			severity: 'critical',
			query: builder({ dataset: 'storage', metrics: [{ field: 'up', agg: 'min' }], groupBy: ['storage_id'] }),
			condition: { op: 'lt', threshold: 1 },
			windowSeconds: 120,
			forSeconds: 120,
			noData: 'alerting',
		},
	},
	{
		id: 'broker_down',
		title: 'Queue broker down',
		description: 'A managed broker reports down, or stops reporting, for 2 minutes.',
		rule: {
			name: 'Queue broker down',
			severity: 'critical',
			query: builder({ dataset: 'brokers', metrics: [{ field: 'up', agg: 'min' }], groupBy: ['broker_id'] }),
			condition: { op: 'lt', threshold: 1 },
			windowSeconds: 120,
			forSeconds: 120,
			noData: 'alerting',
		},
	},
	{
		id: 'broker_store_full',
		title: 'Queue broker store nearly full',
		description: 'JetStream file store above 85% of the broker’s budget for 5 minutes. A full store refuses publishes.',
		rule: {
			name: 'Queue broker store nearly full',
			severity: 'warning',
			query: builder({ dataset: 'brokers', metrics: [{ field: 'store_utilization', agg: 'max' }], groupBy: ['broker_id'] }),
			condition: { op: 'gt', threshold: 0.85 },
			windowSeconds: 300,
			forSeconds: 300,
		},
	},
	{
		id: 'broker_backlog_stale',
		title: 'Queue backlog not draining',
		description: 'A broker holds a message older than 15 minutes, for 10 minutes: a consumer is down or falling behind.',
		rule: {
			name: 'Queue backlog not draining',
			severity: 'warning',
			query: builder({ dataset: 'brokers', metrics: [{ field: 'oldest_age_seconds', agg: 'min' }], groupBy: ['broker_id'] }),
			condition: { op: 'gt', threshold: 900 },
			windowSeconds: 600,
			forSeconds: 0,
		},
	},	{
		id: 'log_errors',
		title: 'Error log lines',
		description: 'More than 50 error lines in 5 minutes across your apps (a log count; works without ClickHouse).',
		rule: {
			name: 'Error log lines',
			severity: 'warning',
			kind: 'log_count',
			query: logAlertQuery({ q: 'level:error' }),
			condition: { op: 'gt', threshold: 50 },
			windowSeconds: 300,
			forSeconds: 0,
			repeatMinutes: 60,
		},
	},
	{
		id: 'log_new_pattern_after_deploy',
		title: 'New error pattern after a deploy',
		description: 'An error message never seen before appears at least 5 times within 30 minutes of a deploy. Needs ClickHouse.',
		rule: {
			name: 'New error pattern after deploy',
			severity: 'warning',
			kind: 'log_pattern_new',
			query: logAlertQuery({ q: 'level:error' }),
			pattern: { afterDeployMinutes: 30, lookbackDays: 7 },
			condition: { op: 'gte', threshold: 5 },
			windowSeconds: 300,
			forSeconds: 0,
			notifyOnResolve: false,
			repeatMinutes: 0,
		},
	},
	{
		id: 'uptime',
		title: 'Uptime check (HTTP)',
		description: 'Request a URL every minute from the control plane (or chosen nodes) and alert when it fails for 2 minutes. Works without telemetry.',
		rule: {
			name: 'Uptime',
			severity: 'critical',
			kind: 'uptime',
			query: uptimeAlertQuery(),
			uptime: { url: 'https://example.com/', method: 'GET', expectedStatus: [], bodyContains: '', timeoutSeconds: 10, locations: ['control'] },
			condition: { op: 'lt', threshold: 1 },
			windowSeconds: 60,
			intervalSeconds: 60,
			forSeconds: 120,
			noData: 'nodata',
		},
	},
];

/**
 * The three rules offered after a project's first successful deploy (D421): 5xx rate, p95 latency
 * and traffic stopped, each narrowed to the project. Never created without a person asking.
 */
export const RECOMMENDED_ALERT_TEMPLATES = ['high_error_rate', 'slow_responses', 'traffic_stopped'] as const;

export function recommendedProjectRules(project: { id: string; name: string }): Array<{ template: string; rule: AlertRuleInput }> {
	return RECOMMENDED_ALERT_TEMPLATES.map((id) => {
		const template = alertRuleTemplate(id)!;
		const rule = structuredClone(template.rule);
		const query = rule.query;
		if (query.mode === 'builder') {
			query.builder.filters = [...(query.builder.filters ?? []), { field: 'project_id', op: 'eq', value: project.id }];
			// The project filter makes a per-project group redundant: one series for the project.
			if (id === 'traffic_stopped') query.builder.groupBy = [];
		}
		return {
			template: id,
			rule: {
				...rule,
				name: `${project.name}: ${rule.name}`,
				description: `Recommended for ${project.name}. ${template.description}`,
				...(id === 'traffic_stopped' ? { noData: 'alerting' as const } : {}),
			},
		};
	});
}

export function alertRuleTemplate(id: string): AlertRuleTemplate | undefined {
	return alertRuleTemplates.find((template) => template.id === id);
}
