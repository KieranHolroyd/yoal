import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
	jobCommandSchema,
	jobConcurrencyPolicies,
	jobCreateSchema,
	jobTimeoutSchema,
	jobUpdateSchema,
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
import { NODE_TASK_MAX_WAIT_SECONDS, describeJobRun } from './helpers';

/** Jobs (plan 09, docs/SCHEDULER.md §Jobs). */
export function registerJobTools({ tool, principal, era }: McpToolContext): void {
	// --- jobs (plan 09, docs/SCHEDULER.md §Jobs): cron and one-off commands on a process/container app ---

	const jobProject = z.string().describe('Process or container project slug');
	const jobName = z.string().min(1).max(40).describe('Job name, unique in the project');
	const jobWait = z
		.number()
		.int()
		.min(0)
		.max(NODE_TASK_MAX_WAIT_SECONDS)
		.default(20)
		.describe('Seconds to wait for the run to finish before returning it as queued/running');

	tool(
		'list_jobs',
		{
			feature: 'JOBS',
			title: 'List jobs',
			description:
				'The cron and manual jobs of a process or container project: command (argv), schedule (five-field UTC cron, null = manual only), ' +
				'timeout, concurrency policy, retries, enabled, next run and the last run.',
			inputSchema: z.object({ project: jobProject }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project }) => run(() => ({ jobs: core.jobs.list(principal, core.projects.requireRow(principal, project)) })),
	);

	tool(
		'create_job',
		{
			feature: 'JOBS',
			title: 'Create job',
			description:
				'Define a job on a process or container project. `command` is an argv array run in the app\'s sandbox against its current release ' +
				'(no shell: ["bun","scripts/tidy.ts","--days","30"], or ["sh","-c","…"] if you really need one). `schedule` is a five-field UTC ' +
				'cron (minute hour day month weekday; no names or macros; day-of-month AND day-of-week must both match), or null for a job you run ' +
				'by hand. concurrency: forbid (default; an overlapping run is recorded skipped), allow, or replace (cancels the running one). ' +
				'maxRetries retries a failed or timed-out run with backoff (30 s, 1 min, 2 min, …).',
			inputSchema: jobCreateSchema.extend({ project: jobProject }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, ...input }) => run(() => core.jobs.create(principal, core.projects.requireRow(principal, project), input)),
	);

	tool(
		'update_job',
		{
			feature: 'JOBS',
			title: 'Update job',
			description:
				'Change a job\'s command, schedule (null removes it; the job stays runnable by hand), timeoutSeconds, concurrency, maxRetries or enabled. Merges: only the fields you pass change; `command` replaces the whole argv array.',
			inputSchema: z.object({
				project: jobProject,
				job: jobName,
				command: jobCommandSchema.optional(),
				schedule: jobCreateSchema.shape.schedule.unwrap().nullable().optional(),
				timeoutSeconds: jobTimeoutSchema.optional(),
				concurrency: z.enum(jobConcurrencyPolicies).optional(),
				maxRetries: jobCreateSchema.shape.maxRetries.unwrap().optional(),
				enabled: z.boolean().optional(),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, job, ...input }) =>
			run(() => core.jobs.update(principal, core.projects.requireRow(principal, project), job, jobUpdateSchema.parse(input))),
	);

	tool(
		'pause_job',
		{
			feature: 'JOBS',
			title: 'Pause or resume job',
			description:
				'Pause a job\'s schedule (paused: true) or resume it (paused: false; it next fires at the first occurrence after now, missed ones are not replayed). ' +
				'A paused job keeps its history and can still be run with run_job.',
			inputSchema: z.object({ project: jobProject, job: jobName, paused: z.boolean().default(true) }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, job, paused }) =>
			run(() => core.jobs.setEnabled(principal, core.projects.requireRow(principal, project), job, !paused)),
	);

	tool(
		'run_job',
		{
			feature: 'JOBS',
			title: 'Run job now',
			description:
				'Run a job once now, whatever its schedule or pause state, on the project\'s node with the app\'s env, secrets and volumes. It runs production ' +
				'code for real. Waits up to waitSeconds for the exit and returns the run (status, exitCode, error) and its last output lines.',
			inputSchema: z.object({ project: jobProject, job: jobName, waitSeconds: jobWait }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('deployment:create'),
		},
		async ({ project, job, waitSeconds }) =>
			run(async () => {
				const row = core.projects.requireRow(principal, project);
				const started = core.jobs.run(principal, row, job);
				return describeJobRun(principal, row, await core.jobs.wait(principal, row, started.id, waitSeconds * 1000));
			}),
	);

	tool(
		'run_command',
		{
			feature: 'JOBS',
			title: 'Run one-off command',
			description:
				'Run one command once against the current release of a process or container app (a migration, a console script), in the app\'s sandbox ' +
				'with its env, secrets and volumes; it is not saved as a job. `command` is an argv array, never a shell string. It runs against production ' +
				'data for real. Waits up to waitSeconds and returns the run and its last output lines.',
			inputSchema: z.object({
				project: jobProject,
				command: jobCommandSchema,
				timeoutSeconds: jobTimeoutSchema.default(600),
				waitSeconds: jobWait,
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('deployment:create'),
		},
		async ({ project, command, timeoutSeconds, waitSeconds }) =>
			run(async () => {
				const row = core.projects.requireRow(principal, project);
				const started = core.jobs.runOneOff(principal, row, { command, timeoutSeconds });
				return describeJobRun(principal, row, await core.jobs.wait(principal, row, started.id, waitSeconds * 1000));
			}),
	);

	tool(
		'get_job_runs',
		{
			feature: 'JOBS',
			title: 'Get job runs',
			description:
				'Run history, newest first: one job\'s runs (job), only one-off commands (oneOff), or every run of the project. Each has trigger ' +
				'(schedule/manual/retry), attempt, status (queued/running/succeeded/failed/timeout/cancelled/skipped), exitCode, error and timings.',
			inputSchema: z.object({
				project: jobProject,
				job: jobName.optional(),
				oneOff: z.boolean().default(false),
				limit: z.number().int().min(1).max(200).default(20),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project, job, oneOff, limit }) =>
			run(() => ({ runs: core.jobs.runs(principal, core.projects.requireRow(principal, project), { ...(job ? { job } : {}), oneOff, limit }) })),
	);

	tool(
		'get_job_run',
		{
			feature: 'JOBS',
			title: 'Get job run',
			description:
				'One run with its last output lines (needs logs:read). waitSeconds holds the call until the run finishes, for a run that was still going.',
			inputSchema: z.object({
				project: jobProject,
				runId: z.string().regex(/^jr_[a-f0-9]{32}$/).describe('Run id (jr_…)'),
				waitSeconds: jobWait.default(0),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project, runId, waitSeconds }) =>
			run(async () => {
				const row = core.projects.requireRow(principal, project);
				return describeJobRun(principal, row, await core.jobs.wait(principal, row, runId, waitSeconds * 1000));
			}),
	);

	tool(
		'cancel_job_run',
		{
			feature: 'JOBS',
			title: 'Cancel job run',
			description: 'Cancel a queued run, or stop a running one (SIGTERM, then SIGKILL after 30 s; cancelRequested shows until the node confirms).',
			inputSchema: z.object({ project: jobProject, runId: z.string().regex(/^jr_[a-f0-9]{32}$/).describe('Run id (jr_…)') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('deployment:create'),
		},
		async ({ project, runId }) => run(() => core.jobs.cancelRun(principal, core.projects.requireRow(principal, project), runId)),
	);

	tool(
		'delete_job',
		{
			feature: 'JOBS',
			title: 'Delete job',
			description: 'Delete a job with its run history and output; a run in progress is stopped. To stop it firing for a while, pause_job instead. Requires confirmation.',
			inputSchema: z.object({ project: jobProject, job: jobName }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, job }, ctx) => {
			const target = `${project}/${job}`;
			const remove = () => run(() => core.jobs.remove(principal, core.projects.requireRow(principal, project), job));
			if (era === 'assistant') return remove();
			if (era === 'legacy')
				return {
					isError: true,
					...text(`Deleting job "${job}" needs your confirmation, which this MCP client can't show. Delete it from the Yoal dashboard (${project} → Jobs).`),
				};
			const key = `confirm_delete_job:${target}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'delete_job', target);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: job "${job}" was not deleted (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true)
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message: `Delete job "${job}" from ${project}? Its schedule, run history and output are removed; a run in progress is stopped.`,
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'delete_job', target),
				});
			return remove();
		},
	);
}
