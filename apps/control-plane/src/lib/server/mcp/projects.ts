import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
	isFlowId,
	operationLimits,
	projectCreateSchema,
	projectUpdateSchema,
	type OperationView,
} from '@yoal/contracts';
import { core } from '../core';
import {
	requires,
	text,
	run,
	declined,
	mintConfirmation,
	verifyConfirmation,
	confirmationTarget,
	type McpToolContext,
} from './registry';
import { flowResult, operationResult } from './helpers';

/** Projects, app errors and mass actions (docs/OPERATIONS.md §6.3). */
export function registerProjectTools({ tool, principal, era }: McpToolContext): void {
	// --- projects -----------------------------------------------------------
	tool(
		'list_projects',
		{
			title: 'List projects',
			description: 'List projects you can access, with their production and preview URLs.',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async () => run(() => ({ projects: core.projects.list(principal) })),
	);

	tool(
		'get_project',
		{
			title: 'Get project',
			description: 'Get one project by slug, including access modes and deployment counts.',
			inputSchema: z.object({ project: z.string().describe('Project slug') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project }) =>
			run(async () => {
				const view = await core.projects.get(principal, project);
				const row = core.projects.requireRow(principal, project);
				return {
					...view,
					deployments: core.deployments.list(principal, row, { limit: 10 }),
				};
			}),
	);

	tool(
		'list_app_errors',
		{
			title: 'List app errors',
			description:
				'List app errors (Sentry-compatible exceptions) for one project, newest first. Filter by unresolved/resolved/ignored, environment, release, time range or a text query.',
			inputSchema: z.object({
				project: z.string().describe('Project slug'),
				status: z.enum(['unresolved', 'resolved', 'ignored', 'all']).optional().describe('Default unresolved'),
				environment: z.string().max(40).optional(),
				release: z.string().max(200).optional(),
				range: z.enum(['24h', '7d', '30d', 'all']).optional().describe('Default all'),
				q: z.string().max(200).optional().describe('Search the type, message, culprit or issue id'),
				limit: z.number().int().min(1).max(100).optional().describe('Default 50'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project, ...query }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				return core.appErrors.list(principal, row, {
					status: query.status ?? 'unresolved',
					...(query.environment ? { environment: query.environment } : {}),
					...(query.release ? { release: query.release } : {}),
					...(query.range ? { range: query.range } : {}),
					...(query.q ? { q: query.q } : {}),
					...(query.limit ? { limit: query.limit } : {}),
				});
			}),
	);

	tool(
		'get_app_error',
		{
			title: 'Get app error',
			description:
				'Get one app-error issue with its newest stored events and stack traces, plus 24-hour and 14-day counts.',
			inputSchema: z.object({
				project: z.string().describe('Project slug'),
				issue: z.string().describe('Issue id (aei_…)'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project, issue }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				return core.appErrors.get(principal, row, issue);
			}),
	);

	tool(
		'update_app_errors',
		{
			title: 'Update app errors',
			description: 'Resolve, ignore or reopen one or more app-error issues.',
			inputSchema: z.object({
				project: z.string().describe('Project slug'),
				ids: z.array(z.string()).min(1).max(500).describe('Issue ids (aei_…)'),
				status: z.enum(['unresolved', 'resolved', 'ignored']),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, ids, status }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				return { updated: core.appErrors.setStatus(principal, row, { ids, status }) };
			}),
	);

	tool(
		'create_project',
		{
			title: 'Create project',
			description: 'Create a project. Slugs are globally unique; collisions return suggestions.',
			inputSchema: projectCreateSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('project:create'),
		},
		async (input) => run(() => core.projects.create(principal, input)),
	);

	tool(
		'update_project',
		{
			title: 'Update project',
			description:
				'Rename, re-place or change access modes for a project. Merges: only the fields you pass change. Switching production to public serves it to anyone; passwords are set with set_access.',
			inputSchema: projectUpdateSchema.extend({ project: z.string(), slug: z.string().optional() }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, ...input }) => run(() => core.projects.update(principal, project, input)),
	);

	tool(
		'delete_project',
		{
			title: 'Delete project',
			description:
				'Soft-delete a project (stops serving immediately; restorable for the trash period, 7 days by default). Requires confirmation.',
			inputSchema: z.object({ project: z.string().describe('Project slug') }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('project:delete'),
		},
		async ({ project }, ctx) => {
			// The dashboard assistant gates destructive tools in the chat UI before they reach here.
			if (era === 'assistant')
				return run(async () => {
					await core.projects.softDelete(principal, project);
					return {
						ok: true,
						project,
						restorable: true,
						restoreBefore: new Date(Date.now() + core.policies.trashMs()).toISOString(),
					};
				});
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Deleting "${project}" needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to delete it from the Yoal dashboard (Projects → ${project} → Delete).`,
					),
				};
			const key = `confirm_delete:${project}`;
			const schema = z.object({ confirm: z.boolean() });
			// Only an answer to a prompt we issued (signed requestState bound to this target) counts.
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'delete_project', project);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: "${project}" was not deleted (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message: `Delete project "${project}"? It stops serving immediately and can be restored for ${core.policies.get().trashDays} days.`,
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'delete_project', project),
				});
			}
			return run(async () => {
				await core.projects.softDelete(principal, project);
				return {
					ok: true,
					project,
					restorable: true,
					restoreBefore: new Date(Date.now() + core.policies.trashMs()).toISOString(),
				};
			});
		},
	);
	const projectListSchema = z
		.array(z.string().min(1))
		.min(1)
		.max(operationLimits.mcpTargets)
		.describe(`Project slugs (at most ${operationLimits.mcpTargets})`);

	tool(
		'delete_projects',
		{
			title: 'Delete several projects',
			description:
				`Soft-delete up to ${operationLimits.mcpTargets} projects at once (each stops serving immediately; restorable with restore_projects for the trash period, 7 days by default). ` +
				'The user confirms the exact list. Prefer this over repeated delete_project calls.',
			inputSchema: z.object({ projects: projectListSchema }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('project:delete'),
		},
		async ({ projects }, ctx) => {
			const wanted = [...new Set(projects.map((slug) => slug.trim()))].sort();
			if (era === 'assistant')
				return run(async () => {
					const created = core.operations.create(principal, {
						action: 'project.delete',
						targets: wanted,
						stage: 'apply'
					});
					const done = await core.operations.wait(principal, created.id, 20_000);
					return {
						...operationResult(principal, done),
						restoreBefore: new Date(Date.now() + core.policies.trashMs()).toISOString()
					};
				});
			if (era === 'legacy') {
				const link = `${core.ctx.config.platformOrigin}/projects?select=${encodeURIComponent(wanted.join(','))}`;
				return {
					isError: true,
					...text(
						`Deleting ${wanted.length} projects needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to delete them from the Yoal dashboard: ${link}`,
					),
				};
			}
			const key = 'confirm_delete_projects';
			const schema = z.object({ confirm: z.boolean() });
			// The prompt is bound to a planned operation: the confirmed list can't change afterwards.
			const state = ctx.mcpReq.requestState();
			const target = confirmationTarget(state);
			const prompted =
				target?.startsWith('op:') && verifyConfirmation(state, principal, 'delete_projects', target) ? target.slice(3) : undefined;
			if (prompted) {
				let planned: OperationView;
				try {
					planned = core.operations.get(principal, prompted);
				} catch {
					return { isError: true, ...text('That confirmation no longer matches an operation. Call delete_projects again.') };
				}
				const same = [...(planned.params.targets ?? [])].sort().join('\n') === wanted.join('\n');
				if (!same) return { isError: true, ...text('The project list changed after the user was asked. Call delete_projects again.') };
				const answer = acceptedContent(ctx.mcpReq.inputResponses, key, schema);
				if (ctx.mcpReq.inputResponses?.[key] !== undefined && answer?.confirm !== true) {
					core.operations.cancel(principal, planned.id);
					const cancelled = text(`Cancelled: none of the ${wanted.length} projects were deleted (the user did not confirm).`);
					declined.add(cancelled);
					return cancelled;
				}
				if (answer?.confirm === true)
					return run(async () => {
						core.operations.apply(principal, planned.id);
						const done = await core.operations.wait(principal, planned.id, 20_000);
						return {
							...operationResult(principal, done),
							restoreBefore: new Date(Date.now() + core.policies.trashMs()).toISOString(),
						};
					});
			}
			// The prompt itself must be returned as-is (not through `run`, which serialises results).
			let plan: OperationView;
			try {
				const created = core.operations.create(principal, { action: 'project.delete', targets: wanted });
				plan = await core.operations.wait(principal, created.id, 10_000);
			} catch (error) {
				return run(() => {
					throw error;
				});
			}
			if (plan.status !== 'planned')
				return run(() => ({ operationId: plan.id, status: plan.status, nextSteps: ['Planning did not finish; try again.'] }));
			const items = core.operations.items(principal, plan.id, { limit: 200 }).items;
			const ok = items.filter((item) => item.verdict === 'ok');
			if (ok.length === 0) {
				core.operations.cancel(principal, plan.id);
				return run(() => ({
					deleted: [],
					skipped: items.map((item) => ({ project: item.label, reason: item.reason })),
					message: 'Nothing to delete.',
				}));
			}
			const live = ok.filter((item) => item.flags.includes('live')).map((item) => item.label);
			const skipped = items.filter((item) => item.verdict !== 'ok');
			const message = [
				`Delete ${ok.length} project${ok.length === 1 ? '' : 's'}: ${ok.map((item) => item.label).join(', ')}?`,
				live.length ? `${live.length} ${live.length === 1 ? 'is' : 'are'} serving production: ${live.join(', ')}.` : '',
				skipped.length ? `Skipped: ${skipped.map((item) => `${item.label} (${item.reason})`).join(', ')}.` : '',
				`They stop serving immediately and can be restored for ${core.policies.get().trashDays} days.`,
			]
				.filter(Boolean)
				.join(' ');
			return inputRequired({
				inputRequests: { [key]: inputRequired.elicit({ message, requestedSchema: schema }) },
				requestState: mintConfirmation(principal, 'delete_projects', `op:${plan.id}`),
			});
		},
	);

	tool(
		'restore_projects',
		{
			title: 'Restore projects from the trash',
			description: `Restore up to ${operationLimits.mcpTargets} soft-deleted projects; production comes straight back.`,
			inputSchema: z.object({ projects: projectListSchema }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ projects }) =>
			run(async () => {
				const created = core.operations.create(principal, { action: 'project.restore', targets: projects, stage: 'apply' });
				return operationResult(principal, await core.operations.wait(principal, created.id, 20_000));
			}),
	);

	tool(
		'get_operation',
		{
			title: 'Get a mass operation',
			description:
				'Status, progress and per-item results of a bulk operation (e.g. one started by delete_projects), or the status and step log of a multi-step change such as a database move (a flow, id flw_…).',
			inputSchema: z.object({ id: z.string().describe('Operation id (op_… or flw_…)') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ id }) =>
			run(() => {
				if (isFlowId(id)) return flowResult(core.flows.get(principal, id, { steps: true }));
				const operation = core.operations.get(principal, id);
				return { ...operationResult(principal, operation), progress: { done: operation.done, total: operation.total, phase: operation.phase } };
			}),
	);
}
