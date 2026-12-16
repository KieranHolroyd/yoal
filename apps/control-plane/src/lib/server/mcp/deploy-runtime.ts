import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { envScopeSchema, previewSettingsUpdateSchema, workloadEnvSchema, workloadSecretRefsSchema } from '@yoal/contracts';
import { core } from '../core';
import {
	declined,
	mintConfirmation,
	requires,
	run,
	text,
	verifyConfirmation,
	type McpToolContext,
} from './registry';

/** The part of a tool call's context a confirmation reads. */
type ConfirmContext = {
	mcpReq: { requestState(): unknown; inputResponses?: Parameters<typeof acceptedContent>[0] & Record<string, unknown> };
};

const projectInput = z.string().min(1).describe('Project slug');
const prNumberInput = z.number().int().min(1).describe('Pull request (or merge request) number, e.g. 42');
const hookInput = z.string().min(1).describe('Deploy hook id (dhk_…), from list_deploy_hooks');

/**
 * Pull request previews (D400–D409), deploy hooks (D383), per-environment variables (D384), the
 * health probe (D382) and the change preview before a promote (D380) over MCP (D354).
 *
 * Every tool calls the same core service the REST routes and dashboard use, so the permission checks
 * are the service's own. A hook's token is in the answer of create/rotate once and never again, the
 * same as a cron signing secret. Overrides set here are references only: a new secret value goes
 * through set_secret, so no value ever passes through this module.
 */
