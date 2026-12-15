import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
	cronCatchUpPolicies,
	cronConcurrencyPolicies,
	cronLimits,
	cronNameSchema,
	cronRetryOn,
	cronRunDone,
	cronRunStatuses,
	cronScheduleExpressionSchema,
	cronTargetSchema,
	cronTimeZoneSchema,
	type CronRunView,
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
import { NODE_TASK_MAX_WAIT_SECONDS } from './helpers';

/** Cron schedules (docs/CRON.md, D282–D289). */
export function registerCronTools({ tool, principal, era }: McpToolContext): void {
	// --- cron (docs/CRON.md, D282–D289): org schedules that call a URL, database function, queue, function, app or job ---

	const cronName = z.string().min(1).max(63).describe('Cron schedule name, unique in the org');
	const cronWait = z
		.number()
		.int()
		.min(0)
		.max(NODE_TASK_MAX_WAIT_SECONDS)
		.default(20)
		.describe('Seconds to wait for the run to finish before returning it as queued/running');
	const cronTargetHelp =
		'`target` is one of: { type: "http", url (https, public only), method, headers (write-only), body, successStatuses, sign }; ' +
		'{ type: "database", database, function ("schema.fn"), args (JSON scalars, bound as parameters), mode: "select"|"call", role? } — ' +
		'a function or procedure call, never raw SQL; { type: "queue", broker, queue, body, contentType }; ' +
		'{ type: "function", project, path, method, body } or { type: "function", project, cron }; ' +
		'{ type: "app", project, path, method, body } (a process/container app\'s own endpoint, no public route needed); ' +
		'{ type: "job", project, job }. Bodies may use {{scheduledTime}}, {{runId}}, {{attempt}} and {{scheduleName}}.';
	const cronPolicies = {
		timeoutSeconds: z.number().int().min(cronLimits.minTimeoutSeconds).max(cronLimits.maxTimeoutSeconds),
		maxRetries: z.number().int().min(0).max(cronLimits.maxRetries),
		retryOn: z.enum(cronRetryOn),
		concurrency: z.enum(cronConcurrencyPolicies),
		catchUp: z.enum(cronCatchUpPolicies),
		pauseAfterFailures: z.number().int().min(1).max(cronLimits.maxPauseAfterFailures).nullable(),
		storeResponse: z.boolean(),
		runAs: z
			.union([z.literal('creator'), z.object({ serviceAccount: z.string().min(1).max(64) })])
			.describe('Who runs it: "creator" (you, capped by your role at each run) or { serviceAccount: "<id or name>" }'),
	};
	/** Signing secrets are returned once; header values are never echoed back. */
	const describeCronRun = (run: CronRunView) => ({
		run,
		...(cronRunDone(run.status)
			? {}
			: { nextSteps: [`Still ${run.status}; check again with get_cron_runs({ runId: "${run.id}", waitSeconds: 20 }).`] }),
	});

	tool(
		'list_cron_schedules',
		{
			feature: 'CRON',
			title: 'List cron schedules',
			description:
				'The org\'s cron schedules: expression and time zone, target (header names only), status (active/paused/failing/finished), ' +
				'consecutive failures, next run and the last run. Jobs, function crons, pipeline schedules and backups are listed with `all: true`.',
			inputSchema: z.object({ all: z.boolean().default(false).describe('Every timetable in the org, not only cron schedules') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('cron:read'),
		},
		async ({ all }) => run(() => (all ? { schedules: core.cron.overview(principal) } : { schedules: core.cron.list(principal) })),
	);

	tool(
		'get_cron_schedule',
		{
			feature: 'CRON',
			title: 'Get cron schedule',
			description: 'One cron schedule with its target, policies, run-as identity, status, next run and last run.',
			inputSchema: z.object({ name: cronName }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('cron:read'),
		},
		async ({ name }) => run(() => core.cron.get(principal, name)),
	);

	tool(
		'preview_cron_schedule',
		{
			feature: 'CRON',
			title: 'Preview cron schedule',
			description:
				'The next fire times of an expression in a time zone, before creating or changing a schedule. Expressions: five fields ' +
				'(minute hour day month weekday), @hourly/@daily/@weekly/@monthly/@yearly, "@every 15m" / "@every 2h", or "@at 2026-12-24T09:00".',
			inputSchema: z.object({ schedule: z.string().min(1).max(120), timezone: z.string().max(64).default('UTC'), count: z.number().int().min(1).max(20).default(5) }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('cron:read'),
		},
		async (input) => run(() => core.cron.preview(input)),
	);

	tool(
		'get_cron_runs',
		{
			feature: 'CRON',
			title: 'Get cron runs',
			description:
				'A schedule\'s run history, newest first (name), or one run by id (runId; waitSeconds holds the call until it finishes). Each run has ' +
				'trigger (schedule/manual/retry/test), attempt, status, statusCode, the stored result (cut to 16 KiB) and error.',
			inputSchema: z.object({
				name: cronName.optional(),
				runId: z.string().regex(/^cronr_[a-f0-9]{8,64}$/).optional().describe('Run id (cronr_…)'),
				status: z.enum(cronRunStatuses).optional(),
				limit: z.number().int().min(1).max(200).default(20),
				waitSeconds: cronWait.default(0),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('cron:read'),
		},
		async ({ name, runId, status, limit, waitSeconds }) =>
			run(async () => {
				if (runId) return describeCronRun(await core.cron.waitRun(principal, runId, waitSeconds * 1000));
				if (!name) throw new Error('Give the schedule name, or a runId.');
				return { runs: core.cron.runs(principal, name, { limit, ...(status ? { status } : {}) }) };
			}),
	);

	tool(
		'create_cron_schedule',
		{
			feature: 'CRON',
			title: 'Create cron schedule',
			description:
				'Create a schedule that calls a target on a timetable. `schedule`: five fields, a nickname, "@every 15m" or a one-off "@at <time>", ' +
				'read in `timezone` (IANA, default UTC). ' +
				cronTargetHelp +
				' The schedule runs as you (capped by your role at each run) unless runAs names a service account. ' +
				'Header values are stored sealed and never shown again; an http target with sign: true returns its signing secret once. ' +
				'Use preview_cron_schedule to check the times first.',
			inputSchema: z.object({
				name: cronNameSchema,
				description: z.string().max(500).optional(),
				schedule: cronScheduleExpressionSchema,
				timezone: cronTimeZoneSchema.default('UTC'),
				target: cronTargetSchema,
				timeoutSeconds: cronPolicies.timeoutSeconds.default(30),
				maxRetries: cronPolicies.maxRetries.default(0),
				retryOn: cronPolicies.retryOn.default('transient'),
				concurrency: cronPolicies.concurrency.default('forbid'),
				catchUp: cronPolicies.catchUp.default('none'),
				pauseAfterFailures: cronPolicies.pauseAfterFailures.default(null),
				storeResponse: cronPolicies.storeResponse.default(true),
				runAs: cronPolicies.runAs.default('creator'),
				enabled: z.boolean().default(true),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('cron:create'),
		},
		// Private networks are a platform admin's call from the dashboard (D284), never MCP: the field is not in the schema.
		async (input) =>
			run(() => {
				const created = core.cron.create(principal, { ...input, allowPrivateNetwork: false });
				return {
					...created,
					nextSteps: [
						`Try it once with run_cron_schedule({ name: "${created.name}" }); it next runs at ${created.nextRunAt ?? 'no further time'}.`,
						...(created.signingSecret
							? ['Give the user the signing secret now; it is not shown again. Verify X-Yoal-Signature as HMAC-SHA256(secret, "<t>.<body>").']
							: []),
					],
				};
			}),
	);

	tool(
		'update_cron_schedule',
		{
			feature: 'CRON',
			title: 'Update cron schedule',
			description:
				'Change a schedule\'s expression, timezone, target (replaces it; leaving an http/function/app target\'s headers out keeps the stored ' +
				'values, {} removes them), description, timeoutSeconds, retries, policies, runAs or enabled. ' +
				'Private-network access can only be changed in the dashboard.',
			inputSchema: z.object({
				name: cronName,
				description: z.string().max(500).nullable().optional(),
				schedule: cronScheduleExpressionSchema.optional(),
				timezone: cronTimeZoneSchema.optional(),
				target: cronTargetSchema.optional(),
				timeoutSeconds: cronPolicies.timeoutSeconds.optional(),
				maxRetries: cronPolicies.maxRetries.optional(),
				retryOn: cronPolicies.retryOn.optional(),
				concurrency: cronPolicies.concurrency.optional(),
				catchUp: cronPolicies.catchUp.optional(),
				pauseAfterFailures: cronPolicies.pauseAfterFailures.optional(),
				storeResponse: cronPolicies.storeResponse.optional(),
				runAs: cronPolicies.runAs.optional(),
				enabled: z.boolean().optional(),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
			scopeChallenge: requires('cron:update'),
		},
		async ({ name, ...input }) =>
			run(() => {
				const patch = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
				return core.cron.update(principal, name, patch);
			}),
	);

	tool(
		'pause_cron_schedule',
		{
			feature: 'CRON',
			title: 'Pause cron schedule',
			description: 'Stop a schedule firing. It keeps its history and can still be run with run_cron_schedule; resume_cron_schedule starts it again.',
			inputSchema: z.object({ name: cronName }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('cron:update'),
		},
		async ({ name }) => run(() => core.cron.setEnabled(principal, name, false)),
	);

	tool(
		'resume_cron_schedule',
		{
			feature: 'CRON',
			title: 'Resume cron schedule',
			description:
				'Start a paused (or auto-paused) schedule again. It next fires at the first occurrence after now; missed ones are not replayed, ' +
				'and the failure count starts again.',
			inputSchema: z.object({ name: cronName }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('cron:update'),
		},
		async ({ name }) => run(() => core.cron.setEnabled(principal, name, true)),
	);

	tool(
		'run_cron_schedule',
		{
			feature: 'CRON',
			title: 'Run cron schedule now',
			description:
				'Call a schedule\'s target once now, for real, whatever its timetable or pause state (it counts like a scheduled run; test: true ' +
				'leaves quotas, failure counts and auto-pause alone). Waits up to waitSeconds and returns the run with its status and result.',
			inputSchema: z.object({ name: cronName, test: z.boolean().default(false), waitSeconds: cronWait }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('cron:update'),
		},
		// The dashboard assistant asks before this runs (CONFIRM_TOOLS): it calls production for real.
		async ({ name, test, waitSeconds }) =>
			run(async () => {
				const started = test ? core.cron.test(principal, name) : core.cron.run(principal, name);
				return describeCronRun(await core.cron.waitRun(principal, started.id, waitSeconds * 1000));
			}),
	);

	tool(
		'delete_cron_schedule',
		{
			feature: 'CRON',
			title: 'Delete cron schedule',
			description:
				'Delete a cron schedule and its run history; an HTTP call in flight is aborted. To stop it firing for a while, pause_cron_schedule ' +
				'instead. Requires confirmation.',
			inputSchema: z.object({ name: cronName }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('cron:delete'),
		},
		async ({ name }, ctx) => {
			const remove = () => run(() => core.cron.remove(principal, name));
			if (era === 'assistant') return remove();
			if (era === 'legacy')
				return {
					isError: true,
					...text(`Deleting cron schedule "${name}" needs your confirmation, which this MCP client can't show. Delete it from the Yoal dashboard (Cron).`),
				};
			const key = `confirm_delete_cron_schedule:${name}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'delete_cron_schedule', name);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: cron schedule "${name}" was not deleted (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true)
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message: `Delete cron schedule "${name}"? It stops firing, and its run history is removed.`,
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'delete_cron_schedule', name),
				});
			return remove();
		},
	);
}
