import * as z from 'zod';
import { functionRequestMethods, nodeTaskLimits } from '@yoal/contracts';
import { core } from '../core';
import { requires, run, type McpToolContext } from './registry';
import { describeNodeTask } from './helpers';

/** Functions: read, test request and scheduled run. */
export function registerFunctionTools({ tool, principal }: McpToolContext): void {
	tool(
		'get_function',
		{
			title: 'Get function',
			description:
				'Get a Functions project (D110): main module, compatibility date/flags, resolved bindings (names, not secret values), assets and run_worker_first, idle stop and the pinned workerd version. Returns `function: null` for a project that is not a function.',
			inputSchema: z.object({ project: z.string() }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('deployment:read'),
		},
		async ({ project }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				return { function: core.functions.view(principal, row) };
			}),
	);

	// Test requests and cron runs on the function's own host (D124, docs/FUNCTIONS.md §4.11).
	tool(
		'invoke_function',
		{
			title: 'Invoke function',
			description:
				'Send one real HTTP request to a function\'s live production host on its node, bypassing domains, Caddy and access rules ' +
				'(so private projects answer too). It runs the deployed code for real: a POST, PUT or DELETE has the same side effects as ' +
				'production traffic (database writes, outgoing calls, queue messages). Only send what the user asked for. Paths under ' +
				`/__yoal/ are refused; request bodies are at most ${nodeTaskLimits.requestBodyBytes / 1024 / 1024} MiB. The result is the ` +
				`response status, headers and body (cut at ${nodeTaskLimits.responseBodyBytes / 1024} KiB), durationMs and coldStart ` +
				`(true when the request woke an idle host). Waits up to ${nodeTaskLimits.waitMs / 1000} s, then returns a task id for get_node_task.`,
			inputSchema: z.object({
				project: z.string().describe('Function project slug'),
				method: z.enum(functionRequestMethods).default('GET'),
				path: z.string().max(4096).default('/').describe('Path and query, e.g. /api/users?limit=5'),
				headers: z.record(z.string(), z.string()).default({}).describe('Request headers (at most 50)'),
				body: z.string().max(nodeTaskLimits.requestBodyBytes).optional().describe('Request body; not for GET or HEAD'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('deployment:create'),
		},
		async ({ project, ...input }) =>
			run(async () => {
				const row = core.projects.requireRow(principal, project);
				return describeNodeTask(await core.nodeTasks.run(principal, core.nodeTasks.functionTask(principal, row, 'function.invoke', input)));
			}),
	);

	tool(
		'run_function_cron',
		{
			title: 'Run function cron now',
			description:
				'Run a function\'s scheduled() handler once now, as if one of its cron triggers fired; the handler sees `cron` as ' +
				'controller.cron. `cron` must be one of the triggers.crons of the active deployment (get_function lists them). It runs the ' +
				'production code for real, with its side effects. The result is the status, the handler\'s error if any, durationMs and coldStart.',
			inputSchema: z.object({
				project: z.string().describe('Function project slug'),
				cron: z.string().min(1).max(120).describe('One of the function\'s cron expressions, e.g. */5 * * * *'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('deployment:create'),
		},
		async ({ project, cron }) =>
			run(async () => {
				const row = core.projects.requireRow(principal, project);
				return describeNodeTask(await core.nodeTasks.run(principal, core.nodeTasks.functionTask(principal, row, 'function.scheduled', { cron })));
			}),
	);
}
