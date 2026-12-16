import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { eventDeliveryStatuses, eventRuleCreateSchema, type EventRuleView } from '@yoal/contracts';
import { core } from '../core';
import {
	requires,
	requiresWith,
	text,
	run,
	declined,
	mintConfirmation,
	verifyConfirmation,
	type McpToolContext,
} from './registry';

/** Event notifications (docs/EVENTS.md, D122). */
export function registerEventTools({ tool, principal, era }: McpToolContext): void {
	// --- event notifications (docs/EVENTS.md, D122) ----
	const eventNote =
		'A rule publishes each matching event as a JSON message to a queue on a managed broker; a function consumes that queue ' +
		'like any other (wrangler `queues.consumers`, broker attached to the function project) and handles it in `queue()`. ' +
		'Storage messages use Cloudflare\'s R2 notification body ({ account, action, bucket, object: { key, size, eTag }, eventTime }); ' +
		'every other source sends { type, id, time, account, data }. Delivery is at least once.';

	tool(
		'list_event_rules',
		{
			title: 'List event rules',
			description:
				'List event notification rules: source, what each watches, target broker/queue, 24-hour delivery counts and the last error. ' +
				eventNote,
			inputSchema: z.object({}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('broker:read'),
		},
		async () => run(() => ({ rules: core.events.list(principal) })),
	);

	tool(
		'get_event_rule',
		{
			title: 'Get event rule',
			description: 'Get one event rule with its 20 most recent deliveries (status, attempts, error and message body).',
			inputSchema: z.object({ id: z.string().describe('Rule id (evr_…)') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('broker:read'),
		},
		async ({ id }) =>
			run(() => ({ rule: core.events.get(principal, id), deliveries: core.events.deliveries(principal, { ruleId: id, limit: 20 }) })),
	);

	tool(
		'create_event_rule',
		{
			title: 'Create event rule',
			description:
				'Publish a platform source\'s events to a queue. Sources and events: storage (object-create, object-delete; needs `storage` ' +
				'and `bucket`, optional key `prefix`/`suffix`), alerts (firing, resolved; optional `alertRule` id), deployments (created, ' +
				'promoted, failed; optional `project` slug), database-backups (completed, failed; optional `database`). Omit `events` for ' +
				'all of them. A storage rule restarts the storage instance once to switch on bucket notifications. ' +
				eventNote,
			inputSchema: eventRuleCreateSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requiresWith(['broker:update'], (args) => {
				switch (args.source) {
					case 'storage':
						return ['storage:read'];
					case 'alerts':
						return ['metrics:read'];
					case 'deployments':
						return ['deployment:read'];
					case 'database-backups':
						return ['database:read'];
					default:
						return [];
				}
			}),
		},
		async (input) =>
			run(() => {
				const rule = core.events.create(principal, input);
				const attached = core.brokers.get(principal, rule.broker).attachments.map((item) => item.projectSlug);
				return {
					rule,
					nextSteps: [
						attached.length > 0
							? `Consume it from a function attached to "${rule.broker}" (${attached.join(', ')}): add { "queue": "${rule.queue}" } to wrangler queues.consumers and redeploy.`
							: `Attach "${rule.broker}" to the consuming function with attach_broker, add { "queue": "${rule.queue}" } to its wrangler queues.consumers, and redeploy.`,
						`Check the path end to end with test_event_rule({ id: "${rule.id}" }), then list_event_deliveries.`,
						...(rule.source === 'storage' ? [`Storage "${rule.filter.storage}" restarts once to switch bucket notifications on.`] : []),
					],
				};
			}),
	);

	tool(
		'update_event_rule',
		{
			title: 'Update event rule',
			description:
				'Change an event rule: `events`, storage key `prefix`/`suffix` (null clears), target `queue`, `description`, or `enabled`. ' +
				'The source, its resource and the broker are fixed; delete and recreate the rule to change them. Merges: fields you leave out keep their values, but `events` replaces the whole event list.',
			inputSchema: z.object({
				id: z.string().describe('Rule id (evr_…)'),
				events: z.array(z.string()).max(8).optional(),
				prefix: z.string().max(1024).nullable().optional(),
				suffix: z.string().max(1024).nullable().optional(),
				queue: z.string().max(63).optional(),
				description: z.string().max(200).nullable().optional(),
				enabled: z.boolean().optional(),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('broker:update'),
		},
		async ({ id, ...patch }) => run(() => ({ rule: core.events.update(principal, id, patch) })),
	);

	tool(
		'test_event_rule',
		{
			title: 'Send test event',
			description:
				'Queue one synthetic event through a rule (data.test = true; storage tests use a key built from the prefix and suffix). ' +
				'Follow it with list_event_deliveries: pending until the broker node publishes it, then delivered.',
			inputSchema: z.object({ id: z.string().describe('Rule id (evr_…)') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('broker:update'),
		},
		async ({ id }) => run(() => ({ delivery: core.events.test(principal, id) })),
	);

	tool(
		'list_event_deliveries',
		{
			title: 'List event deliveries',
			description:
				'Recent event deliveries, newest first, with status (pending, delivered, failed), attempts, last error and the message body. ' +
				'A pending delivery is waiting for the broker\'s node; failed ones were not published within 24 hours. History is kept 7 days.',
			inputSchema: z.object({
				rule: z.string().optional().describe('Only this rule id'),
				status: z.enum(eventDeliveryStatuses).optional(),
				limit: z.number().int().min(1).max(200).default(50),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('broker:read'),
		},
		async ({ rule, status, limit }) =>
			run(() => ({
				deliveries: core.events.deliveries(principal, { ...(rule ? { ruleId: rule } : {}), ...(status ? { status } : {}), limit }),
			})),
	);

	tool(
		'delete_event_rule',
		{
			title: 'Delete event rule',
			description:
				'Delete an event rule. Its undelivered events are dropped; messages already in the queue stay. Requires confirmation.',
			inputSchema: z.object({ id: z.string().describe('Rule id (evr_…)') }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('broker:read', 'broker:update'),
		},
		async ({ id }, ctx) => {
			if (era === 'assistant')
				return run(() => {
					core.events.delete(principal, id);
					return { ok: true, id };
				});
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Deleting event rule ${id} needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to remove it in the Yoal dashboard, in the Triggers card on the consuming function's Bindings & triggers tab (${core.ctx.config.platformOrigin}/functions).`,
					),
				};
			const key = `confirm_delete_event_rule:${id}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'delete_event_rule', id);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: event rule ${id} was not deleted (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				let rule: EventRuleView;
				try {
					rule = core.events.get(principal, id);
				} catch (error) {
					return run(() => {
						throw error;
					});
				}
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message:
								`Delete the ${rule.source} event rule ${rule.id} (→ ${rule.broker}/${rule.queue})? ` +
								`${rule.deliveries.pending} undelivered events are dropped; messages already in the queue stay.`,
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'delete_event_rule', id),
				});
			}
			return run(() => {
				core.events.delete(principal, id);
				return { ok: true, id };
			});
		},
	);
}
