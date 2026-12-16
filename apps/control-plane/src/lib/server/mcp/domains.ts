import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { domainCreateSchema, type DomainView } from '@yoal/contracts';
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

/** Custom domains (DESIGN §5, D31). */
export function registerDomainTools({ tool, principal, era }: McpToolContext): void {
	// --- custom domains (DESIGN §5, D31): a TXT record proves a hostname before TLS is issued ---
	const domainNextSteps = (domain: DomainView): string[] => {
		if (domain.status === 'active' || domain.status === 'verified')
			return [`https://${domain.hostname} serves ${domain.projectSlug}'s production deployment.`];
		const steps: string[] = [];
		if (domain.verification)
			steps.push(
				`Create a TXT record ${domain.verification.recordName} with value "${domain.verification.recordValue}" at the DNS provider.`,
			);
		steps.push(`Point ${domain.hostname} at the platform as check_domain describes, then call check_domain({ domain: "${domain.id}" }).`);
		if (domain.status === 'failed') steps.unshift(`Verification failed${domain.lastError ? `: ${domain.lastError}` : ''}.`);
		return steps;
	};

	tool(
		'list_domains',
		{
			title: 'List custom domains',
			description:
				'List custom domains, for one project or every project you can read: hostname, status (pending, verified, active or failed), ' +
				'the TXT record that proves it, the www redirect and the last check.',
			inputSchema: z.object({ project: z.string().optional().describe('Project slug; omit for every project') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('domain:read'),
		},
		async ({ project }) =>
			run(() => ({
				domains: core.domains.list(principal, project ? core.projects.requireRow(principal, project) : undefined),
			})),
	);

	tool(
		'add_domain',
		{
			title: 'Add custom domain',
			description:
				'Attach a hostname you own to a project\'s production deployment. It stays pending until DNS proves it: the result gives the ' +
				'TXT record to create and next steps; then call check_domain. `redirectWww` adds the www sibling and redirects one to the other. ' +
				'Once verified, TLS is issued on demand and the hostname serves the project\'s production deployment.',
			inputSchema: domainCreateSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('domain:create'),
		},
		async (input) =>
			run(async () => {
				const domain = await core.domains.create(principal, input);
				return { domain, nextSteps: domainNextSteps(domain) };
			}),
	);

	tool(
		'check_domain',
		{
			title: 'Check custom domain',
			description:
				'Re-read a domain\'s TXT and CNAME/A records now. Returns its status, what is still missing (`detail`) and the exact records to create.',
			inputSchema: z.object({ domain: z.string().describe('Domain id (dom_…) from list_domains') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
			scopeChallenge: requires('domain:read'),
		},
		async ({ domain }) =>
			run(async () => {
				const result = await core.domains.check(principal, domain);
				return { ...result, nextSteps: domainNextSteps(result.domain) };
			}),
	);

	tool(
		'remove_domain',
		{
			title: 'Remove custom domain',
			description:
				'Detach a custom domain from its project: the hostname is no longer routed to it and its verification is dropped, so adding it ' +
				'again needs a new TXT record. DNS records at your provider are untouched (records Yoal made through Cloudflare are removed). ' +
				'Requires confirmation.',
			inputSchema: z.object({ domain: z.string().describe('Domain id (dom_…) from list_domains') }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('domain:delete'),
		},
		async ({ domain: id }, ctx) => {
			const remove = () =>
				run(async () => {
					await core.domains.remove(principal, id);
					return { ok: true, id };
				});
			if (era === 'assistant') return remove();
			let domain: DomainView;
			try {
				domain = core.domains.get(principal, id);
			} catch (error) {
				return run(() => {
					throw error;
				});
			}
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Removing ${domain.hostname} needs your confirmation, which this MCP client can't show. ` +
							`Remove it from the Yoal dashboard: ${core.ctx.config.platformOrigin}/projects/${domain.projectSlug}`,
					),
				};
			const key = `confirm_remove_domain:${id}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'remove_domain', id);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: ${domain.hostname} was not removed (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true)
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message:
								`Remove ${domain.hostname}${domain.wwwHostname ? ` and ${domain.wwwHostname}` : ''} from ${domain.projectSlug}? ` +
								'It is no longer routed to the project, and adding it back needs DNS verification again.',
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'remove_domain', id),
				});
			return remove();
		},
	);
}
