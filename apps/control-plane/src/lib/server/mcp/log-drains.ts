import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
	logDrainFormats,
	logDrainKinds,
	logDrainLevels,
	logDrainSources,
	type LogDrainView,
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

/** Log drains (DESIGN §8). */
export function registerLogDrainTools({ tool, principal, era }: McpToolContext): void {
	// --- log drains (DESIGN §8; private-network drains and edits are dashboard/REST/CLI only) ----
	const drainSummary = (drain: LogDrainView) =>
		`${drain.kind === 'otlp' ? 'OTLP' : 'webhook'} drain "${drain.name}" → ${drain.url} (${drain.project ? `project ${drain.project}` : 'every project in the org'})`;

	tool(
		'list_log_drains',
		{
			title: 'List log drains',
			description:
				'Log drains forward the org\'s log lines (build, runtime, system, managed services) to a webhook or an OTLP receiver. ' +
				'Shows each drain\'s target (query-string values masked), filters, status (healthy, failing, pending, disabled) and delivery ' +
				'counters, including dropped (dead-letter) lines and the last error. Header values and signing secrets are never shown.',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('logs:read'),
		},
		async () => run(() => ({ drains: core.logDrains.list(principal), canEdit: core.logDrains.canEdit(principal) })),
	);

	tool(
		'create_log_drain',
		{
			title: 'Create log drain',
			description:
				'Forward log lines to an external HTTPS endpoint from now on (earlier lines are not sent). `webhook` POSTs NDJSON ' +
				'(or a JSON array) signed with X-Yoal-Signature; `otlp` POSTs OTLP/HTTP JSON to <url>/v1/logs (Grafana, Datadog, ' +
				'Honeycomb, an OpenTelemetry Collector…). Put an API key in `headers`; values are stored sealed and never shown again. ' +
				'Org owners and admins only; at most 10 per org. The webhook signing secret is in the answer once: hand it to the user.',
			inputSchema: z.object({
				name: z.string().min(1).max(64),
				kind: z.enum(logDrainKinds),
				url: z.string().min(1).max(2048).describe('https:// receiver URL'),
				format: z.enum(logDrainFormats).optional().describe('Webhook only: ndjson (default) or json'),
				project: z.string().optional().describe('Only this project (slug); omit for every project and managed services'),
				sources: z.array(z.enum(logDrainSources)).max(4).default([]).describe('Empty forwards every source'),
				minLevel: z.enum(logDrainLevels).optional().describe('Forward this level and above'),
				headers: z.record(z.string(), z.string()).optional().describe('Sent with every request, e.g. { "Authorization": "Bearer …" }'),
				enabled: z.boolean().default(true),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('logs:read'),
		},
		// The dashboard assistant asks for a click before this runs (CONFIRM_TOOLS): a drain copies logs out of Yoal.
		async (input) =>
			run(() => {
				const result = core.logDrains.create(principal, input);
				return {
					...result,
					nextSteps: [
						`Check the receiver with test_log_drain({ id: "${result.drain.id}" }).`,
						...(result.signingSecret
							? [`Give the user the signing secret now; it is not shown again. Verify X-Yoal-Signature as HMAC-SHA256(secret, "<t>.<body>").`]
							: []),
					],
				};
			}),
	);

	tool(
		'test_log_drain',
		{
			title: 'Test log drain',
			description:
				'Send one test line to a drain now and report what the receiver answered. Delivery counters and cursors are left alone.',
			inputSchema: z.object({ id: z.string().describe('Drain id (ldr_…)') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('logs:read'),
		},
		async ({ id }) => run(async () => ({ result: await core.logDrains.test(principal, id) })),
	);

	tool(
		'delete_log_drain',
		{
			title: 'Delete log drain',
			description:
				'Delete a log drain: forwarding stops at once. Lines already sent stay with the receiver. To pause it instead, ' +
				'disable it in the dashboard (Settings → Logs → Forwarding) or with `yoal log-drain update --disable`. Requires confirmation.',
			inputSchema: z.object({ id: z.string().describe('Drain id (ldr_…)') }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('logs:read'),
		},
		async ({ id }, ctx) => {
			const remove = () =>
				run(() => {
					core.logDrains.delete(principal, id);
					return { ok: true, id };
				});
			if (era === 'assistant') return remove();
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Deleting log drain ${id} needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to delete it from the Yoal dashboard: ${core.ctx.config.platformOrigin}/settings/log-drains`,
					),
				};
			const key = `confirm_delete_log_drain:${id}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'delete_log_drain', id);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: log drain ${id} was not deleted (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				let drain: LogDrainView;
				try {
					drain = core.logDrains.get(principal, id);
				} catch (error) {
					return run(() => {
						throw error;
					});
				}
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message: `Delete the ${drainSummary(drain)}? Forwarding stops at once; this cannot be undone.`,
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'delete_log_drain', id),
				});
			}
			return remove();
		},
	);
}
