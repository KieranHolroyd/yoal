import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { environmentCreateSchema, environmentUpdateSchema, inlineFileSchema } from '@yoal/contracts';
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

/** Named environments. */
export function registerEnvironmentTools({ tool, principal, era }: McpToolContext): void {
	// --- environments -------------------------------------------------------
	tool(
		'list_environments',
		{
			title: 'List environments',
			description:
				'List a project\'s named environments (production is built in) with host, access mode and current deployment.',
			inputSchema: z.object({ project: z.string() }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project }) =>
			run(() => ({
				environments: core.environments.list(principal, core.projects.requireRow(principal, project)),
			})),
	);

	tool(
		'create_environment',
		{
			title: 'Create environment',
			description:
				'Create a named environment. It serves at <project>--<env>.<contentDomain>; access defaults to the project preview mode. Refused when the slug is taken in the project. Deploy into it with deploy_to_environment.',
			inputSchema: environmentCreateSchema.extend({ project: z.string() }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, ...input }) =>
			run(() => core.environments.create(principal, core.projects.requireRow(principal, project), input)),
	);

	tool(
		'update_environment',
		{
			title: 'Update environment',
			description:
				'Rename a named environment or change its access mode (public, password, platform, or a Yoal Access policy with `access` and ' +
				'`policyId`). `password` sets that environment\'s own password and is never returned. Production is refused: use update_project ' +
				'or set_access for it. Making an environment public serves it to anyone with its URL. Merges: only the fields you pass change; omitting `password` keeps the stored one.',
			inputSchema: environmentUpdateSchema.extend({
				project: z.string(),
				environment: z.string().describe('Environment slug from list_environments'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, environment, ...input }) =>
			run(() => core.environments.update(principal, core.projects.requireRow(principal, project), environment, input)),
	);

	tool(
		'delete_environment',
		{
			title: 'Delete environment',
			description:
				'Delete a named environment and its host. Refused for production and while the environment still has deployments ' +
				'(delete those in the dashboard first). Requires confirmation.',
			inputSchema: z.object({
				project: z.string(),
				environment: z.string().describe('Environment slug from list_environments'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, environment }, ctx) => {
			const target = `${project}/${environment}`;
			const remove = () =>
				run(() => {
					core.environments.remove(principal, core.projects.requireRow(principal, project), environment);
					return { ok: true, project, environment };
				});
			if (era === 'assistant') return remove();
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Deleting environment "${environment}" needs your confirmation, which this MCP client can't show. ` +
							`Delete it from the Yoal dashboard: ${core.ctx.config.platformOrigin}/projects/${project}`,
					),
				};
			const key = `confirm_delete_environment:${target}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'delete_environment', target);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: environment "${environment}" was not deleted (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				let host: string | undefined;
				try {
					const row = core.projects.requireRow(principal, project);
					host = core.environments.list(principal, row).find((entry) => entry.slug === environment)?.host;
				} catch (error) {
					return run(() => {
						throw error;
					});
				}
				if (!host)
					return { isError: true, ...text(`Environment "${environment}" was not found in ${project}; see list_environments.`) };
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message: `Delete environment "${environment}" of ${project} (${host})? Its host stops serving; this cannot be undone.`,
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'delete_environment', target),
				});
			}
			return remove();
		},
	);

	tool(
		'deploy_to_environment',
		{
			title: 'Deploy to an environment',
			description:
				'Deploy inline files or a finalized upload into a named environment. For a static site or function it moves only that environment\'s pointer and leaves production untouched. ' +
				'DESTRUCTIVE for process/container projects: they run a single workload, so the running app (production included) switches to this release whichever environment you name. Check the project runtime with get_project first. ' +
				'environment: "production" is allowed explicitly and replaces what production serves; rollback undoes it.',
			inputSchema: z.object({
				project: z.string(),
				environment: z.string().describe('Environment slug (production is allowed explicitly)'),
				files: z.array(inlineFileSchema).min(1).max(20000).optional(),
				uploadId: z.string().optional(),
				promote: z.boolean().default(true),
				message: z.string().max(500).optional(),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
			scopeChallenge: requires('deployment:create', 'project:read'),
		},
		async ({ project, environment, files, uploadId, promote, message }) =>
			run(async () => {
				if (!files && !uploadId) throw new Error('Provide `files` or an `uploadId`.');
				if (files && uploadId) throw new Error('Provide either `files` or `uploadId`, not both.');
				const row = core.projects.requireRow(principal, project);
				const view = files
					? await core.uploads.deployInline(principal, row, files, { promote, message, environment })
					: await core.uploads.finalize(principal, row, uploadId!, { promote, message, environment });
				return {
					...view,
					nextSteps: [`Environment: ${view.productionUrl}`, `Preview: ${view.previewUrl}`],
				};
			}),
	);
}
