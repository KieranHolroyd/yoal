import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
	isTerminalOperation,
	isFlowId,
	flowTaskStatus,
	planStackInputSchema,
	applyStackInputSchema,
	getTaskInputSchema,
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
	type McpToolContext,
} from './registry';
import { flowResult, operationResult } from './helpers';

/** Blueprints (plan 11, docs/OPERATIONS.md §12). */
export function registerBlueprintTools({ tool, principal, era }: McpToolContext): void {
	// --- blueprints (plan 11, docs/OPERATIONS.md §12) -------------------------
	/** Operation status → the MCP task status `get_task` reports. */
	const taskStatus = (status: OperationView['status']) =>
		status === 'queued' || status === 'planning'
			? ('queued' as const)
			: status === 'planned'
				? ('input_required' as const)
				: status === 'applying'
					? ('running' as const)
					: status === 'succeeded'
						? ('succeeded' as const)
						: status === 'cancelled'
							? ('cancelled' as const)
							: status === 'expired'
								? ('expired' as const)
								: ('failed' as const);
	const stackNextSteps = (run: { operationId: string; status: OperationView['status'] }) =>
		isTerminalOperation(run.status) ? {} : { nextSteps: [`Still running. Call get_task with taskId "${run.operationId}" to follow it.`] };

	tool(
		'plan_stack',
		{
			title: 'Plan a blueprint',
			description:
				'Diff a Yoal blueprint (YAML or JSON, `apiVersion: yoal/v1`: projects, environments, domains, workload settings, databases, storage buckets, brokers and attachments) against live state. ' +
				'Changes nothing. Returns every resource step (create, update, noop) with field-level changes and a planHash to pass to apply_stack within an hour. ' +
				'Any problem (a missing permission or secret, an immutable field, a taken name) fails the plan with its resource path. Blueprints hold secret names, never values. Pruning is not available over MCP.',
			inputSchema: planStackInputSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
			feature: 'BLUEPRINTS',
		},
		async ({ blueprint }) =>
			run(async () => {
				const plan = await core.blueprints.plan(principal, { document: blueprint });
				const pending = plan.summary.create + plan.summary.update;
				return {
					...plan,
					nextSteps: pending
						? [`Show the user this plan, then call apply_stack with planHash "${plan.planHash}" (it asks them to confirm).`]
						: ['Everything is already up to date; there is nothing to apply.'],
				};
			}),
	);

	tool(
		'apply_stack',
		{
			title: 'Apply a blueprint plan',
			description:
				'Apply a plan from plan_stack by its planHash. The user confirms the exact plan; live state is re-read first and a plan whose state moved is refused (plan again). ' +
				'Steps run in order through the normal services; the first failure stops the run and later steps are skipped (nothing is rolled back). Plans that delete resources (prune) are refused here. Requires confirmation.',
			inputSchema: applyStackInputSchema,
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('project:update'),
			feature: 'BLUEPRINTS',
		},
		async ({ planHash }, ctx) => {
			const applyNow = () =>
				run(async () => {
					const result = await core.blueprints.applyAndWait(principal, { planHash }, 20_000);
					return { ...result, ...stackNextSteps(result) };
				});
			// The dashboard assistant gates destructive tools in the chat UI before they reach here.
			if (era === 'assistant') return applyNow();
			let plan: ReturnType<typeof core.blueprints.pendingPlan>;
			try {
				plan = core.blueprints.pendingPlan(principal, planHash);
			} catch (error) {
				return run(() => {
					throw error;
				});
			}
			if (!plan)
				return {
					isError: true,
					...text('There is no pending plan with that hash (plans last an hour, apply once, and belong to whoever made them). Call plan_stack again.'),
				};
			if (plan.prune && plan.summary.delete > 0)
				return {
					isError: true,
					...text('This plan deletes resources. Pruning is a human action: apply it from the Yoal dashboard (New → Blueprint) or with `yoal blueprint apply --prune`.'),
				};
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Applying blueprint "${plan.stack}" needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to apply it from the Yoal dashboard (${core.ctx.config.platformOrigin}/new/blueprint) or with \`yoal blueprint apply\`.`,
					),
				};
			const target = `stack:${plan.stack}:${planHash}`;
			const key = 'confirm_apply_stack';
			const schema = z.object({ confirm: z.boolean() });
			// Only an answer to a prompt we issued (signed requestState bound to this stack and plan) counts.
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'apply_stack', target);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: blueprint "${plan.stack}" was not applied (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm === true) return applyNow();
			const changing = plan.resources.filter((resource) => resource.action !== 'noop');
			const listed = changing.slice(0, 12).map((resource) => `${resource.action} ${resource.key}`);
			const message = [
				`Apply blueprint "${plan.stack}"? ${plan.summary.create} to create, ${plan.summary.update} to update.`,
				listed.length ? `${listed.join('; ')}${changing.length > listed.length ? `; and ${changing.length - listed.length} more` : ''}.` : '',
				'Steps stop at the first failure; nothing is rolled back.',
			]
				.filter(Boolean)
				.join(' ');
			return inputRequired({
				inputRequests: { [key]: inputRequired.elicit({ message, requestedSchema: schema }) },
				requestState: mintConfirmation(principal, 'apply_stack', target),
			});
		},
	);

	tool(
		'get_task',
		{
			title: 'Get a durable task',
			description:
				'Poll durable work by its taskId: a blueprint run started by apply_stack (taskId is the operation id), any other operation, or a multi-step change such as a database move (flw_…, its operationId). Returns its status, progress and, for blueprint runs and flows, every step.',
			inputSchema: getTaskInputSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ taskId }) =>
			run(() => {
				if (isFlowId(taskId)) {
					const flow = core.flows.get(principal, taskId, { steps: true });
					return {
						id: flow.id,
						tool: flow.kind,
						status: flowTaskStatus(flow.status),
						progress: null,
						result: flowResult(flow),
						error: flow.status === 'failed' ? (flow.error ?? 'The run failed.') : null,
						approval: { required: false, requestState: null, expiresAt: null },
						createdAt: flow.createdAt,
						updatedAt: flow.updatedAt,
						expiresAt: null,
					};
				}
				const operation = core.operations.get(principal, taskId);
				const result =
					operation.action === 'blueprint.apply' ? core.blueprints.applyView(principal, taskId) : operationResult(principal, operation);
				const failed = operation.status === 'failed' || operation.status === 'partial';
				return {
					id: operation.id,
					tool: operation.action === 'blueprint.apply' ? 'apply_stack' : operation.action,
					status: taskStatus(operation.status),
					progress: operation.total > 0 ? Math.round((operation.done / operation.total) * 100) : null,
					result,
					error: failed ? ('error' in result && result.error ? result.error : `The operation ${operation.status}.`) : null,
					approval: {
						required: operation.status === 'planned',
						requestState: null,
						expiresAt: operation.planExpiresAt,
					},
					createdAt: operation.createdAt,
					updatedAt: operation.finishedAt ?? operation.startedAt ?? operation.createdAt,
					expiresAt: operation.planExpiresAt,
				};
			}),
	);

	tool(
		'cancel_task',
		{
			title: 'Cancel a durable task',
			description:
				'Cancel durable work by its taskId: a mass operation (op_…) or a multi-step change (flw_…) while it is still safe, for example a database move before its cut-over. ' +
				'A change past that point is refused with the reason; it then finishes or rolls back by itself. Cancelling an already-cancelled task succeeds.',
			inputSchema: getTaskInputSchema,
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			// The run's own permission (e.g. database:update for a move) is checked in core.
			scopeChallenge: requires('project:read'),
		},
		async ({ taskId }) =>
			run(() =>
				isFlowId(taskId)
					? flowResult(core.flows.cancel(principal, taskId))
					: operationResult(principal, core.operations.cancel(principal, taskId)),
			),
	);
}
