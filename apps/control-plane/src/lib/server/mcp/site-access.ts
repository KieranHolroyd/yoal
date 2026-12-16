import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { setAccessSchema, shareLinkCreateSchema } from '@yoal/contracts';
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

/** Site access: protection, share links and visitor sessions. */
export function registerSiteAccessTools({ tool, principal, era }: McpToolContext): void {
	// --- access -------------------------------------------------------------
	tool(
		'set_access',
		{
			title: 'Set access mode',
			description:
				'Set public/password/platform access for production or previews. Each scope has its own password: ' +
				'password mode needs `password` unless the scope already has one, and leaving password mode clears only that scope\'s. ' +
				'Changes one scope at a time; the other scope keeps its mode. Switching to public serves the scope to anyone with its URL.',
			inputSchema: setAccessSchema.extend({ project: z.string() }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, ...input }) => run(() => core.projects.setAccess(principal, project, input)),
	);

	tool(
		'create_share_link',
		{
			title: 'Create share link',
			description: 'Create a time- and usage-limited link to a protected deployment.',
			inputSchema: shareLinkCreateSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('shareLink:create'),
		},
		async ({ project, ...input }) =>
			run(() => core.access.createShareLink(principal, core.projects.requireRow(principal, project), input)),
	);

	tool(
		'list_share_links',
		{
			title: 'List share links',
			description: 'List share links for a project, including redemption counts.',
			inputSchema: z.object({ project: z.string() }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('shareLink:read'),
		},
		async ({ project }) =>
			run(() => ({
				shareLinks: core.access.listShareLinks(principal, core.projects.requireRow(principal, project)),
			})),
	);

	tool(
		'revoke_share_link',
		{
			title: 'Revoke share link',
			description: 'Revoke a share link and every session it created. Takes effect within seconds.',
			inputSchema: z.object({ project: z.string(), shareLinkId: z.string() }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('shareLink:revoke'),
		},
		async ({ project, shareLinkId }) =>
			run(async () => {
				await core.access.revokeShareLink(principal, core.projects.requireRow(principal, project), shareLinkId);
				return { ok: true, shareLinkId };
			}),
	);

	tool(
		'list_site_sessions',
		{
			title: 'List visitor sessions',
			description:
				'List live visitor sessions started from a project\'s share links (id, link, host, email, expiry). ' +
				'Password and platform sign-ins are stateless and not listed; sign_out_all_visitors ends those too.',
			inputSchema: z.object({ project: z.string() }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('shareLink:read'),
		},
		async ({ project }) =>
			run(() => ({ sessions: core.access.listSessions(principal, core.projects.requireRow(principal, project)) })),
	);

	tool(
		'revoke_site_session',
		{
			title: 'Revoke visitor session',
			description:
				'End one share-link visitor session (id red_… from list_site_sessions). The link keeps working. Takes effect within seconds.',
			inputSchema: z.object({ project: z.string(), sessionId: z.string() }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
			scopeChallenge: requires('shareLink:revoke'),
		},
		async ({ project, sessionId }) =>
			run(async () => {
				await core.access.revokeSession(principal, core.projects.requireRow(principal, project), sessionId);
				return { ok: true, sessionId };
			}),
	);

	tool(
		'sign_out_all_visitors',
		{
			title: 'Sign out all visitors',
			description:
				'Sign out every visitor of a protected project: password, platform and share-link sessions on production, ' +
				'previews and environments. Visitors must sign in again; share links keep working. Requires confirmation.',
			inputSchema: z.object({ project: z.string() }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
			scopeChallenge: requires('project:update'),
		},
		async ({ project }, ctx) => {
			const signOut = () =>
				run(async () => {
					const result = await core.access.signOutEveryone(principal, core.projects.requireRow(principal, project));
					return { ok: true, project, ...result };
				});
			if (era === 'assistant') return signOut();
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Signing out every visitor of "${project}" needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to do it from the project's Settings → Access card: ${core.ctx.config.platformOrigin}/projects/${encodeURIComponent(project)}?tab=settings`,
					),
				};
			const key = `confirm_sign_out_all_visitors:${project}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'sign_out_all_visitors', project);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: visitors of "${project}" stay signed in (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				try {
					core.projects.requireRow(principal, project);
				} catch (error) {
					return run(() => {
						throw error;
					});
				}
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message:
								`Sign out every visitor of "${project}"? Password, platform and share-link sessions end on every host ` +
								'within seconds, and visitors have to sign in again. Share links keep working.',
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'sign_out_all_visitors', project),
				});
			}
			return signOut();
		},
	);
}
