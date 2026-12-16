import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
	alertMatcherSchema,
	alertRuleInputSchema,
	alertRuleTemplate,
	alertRuleTemplates,
	type AlertInstanceView,
	type AlertRuleSummary,
} from '@yoal/contracts';
import { core } from '../core';
import {
	requires,
	text,
	run,
	declined,
	mintConfirmation,
	verifyConfirmation,
	type McpToolContext,
} from './registry';

/** Metric alert rules (docs/ALERTS.md). */
export function registerAlertTools({ tool, principal, era }: McpToolContext): void {
	// --- metric alert rules (docs/ALERTS.md) ---------------------------------------------------

	const alertRuleRef = z.string().min(1).describe('Alert rule id (alr_…) or exact name');
	const alertRuleSummary = (rule: AlertRuleSummary) => ({
		id: rule.id,
		name: rule.name,
		url: core.alerts.url(rule.id),
		enabled: rule.enabled,
		severity: rule.severity,
		state: rule.state,
		counts: rule.counts,
		health: rule.health,
		...(rule.lastError ? { lastError: rule.lastError } : {}),
		query: rule.query,
		condition: rule.condition,
		windowSeconds: rule.windowSeconds,
		forSeconds: rule.forSeconds,
		noData: rule.noData,
		channels: rule.channels.length ? rule.channels : 'all',
		lastEvaluatedAt: rule.lastEvaluatedAt,
	});
	const alertInstance = (instance: AlertInstanceView) => ({
		rule: instance.ruleName,
		ruleId: instance.ruleId,
		state: instance.state,
		severity: instance.severity,
		labels: instance.labels,
		...(Object.keys(instance.labelNames).length ? { names: instance.labelNames } : {}),
		value: instance.value,
		since: instance.activeSince ?? instance.since,
		fingerprint: instance.fingerprint,
		...(instance.acknowledgedBy ? { acknowledgedBy: instance.acknowledgedByName ?? instance.acknowledgedBy } : {}),
		...(instance.silencedBy ? { silenced: true } : {}),
	});
	const ALERT_RULE_HELP =
		'A rule runs one builder query over a trailing window and compares one value per series (one series per groupBy combination) with a threshold. ' +
		'query: {mode:"builder", builder:{dataset, metrics:[exactly one {field, agg}], groupBy?:[dimension], filters?}} (see describe_telemetry); percentunit values are 0–1, so a 5% error rate is threshold 0.05. ' +
		'noData: ok (quiet is fine), nodata (alert as "no data"), alerting (missing data means down: use for up/traffic outage rules), keep. ' +
		'channels: platform notifier names from list_alerts (empty = all). ' +
		'Log rules (docs/LOGS.md §9.1): kind:"log_count" counts matching log lines over the window (works without ClickHouse); ' +
		'kind:"log_pattern_new" fires per log pattern never seen in the scope before (pattern:{afterDeployMinutes?, lookbackDays}; needs ClickHouse). ' +
		'Both take query {mode:"builder", builder:{dataset:"logs", metrics:[{field:"count", agg:"count"}], groupBy?:[field], logs:{q:"<log query filter>", scopes:[{kind, id}]}}}.';

	tool(
		'list_alerts',
		{
			title: 'List alerts',
			description:
				'What is alerting right now (firing, pending and no-data series with values and since when), every metric alert rule with its state and health, the notification channels rules can use, and the outage templates create_alert_rule accepts.',
			inputSchema: z.object({}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('metrics:read'),
		},
		async () =>
			run(async () => {
				const overview = await core.alerts.overview(principal);
				return {
					url: core.alerts.url(),
					telemetryAvailable: overview.telemetryAvailable,
					...(overview.telemetryError ? { telemetryError: overview.telemetryError } : {}),
					counts: overview.counts,
					active: overview.active.map(alertInstance),
					rules: core.alerts.listRules(principal).map(alertRuleSummary),
					channels: overview.channels.map((channel) => channel.name),
					templates: alertRuleTemplates.map(({ id, title, description }) => ({ id, title, description })),
					canEdit: overview.canEdit,
					canSilence: overview.canSilence,
				};
			}),
	);

	tool(
		'get_alert_rule',
		{
			title: 'Get alert rule',
			description: 'One alert rule: its full definition, every series with its state and value, and its recent history (state changes, notifications and who they reached).',
			inputSchema: z.object({ rule: alertRuleRef, history: z.number().int().min(0).max(100).default(20) }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('metrics:read'),
		},
		async ({ rule, history }) =>
			run(() => {
				const view = core.alerts.resolveRule(principal, rule);
				return {
					...alertRuleSummary(view),
					description: view.description,
					keepFiringSeconds: view.keepFiringSeconds,
					intervalSeconds: view.intervalSeconds,
					repeatMinutes: view.repeatMinutes,
					notifyOnResolve: view.notifyOnResolve,
					emails: view.emails,
					runbook: view.runbook,
					version: view.version,
					series: view.instances.map(alertInstance),
					history: history
						? core.alerts.history(principal, { ruleId: view.id, limit: history }).map(({ kind, at, title, detail, delivery }) => ({ kind, at, title, detail, ...(delivery ? { delivery } : {}) }))
						: [],
				};
			}),
	);

	tool(
		'create_alert_rule',
		{
			title: 'Create alert rule',
			description:
				`Create a metric or log alert rule (org owners/admins). Start from a template id (site_down, high_error_rate, slow_responses, traffic_stopped, database_down, pooler_down, database_connections, database_deadlocks, storage_down; log_errors for a log_count rule, log_new_pattern_after_deploy for a log_pattern_new rule) and override fields, or give the full rule. ${ALERT_RULE_HELP} ` +
				'The result includes a preview: the series the rule sees right now and which would breach.',
			inputSchema: z.object({
				template: z.enum(alertRuleTemplates.map((template) => template.id) as [string, ...string[]]).optional(),
				rule: alertRuleInputSchema
					.partial()
					.default({})
					.describe('Rule fields; with a template, only the ones to change. kind: metric (default), log_count or log_pattern_new'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('metrics:read'),
		},
		async ({ template, rule }) =>
			run(async () => {
				const base = template ? alertRuleTemplate(template)?.rule : undefined;
				const overrides = Object.fromEntries(Object.entries(rule as Record<string, unknown>).filter(([, value]) => value !== undefined));
				const created = core.alerts.createRule(principal, { ...(base ?? {}), ...overrides });
				let preview: unknown = null;
				try {
					const result = await core.alerts.preview(principal, { ruleId: created.id });
					preview = result.series.slice(0, 20).map(({ labels, value, met }) => ({ labels, value, breaching: met }));
				} catch (error) {
					preview = { error: (error as Error).message };
				}
				return { created: alertRuleSummary(created), preview };
			}),
	);

	tool(
		'update_alert_rule',
		{
			title: 'Update alert rule',
			description: `Change an alert rule: only the fields given change. Pause or resume with {enabled:false|true}. ${ALERT_RULE_HELP}`,
			inputSchema: z.object({
				rule: alertRuleRef,
				changes: alertRuleInputSchema.partial().describe('Fields to change'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('metrics:read'),
		},
		async ({ rule, changes }) =>
			run(() => {
				const current = core.alerts.resolveRule(principal, rule);
				// The tool schema is `.partial()` over fields with defaults; pass only what the caller named.
				const raw = (changes ?? {}) as Record<string, unknown>;
				const patch = Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined));
				return { updated: alertRuleSummary(core.alerts.updateRule(principal, current.id, { ...patch, version: current.version })) };
			}),
	);

	tool(
		'silence_alerts',
		{
			title: 'Silence alerts',
			description:
				'Mute notifications for a while (a maintenance window, or an alert someone is already handling). Scope it to one rule and/or label matchers (e.g. {label:"host", value:"shop.example.com"}); with no rule it mutes every rule in the org. States still update; notifications resume when it ends.',
			inputSchema: z.object({
				rule: alertRuleRef.optional(),
				matchers: z.array(alertMatcherSchema).max(10).default([]),
				durationMinutes: z.number().int().min(1).max(60 * 24 * 90),
				comment: z.string().max(500).default(''),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('metrics:read'),
		},
		async ({ rule, matchers, durationMinutes, comment }) =>
			run(() => {
				const ruleId = rule ? core.alerts.resolveRule(principal, rule).id : null;
				return { silence: core.alerts.createSilence(principal, { ruleId, matchers, durationMinutes, comment }) };
			}),
	);

	tool(
		'list_alert_silences',
		{
			title: 'List alert silences',
			description:
				'List the org\'s active and upcoming silences: id, the rule or label matchers they mute, start, end, comment and who created ' +
				'them. includeExpired adds silences that ended in the last 30 days.',
			inputSchema: z.object({ includeExpired: z.boolean().default(false) }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('metrics:read'),
		},
		async ({ includeExpired }) => run(() => ({ silences: core.alerts.listSilences(principal, { includeExpired }) })),
	);

	tool(
		'remove_alert_silence',
		{
			title: 'Remove alert silence',
			description:
				'End a silence now (id from list_alert_silences), so its alerts notify again. It stays in the list as expired. ' +
				'Owners, admins and deployers only.',
			inputSchema: z.object({ id: z.string().min(1).describe('Silence id') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('metrics:read'),
		},
		async ({ id }) =>
			run(() => {
				core.alerts.expireSilence(principal, id);
				return { ok: true, id };
			}),
	);

	tool(
		'acknowledge_alert',
		{
			title: 'Acknowledge alert',
			description: 'Acknowledge a firing series so repeat notifications stop until it resolves (fingerprint from list_alerts or get_alert_rule). acknowledged:false undoes it.',
			inputSchema: z.object({ rule: alertRuleRef, fingerprint: z.string().min(1), acknowledged: z.boolean().default(true) }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('metrics:read'),
		},
		async ({ rule, fingerprint, acknowledged }) =>
			run(() => {
				const view = core.alerts.acknowledge(principal, core.alerts.resolveRule(principal, rule).id, fingerprint, acknowledged);
				return { series: view.instances.filter((instance) => instance.fingerprint === fingerprint).map(alertInstance) };
			}),
	);

	tool(
		'get_alert_history',
		{
			title: 'Get alert history',
			description: 'Recent alert events, newest first: state changes, notifications (with per-channel delivery results), rule errors, silences, acknowledgements and (platform admins) built-in system alerts such as node offline or certificate expiry.',
			inputSchema: z.object({
				rule: alertRuleRef.optional(),
				kinds: z.array(z.enum(['state', 'notification', 'error', 'system', 'ack', 'silence'])).default([]),
				limit: z.number().int().min(1).max(200).default(50),
				before: z.string().datetime().optional(),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('metrics:read'),
		},
		async ({ rule, kinds, limit, before }) =>
			run(() => ({
				events: core.alerts
					.history(principal, { ruleId: rule ? core.alerts.resolveRule(principal, rule).id : undefined, kinds, limit, before })
					.map(({ kind, at, ruleName, title, detail, labels, delivery, severity }) => ({ kind, at, rule: ruleName, severity, title, detail, labels, ...(delivery ? { delivery } : {}) })),
			})),
	);

	tool(
		'delete_alert_rule',
		{
			title: 'Delete alert rule',
			description: 'Delete an alert rule permanently, with its series and silences (history is kept). To stop it temporarily, update_alert_rule with enabled:false instead. Requires confirmation.',
			inputSchema: z.object({ rule: alertRuleRef }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('metrics:read'),
		},
		async ({ rule }, ctx) => {
			const remove = () =>
				run(() => {
					const target = core.alerts.resolveRule(principal, rule);
					core.alerts.deleteRule(principal, target.id);
					return { ok: true, deleted: { id: target.id, name: target.name } };
				});
			if (era === 'assistant') return remove();
			if (era === 'legacy')
				return {
					isError: true,
					...text(`Deleting "${rule}" needs your confirmation, which this MCP client can't show. Delete it from the Yoal dashboard (Alerts → Rules).`),
				};
			const key = `confirm_delete_alert_rule:${rule}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'delete_alert_rule', rule);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: alert rule "${rule}" was not deleted (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true)
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message: `Delete alert rule "${rule}"? It stops alerting for everyone in the org; this cannot be undone.`,
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'delete_alert_rule', rule),
				});
			return remove();
		},
	);
}