export function registerDeployRuntimeTools({ tool, principal, era }: McpToolContext): void {
	/**
	 * Ask a person before a destructive call (the delete_secret pattern): the assistant era acts at
	 * once, a legacy client is sent to the dashboard, a modern one gets an elicitation bound to `target`.
	 */
	async function confirmed(
		ctx: ConfirmContext,
		toolName: string,
		target: string,
		prompt: () => string,
		dashboard: string,
		act: () => Promise<unknown> | unknown,
	) {
		if (era === 'assistant') return run(act);
		if (era === 'legacy')
			return {
				isError: true,
				...text(`This needs your confirmation, which this MCP client can't show. Do it from the Yoal dashboard: ${dashboard}`),
			};
		const key = `confirm_${toolName}:${target}`;
		const schema = z.object({ confirm: z.boolean() });
		const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, toolName, target);
		const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
		const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
		if (responded && answer?.confirm !== true) {
			const cancelled = text(`Cancelled: nothing was changed (the user did not confirm).`);
			declined.add(cancelled);
			return cancelled;
		}
		if (answer?.confirm === true) return run(act);
		let message: string;
		try {
			message = prompt();
		} catch (error) {
			return run(() => {
				throw error;
			});
		}
		return inputRequired({
			inputRequests: { [key]: inputRequired.elicit({ message, requestedSchema: schema }) },
			requestState: mintConfirmation(principal, toolName, target),
		});
	}

	const dashboardUrl = (project: string, tab = '') => `${core.ctx.config.platformOrigin}/projects/${project}${tab}`;

	// ------------------------------------------------------------ pull request previews

	tool(
		'list_pull_request_previews',
		{
			title: 'List pull request previews',
			description:
				'List a project\'s pull request previews, newest activity first: number, title, state (queued, building, ready, failed, closed), ' +
				'preview URL, head commit and any branch databases. Closed previews stay as history unless `includeClosed` is false. Read-only.',
			inputSchema: z.object({ project: projectInput, includeClosed: z.boolean().optional().describe('Include closed previews (default true)') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project, includeClosed }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				return { project, previews: core.previews.list(principal, row, { includeClosed: includeClosed ?? true }) };
			}),
	);

	tool(
		'get_preview_settings',
		{
			title: 'Get preview settings',
			description:
				'Read a project\'s "Preview pull requests" settings: whether previews are on, watch paths, whether bot and fork pull requests are ' +
				'previewed, branch databases and their cap, and the idle stop for process previews. Read-only.',
			inputSchema: z.object({ project: projectInput }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project }) => run(() => core.previews.settings(principal, core.projects.requireRow(principal, project))),
	);

	tool(
		'set_preview_settings',
		{
			title: 'Set preview settings',
			description:
				'Change a project\'s pull request preview settings. MERGES: only the fields you pass change, the rest keep their value. ' +
				'Turning previews on makes every new pull request to the connected repository build and deploy a preview. ' +
				'`allowForks` lets pull requests from forks build (they still get no project secrets or branch databases); ' +
				'`branchDatabases` restores a copy of the project\'s databases for each preview, up to `maxBranchDatabases`.',
			inputSchema: z.object({ project: projectInput, ...previewSettingsUpdateSchema.shape }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, ...settings }) =>
			run(() => core.previews.updateSettings(principal, core.projects.requireRow(principal, project), settings)),
	);

	tool(
		'remove_pull_request_preview',
		{
			title: 'Remove pull request preview',
			description:
				'Tear down one pull request preview now: its environment or preview app, and any branch databases (dropped and purged). ' +
				'The pull request itself is untouched, and its next push builds the preview again. Requires confirmation.',
			inputSchema: z.object({ project: projectInput, number: prNumberInput }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, number }, ctx) =>
			confirmed(
				ctx,
				'remove_pull_request_preview',
				`${project}#${number}`,
				() => {
					const preview = core.previews.get(principal, core.projects.requireRow(principal, project), number);
					const databases = preview.databases.length;
					return (
						`Remove the preview of pull request #${number} of ${project}?` +
						(databases > 0 ? ` Its ${databases} branch database${databases === 1 ? '' : 's'} will be dropped and purged.` : '') +
						' The next push to the pull request builds it again.'
					);
				},
				dashboardUrl(project, '/pull-requests'),
				() => core.previews.remove(principal, core.projects.requireRow(principal, project), number),
			),
	);

	// ------------------------------------------------------------------- deploy hooks

	tool(
		'list_deploy_hooks',
		{
			title: 'List deploy hooks',
			description:
				'List a project\'s live deploy hooks: id, name, the ref a git project builds, the last four characters of the token, ' +
				'and when each was created, rotated and last called. Tokens are never shown again after create or rotate. Read-only.',
			inputSchema: z.object({ project: projectInput }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project }) =>
			run(() => ({ project, hooks: core.deployRuntime.listHooks(principal, core.projects.requireRow(principal, project)) })),
	);

	tool(
		'create_deploy_hook',
		{
			title: 'Create deploy hook',
			description:
				'Create a deploy hook: a secret URL that deploys the project when something POSTs to it (a CMS, a cron job, another CI). ' +
				'A git project queues a build of `ref` (or the source\'s branch, or `?ref=` on the call); any other project redeploys what production serves. ' +
				'The URL is in this answer ONCE: hand it to the user to store, never log or repeat it. At most 20 per project; calls are rate-limited.',
			inputSchema: z.object({
				project: projectInput,
				name: z.string().trim().min(1).max(60).describe('What calls it, e.g. "CMS publish"'),
				ref: z.string().trim().min(1).max(255).optional().describe('Git projects only: the ref to build when a call passes none'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('project:update', 'deployment:create'),
		},
		async ({ project, name, ref }) =>
			run(() => {
				const hook = core.deployRuntime.createHook(principal, core.projects.requireRow(principal, project), { name, ref });
				return { ...hook, nextSteps: ['Store the URL now: it is not shown again. rotate_deploy_hook issues a new one; revoke_deploy_hook stops it.'] };
			}),
	);

	tool(
		'rotate_deploy_hook',
		{
			title: 'Rotate deploy hook',
			description:
				'Give a deploy hook a new token. The old URL stops working at once, so whatever calls it must be updated. ' +
				'The new URL is in this answer ONCE.',
			inputSchema: z.object({ project: projectInput, hook: hookInput }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('project:update', 'deployment:create'),
		},
		async ({ project, hook }) =>
			run(() => core.deployRuntime.rotateHook(principal, core.projects.requireRow(principal, project), hook)),
	);

	tool(
		'revoke_deploy_hook',
		{
			title: 'Revoke deploy hook',
			description: 'Revoke a deploy hook: its URL answers 404 from now on. Cannot be undone; create a new hook instead. Requires confirmation.',
			inputSchema: z.object({ project: projectInput, hook: hookInput }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('project:update', 'deployment:create'),
		},
		async ({ project, hook }, ctx) =>
			confirmed(
				ctx,
				'revoke_deploy_hook',
				`${project}/${hook}`,
				() => {
					const found = core.deployRuntime.listHooks(principal, core.projects.requireRow(principal, project)).find((entry) => entry.id === hook);
					if (!found) throw new Error(`Project ${project} has no live deploy hook ${hook}; see list_deploy_hooks.`);
					return `Revoke deploy hook "${found.name}" of ${project}? Anything still calling it will get 404. This cannot be undone.`;
				},
				dashboardUrl(project, '/source'),
				() => {
					core.deployRuntime.revokeHook(principal, core.projects.requireRow(principal, project), hook);
					return { ok: true, project, hook };
				},
			),
	);

	// ---------------------------------------------------- per-environment variables

	tool(
		'get_environment_variables',
		{
			title: 'Get environment variables',
			description:
				'List the variable scopes of a process or container project: production (the base variables, see get_workload), previews, ' +
				'and each named environment, with each scope\'s overrides (plain values set, secret references set, names unset). ' +
				'Secret values are never returned. Read-only.',
			inputSchema: z.object({ project: projectInput }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project }) => run(() => ({ project, scopes: core.environments.scopes(principal, core.projects.requireRow(principal, project)) })),
	);

	tool(
		'set_environment_variables',
		{
			title: 'Set environment variables',
			description:
				'REPLACE one scope\'s variable overrides (`preview` or `env:<slug>`; production\'s base variables are set with set_workload). ' +
				'Read them with get_environment_variables first: fields left out become empty. `env` sets plain values, `secrets` sets secret ' +
				'references ({ name, version? }), `unset` removes a base name in this scope. Secret VALUES are not taken here: store one with ' +
				'set_secret under its own name, then reference it. A running app deployed to this scope restarts with the result.',
			inputSchema: z.object({
				project: projectInput,
				scope: envScopeSchema.describe('`preview` or `env:<environment slug>`'),
				env: workloadEnvSchema.optional().describe('Plain variables this scope sets'),
				secrets: workloadSecretRefsSchema.optional().describe('Secret references this scope sets'),
				unset: z.array(z.string()).max(256).optional().describe('Base variable names this scope removes'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, scope, env, secrets, unset }) =>
			run(async () => {
				const result = await core.environments.setOverrides(principal, core.projects.requireRow(principal, project), {
					scope,
					env: env ?? {},
					secrets: secrets ?? [],
					unset: unset ?? [],
					newSecrets: [],
				});
				return { project, scope, ...result };
			}),
	);

	// ------------------------------------------------------------- health + change preview

	tool(
		'test_health',
		{
			title: 'Test health check',
			description:
				'Call a process or container app\'s health path through its public route, as a visitor would, and report the HTTP status and latency. ' +
				'`path` defaults to the readiness path, then the health path, then `/`; `environment` picks a named environment. ' +
				'A protected environment answers with its sign-in, and the result says so. Never follows redirects; at most 10 probes a minute per project.',
			inputSchema: z.object({
				project: projectInput,
				path: z.string().optional().describe('Path to call, starting with /'),
				environment: z.string().optional().describe('Environment slug (default production)'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('deployment:read'),
		},
		async ({ project, path, environment }) =>
			run(() => core.deployRuntime.testHealth(principal, core.projects.requireRow(principal, project), { path, environment })),
	);

	tool(
		'preview_deployment_change',
		{
			title: 'Preview deployment change',
			description:
				'Before promote_deployment, rollback or deploy_to_environment: what pointing an environment (default production) at a deployment ' +
				'would change. Returns both sides (short id, commit, date), the commit range with a compare link when the forge is known, the runtime ' +
				'settings that differ, and the variable and secret NAMES added, changed or removed (never values). Read-only.',
			inputSchema: z.object({
				project: projectInput,
				deployment: z.string().min(1).describe('Deployment id or short id to move to'),
				environment: z.string().optional().describe('Environment slug (default production)'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('deployment:read'),
		},
		async ({ project, deployment, environment }) =>
			run(() => core.deployments.changePreview(principal, core.projects.requireRow(principal, project), deployment, environment)),
	);
}
