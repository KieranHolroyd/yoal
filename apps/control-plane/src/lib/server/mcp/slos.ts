import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { sloBurnAlertSchema, sloObjectInputSchema } from '@yoal/contracts';
import { NotFoundError } from '@yoal/core';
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

/** SLOs (HA-PLAN §4 W15). */
export function registerSloTools({ tool, principal, era }: McpToolContext): void {
	// --- SLOs (HA-PLAN §4 W15): offered only while SLO_OBJECTS is on ------------------------------
	const sloProject = z.string().describe('Project slug');

	tool(
		'list_slos',
		{
			feature: 'SLO_OBJECTS',
			title: 'List SLOs',
			description:
				'List a project\'s service level objectives: name, indicator (e.g. http_availability), target, window, burn alerts and ' +
				'enabled. Without `project`, the platform-wide overview of every project\'s SLOs with their current error budget ' +
				'(platform admins only).',
			inputSchema: z.object({ project: sloProject.optional() }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project }) =>
			run(async () => (project ? { project, slos: core.slos.list(principal, project) } : await core.slos.overview(principal))),
	);

	tool(
		'evaluate_slos',
		{
			feature: 'SLO_OBJECTS',
			title: 'Evaluate SLOs',
			description:
				'Evaluate one SLO (`id`) or every SLO in a project against telemetry over its window: the measured ratio, the error ' +
				'budget left and which burn alerts would fire. A window with no data is reported as such, not as healthy. Read-only.',
			inputSchema: z.object({ project: sloProject, id: z.string().min(1).optional().describe('SLO id (slo_…); omit for all') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project, id }) => run(async () => ({ project, evaluations: await core.slos.evaluate(principal, project, id) })),
	);

	tool(
		'set_slo',
		{
			feature: 'SLO_OBJECTS',
			title: 'Set SLO',
			description:
				'Create an SLO, or replace the one with the same name in the project. `target` is a ratio between 0 and 1 (0.999 = 99.9%), ' +
				'`windowSeconds` the rolling window (1 hour to 90 days). Burn alerts page at their severity when the budget burns faster ' +
				'than `burnRate` times the allowed rate over `windowSeconds` (and `shortWindowSeconds` when set).',
			inputSchema: z.object({
				project: sloProject,
				name: z.string().min(1).max(100),
				description: z.string().max(2_000).nullable().optional(),
				indicator: z.string().min(1).max(100).describe('The signal, e.g. http_availability, database_writable or mail_delivery'),
				target: z.number().gt(0).lt(1),
				windowSeconds: z.number().int().min(3_600).max(90 * 24 * 60 * 60),
				burnAlerts: z.array(sloBurnAlertSchema).max(8).optional(),
				enabled: z.boolean().optional(),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, ...input }) =>
			run(async () => {
				const raw = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
				return { project, slo: await core.slos.upsert(principal, project, sloObjectInputSchema.parse(raw)) };
			}),
	);

	tool(
		'delete_slo',
		{
			feature: 'SLO_OBJECTS',
			title: 'Delete SLO',
			description:
				'Delete an SLO and its burn alerts. To pause it instead, set_slo with enabled:false. Requires confirmation.',
			inputSchema: z.object({ project: sloProject, id: z.string().min(1).describe('SLO id (slo_…)') }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, id }, ctx) => {
			const remove = () =>
				run(() => {
					core.slos.remove(principal, project, id);
					return { ok: true, project, id };
				});
			if (era === 'assistant') return remove();
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Deleting SLO ${id} needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to delete it from the Yoal dashboard: ${core.ctx.config.platformOrigin}/alerts/slo`,
					),
				};
			const target = `${project}/${id}`;
			const key = `confirm_delete_slo:${target}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'delete_slo', target);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: SLO ${id} was not deleted (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				let name: string;
				try {
					const slo = core.slos.list(principal, project).find((entry) => entry.id === id);
					if (!slo) throw new NotFoundError('SLO');
					name = slo.name;
				} catch (error) {
					return run(() => {
						throw error;
					});
				}
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message: `Delete SLO "${name}" from ${project}? Its burn alerts stop; this cannot be undone.`,
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'delete_slo', target),
				});
			}
			return remove();
		},
	);
}
