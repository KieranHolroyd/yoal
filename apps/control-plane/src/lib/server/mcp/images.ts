import * as z from 'zod';
import { core } from '../core';
import { requires, run, type McpToolContext } from './registry';

/** Platform registry, read-only (docs/REGISTRY.md G2). */
export function registerImageTools({ tool, principal }: McpToolContext): void {
	// --- platform registry (docs/REGISTRY.md G2): read-only; push, delete and deploy stay elsewhere --
	tool(
		'list_images',
		{
			title: 'List registry images',
			description:
				"List the org's repositories in the platform container registry (<host>/<org>/<name>), with the last pushed tag, " +
				'digest and push time, sampled size, linked project and deploy-on-push target. Deploy one with set_workload ' +
				'using image "<host>/<repository>:<tag>"; the deploy pins its digest.',
			inputSchema: z.object({}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('image:pull'),
		},
		async () =>
			run(() => {
				const registry = core.registry.view(principal);
				return {
					host: registry.enabled ? registry.host : null,
					enabled: registry.enabled,
					repositories: registry.enabled ? core.registry.listRepositories(principal) : [],
				};
			}),
	);

	tool(
		'image_tags',
		{
			title: 'List image tags',
			description:
				'List the tags of one repository in the platform registry, each with its digest. Deployment pins (yoal-d-…) are hidden.',
			inputSchema: z.object({
				repository: z.string().min(3).max(255).describe('Repository as listed by list_images, e.g. acme/api'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('image:pull'),
		},
		async ({ repository }) => run(async () => ({ repository, tags: await core.registry.tags(principal, repository) })),
	);

	tool(
		'preview_image_retention',
		{
			title: 'Preview image retention',
			description:
				'Dry run of registry retention for one repository (D395, D396): every tag with whether the next prune would delete it and why ' +
				'(protected, newest, a keep rule, deployed, used by a workload, or older than keepDays), the policy in force and how many bytes would be freed. ' +
				'Deletes nothing. Changing the policy is a dashboard, REST and CLI action.',
			inputSchema: z.object({
				repository: z.string().min(3).max(255).describe('Repository as listed by list_images, e.g. acme/api'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('image:pull'),
		},
		async ({ repository }) => run(() => core.registry.retentionPreview(principal, repository)),
	);
}
