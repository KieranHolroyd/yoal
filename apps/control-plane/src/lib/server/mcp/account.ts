import * as z from 'zod';
import { core } from '../core';
import { requires, run, type McpToolContext } from './registry';

/** Who am I, usage, quotas and the organisation list. */
export function registerAccountTools({ tool, principal }: McpToolContext): void {
	tool(
		'whoami',
		{
			title: 'Who am I',
			description: 'Show the authenticated user, MCP client and effective Yoal permissions.',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
		},
		async () =>
			run(() => ({
				userId: principal.userId,
				clientId: principal.clientId,
				orgId: principal.orgId,
				role: principal.role,
				permissions: [...principal.permissions].sort(),
				platform: core.ctx.config.platformOrigin,
			})),
	);

	tool(
		'list_organizations',
		{
			title: 'List organisations',
			description:
				'List every organisation on this install (read-only): status (active, suspended, deleting or purged), owners, a pending owner ' +
				'invitation, member, project, database and storage counts, the suspension reason, when a deleting one is purged and what ' +
				'its purge is waiting for. Requires a platform admin role. Creating, suspending, deleting and purging organisations are ' +
				'dashboard-only (docs/ORGANISATIONS.md).',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async () => run(() => ({ organizations: core.orgs.platformList(principal) })),
	);

	tool(
		'get_usage',
		{
			title: 'Get usage',
			description:
				'Show org usage (or one project with `project`): counts, actual database/storage bytes, ' +
				'30-day egress, builds and jobs today, and the percentage of each quota in use. Read-only.',
			inputSchema: z.object({
				project: z.string().optional().describe('Project slug; omit for the whole org'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project }) =>
			run(() => core.usage.view(principal, project ? { projectSlug: project } : {})),
	);

	tool(
		'get_quotas',
		{
			title: 'Get quotas',
			description:
				'Show the effective org quotas, or one project’s org base, overrides and effective limits ' +
				'with `project`. Read-only; only a platform admin can change quotas.',
			inputSchema: z.object({
				project: z.string().optional().describe('Project slug; omit for the org quota'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project }) =>
			run(() => core.usage.quotas(principal, project ? { projectSlug: project } : {})),
	);
}
