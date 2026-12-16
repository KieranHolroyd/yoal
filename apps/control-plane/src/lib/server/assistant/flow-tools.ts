import * as z from 'zod';
import {
	FLOW_ID_PREFIX,
	flowStatuses,
	isTerminalFlow,
	type FlowRunView,
	type FlowStatus,
	type Principal
} from '@yoal/contracts';
import type { FlowListFilter } from '@yoal/core';
import { CANCEL_FLOW_TOOL, GET_FLOW_RUN_TOOL, LIST_FLOW_RUNS_TOOL } from './constants';
import type { AssistantTool } from './tools';

/**
 * Assistant tools over flow runs (D465, docs/FLOWS.md): durable multi-step changes such as a
 * database move or a node rollout. They answer "why is my database move stuck?" from the run
 * itself: the step it is in, the signal it waits for (`waiting_for`) and until when, the retry
 * backoff (`wake_at`), and the last few step-log entries.
 *
 * Assistant-only, not MCP tools: MCP clients read and cancel the same runs with `get_task` and
 * `cancel_task`. Every read and the cancel go through `core.flows`, which applies the run's org,
 * its read and cancel permissions, and keeps org-less platform runs to platform admins; a run the
 * caller may not read looks missing. `cancel_flow` always stops for a Confirm card.
 */

export { CANCEL_FLOW_TOOL, GET_FLOW_RUN_TOOL, LIST_FLOW_RUNS_TOOL } from './constants';

/** The slice of `core.flows` these tools use, so tests can pass a fake. */
export interface FlowToolDeps {
	get(principal: Principal, id: string, options: { steps?: boolean }): FlowRunView;
	list(principal: Principal, filter: FlowListFilter): FlowRunView[];
	latestFor(
		principal: Principal,
		subject: { kind: string; id: string },
		kind?: string
	): FlowRunView | null;
	cancel(principal: Principal, id: string): FlowRunView;
	/** Record the confirmed cancel in the audit log. */
	audit?(principal: Principal, id: string, ok: boolean, error?: string): void;
	now?(): number;
}

const runId = z
	.string()
	.trim()
	.startsWith(FLOW_ID_PREFIX, `A flow run id starts with ${FLOW_ID_PREFIX}.`)
	.max(100);
const subjectKind = z
	.string()
	.trim()
	.min(1)
	.max(40)
	.describe(
		'The kind of resource the run changes: "database" for a database move, "storage", "node".'
	);
const subjectId = z
	.string()
	.trim()
	.min(1)
	.max(200)
	.describe(
		'The resource id (for a database, the id from get_database or list_databases, not its name).'
	);
const flowKind = z
	.string()
	.trim()
	.min(1)
	.max(80)
	.describe('A flow kind such as "database.move" or "node.rollout".');

export const getFlowRunSchema = z
	.object({
		run_id: runId
			.optional()
			.describe(
				"The run id (flw_…): a database view's operationId, an id from list_flow_runs, or a /runs/<id> link."
			),
		subject_kind: subjectKind.optional(),
		subject_id: subjectId.optional(),
		kind: flowKind
			.optional()
			.describe('With a subject, only runs of this kind (e.g. "database.move").')
	})
	.refine((value) => Boolean(value.run_id) || Boolean(value.subject_kind && value.subject_id), {
		message: 'Give run_id, or subject_kind and subject_id.'
	});

const LIST_STATUSES = ['active', ...flowStatuses] as const;

export const listFlowRunsSchema = z.object({
	status: z
		.enum(LIST_STATUSES)
		.optional()
		.describe('"active" (queued, running or waiting) or one status. Default: every status.'),
	kind: flowKind.optional(),
	subject_kind: subjectKind.optional(),
	subject_id: subjectId.optional(),
	limit: z
		.number()
		.int()
		.min(1)
		.max(50)
		.optional()
		.describe('How many runs, newest first (default 20).')
});

export const cancelFlowSchema = z.object({
	run_id: runId.describe('The run to cancel (flw_…).')
});

const GET_DESCRIPTION = [
	'Explain one durable multi-step change (a flow run, id flw_…): a database move, a node rollout or another long-running change.',
	'Pass run_id (a database\'s operationId, or an id from list_flow_runs), or subject_kind + subject_id (for example "database" and the database id from get_database) to get that resource\'s newest run.',
	'Returns the status and current step, `waiting_for` (the signal the run is parked on, usually a node reporting a result such as backup-result or restore-result) with `wait_deadline` (when that wait times out), `wake_at` (when a step that threw is retried, with `attempt` failures so far), `deadline_at` for the whole run, `detail`, `error`, whether a cancel is pending, a plain-English `explanation`, and the last 5 step-log entries.',
	'Use it for "why is my database move stuck?" or "is the rollout still going?": a waiting run is not stuck until its wait_deadline passes, and a queued run with a future wake_at is backing off after an error.'
].join(' ');

const LIST_DESCRIPTION = [
	'List durable multi-step changes (flow runs) the user may see, newest first: database moves, node rollouts and similar.',
	'Filter by status ("active" for queued, running or waiting runs), kind, or subject (subject_kind + subject_id).',
	'Then call get_flow_run on one for its wait, retry and step log.'
].join(' ');

const CANCEL_DESCRIPTION = [
	'Cancel a durable multi-step change (flow run, flw_…) while it is still safe, for example a database move before its cut-over.',
	"A run past that point is refused with the reason, and then finishes or rolls back by itself. Needs the run's cancel permission (for a database move, database:update).",
	'The user confirms in the chat before it runs; read the run with get_flow_run first and say what cancelling will do.'
].join(' ');

/** "in 3m", "2h 5m ago": a short distance from now. */
export function distance(iso: string, now: number): string {
	const ms = Date.parse(iso) - now;
	const abs = Math.abs(ms);
	const minutes = Math.round(abs / 60_000);
	const text =
		abs < 60_000
			? `${Math.max(1, Math.round(abs / 1000))}s`
			: minutes < 60
				? `${minutes}m`
				: minutes < 48 * 60
					? `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`
					: `${Math.round(minutes / 1440)}d`;
	return ms >= 0 ? `in ${text}` : `${text} ago`;
}

/** One paragraph a person can read: what the run is doing, and why it may look stuck. */
export function explainFlowRun(run: FlowRunView, now: number): string {
	const signal = run.waitingFor ? run.waitingFor.replace(/[-_]/g, ' ') : null;
	const parts: string[] = [];
	switch (run.status) {
		case 'succeeded':
			parts.push(
				`It finished successfully${run.finishedAt ? ` ${distance(run.finishedAt, now)}` : ''}.`
			);
			break;
		case 'failed':
			parts.push(`It failed in step "${run.step}"${run.error ? `: ${run.error}` : '.'}`);
			break;
		case 'cancelled':
			parts.push(`It was cancelled in step "${run.step}".`);
			break;
		case 'waiting':
			parts.push(
				`It is parked in step "${run.step}", waiting for the "${run.waitingFor}" signal (${signal}), which usually comes from a node reporting back.`
			);
			if (run.waitDeadline) {
				parts.push(
					Date.parse(run.waitDeadline) <= now
						? `The wait deadline passed ${distance(run.waitDeadline, now)}; the engine times the step out on its next pass (every few seconds), so it is about to fail or take its timeout path.`
						: `If nothing arrives by ${run.waitDeadline} (${distance(run.waitDeadline, now)}), the step times out. Until then it is waiting, not stuck.`
				);
			} else parts.push('The wait has no deadline.');
			break;
		case 'queued':
			if (run.wakeAt && Date.parse(run.wakeAt) > now)
				parts.push(
					`Step "${run.step}" hit an error ${run.attempt} time${run.attempt === 1 ? '' : 's'} and is backing off; the next attempt is at ${run.wakeAt} (${distance(run.wakeAt, now)}).`
				);
			else parts.push(`It is queued to enter step "${run.step}" now.`);
			break;
		case 'running':
			parts.push(
				`Step "${run.step}" is running now${run.attempt ? ` (after ${run.attempt} failed attempt${run.attempt === 1 ? '' : 's'})` : ''}.`
			);
			break;
	}
	if (!isTerminalFlow(run.status)) {
		if (run.cancelRequested)
			parts.push('A cancel was requested; it takes effect when the current step allows it.');
		if (run.deadlineAt)
			parts.push(
				`The whole run must finish by ${run.deadlineAt} (${distance(run.deadlineAt, now)}).`
			);
	}
	if (run.detail && run.status !== 'failed') parts.push(`Latest detail: ${run.detail}`);
	return parts.join(' ');
}

/** The run as the model sees it: snake_case fields, an explanation and the last steps. */
export function flowRunForModel(run: FlowRunView, now: number): Record<string, unknown> {
	return {
		id: run.id,
		kind: run.kind,
		title: run.title,
		status: run.status,
		step: run.step,
		subject: run.subject,
		waiting_for: run.waitingFor,
		wait_deadline: run.waitDeadline,
		wake_at: run.wakeAt,
		deadline_at: run.deadlineAt,
		attempt: run.attempt,
		detail: run.detail,
		error: run.error,
		cancel_requested: run.cancelRequested,
		cancellable: run.cancellable,
		created_by: run.createdBy,
		created_at: run.createdAt,
		updated_at: run.updatedAt,
		finished_at: run.finishedAt,
		explanation: explainFlowRun(run, now),
		last_steps: (run.steps ?? []).slice(-5).map((entry) => ({
			at: entry.at,
			step: entry.step,
			event: entry.event,
			attempt: entry.attempt,
			detail: entry.detail
		})),
		url: `/runs/${run.id}`
	};
}

function failure(error: unknown): { ok: false; text: string } {
	const message = error instanceof Error ? error.message : String(error);
	const missing = (error as { status?: number })?.status === 404;
	return {
		ok: false,
		text: missing ? 'No such flow run, or the user may not see it.' : message.slice(0, 2_000)
	};
}

function json(value: unknown): string {
	return JSON.stringify(value, null, 2);
}

/** The three flow tools for one signed-in principal. */
export function flowTools(principal: Principal, deps: FlowToolDeps): AssistantTool[] {
	const now = () => deps.now?.() ?? Date.now();
	return [
		{
			name: GET_FLOW_RUN_TOOL,
			title: 'Explain a multi-step change',
			description: GET_DESCRIPTION,
			destructive: false,
			schema: getFlowRunSchema,
			run: async (args) => {
				const parsed = getFlowRunSchema.safeParse(args);
				if (!parsed.success)
					return {
						ok: false,
						text: `Invalid arguments for ${GET_FLOW_RUN_TOOL}: ${parsed.error.message}`
					};
				const input = parsed.data;
				try {
					let id = input.run_id;
					if (!id) {
						const latest = deps.latestFor(
							principal,
							{ kind: input.subject_kind!, id: input.subject_id! },
							input.kind
						);
						if (!latest)
							return {
								ok: true,
								text: `No flow run the user may see for ${input.subject_kind} ${input.subject_id}${input.kind ? ` of kind ${input.kind}` : ''}. Nothing durable is running or ran on it in the last 30 days.`
							};
						id = latest.id;
					}
					return {
						ok: true,
						text: json(flowRunForModel(deps.get(principal, id, { steps: true }), now()))
					};
				} catch (error) {
					return failure(error);
				}
			}
		},
		{
			name: LIST_FLOW_RUNS_TOOL,
			title: 'List multi-step changes',
			description: LIST_DESCRIPTION,
			destructive: false,
			schema: listFlowRunsSchema,
			run: async (args) => {
				const parsed = listFlowRunsSchema.safeParse(args);
				if (!parsed.success)
					return {
						ok: false,
						text: `Invalid arguments for ${LIST_FLOW_RUNS_TOOL}: ${parsed.error.message}`
					};
				const input = parsed.data;
				if (Boolean(input.subject_kind) !== Boolean(input.subject_id))
					return { ok: false, text: 'Give subject_kind and subject_id together.' };
				const limit = input.limit ?? 20;
				const active = input.status === 'active';
				try {
					const runs = deps
						.list(principal, {
							kind: input.kind,
							status: active ? undefined : (input.status as FlowStatus | undefined),
							subject:
								input.subject_kind && input.subject_id
									? { kind: input.subject_kind, id: input.subject_id }
									: undefined,
							// "active" is filtered here, so read past finished runs.
							limit: active ? 200 : limit
						})
						.filter((run) => !active || !isTerminalFlow(run.status))
						.slice(0, limit);
					const at = now();
					return {
						ok: true,
						text: json({
							runs: runs.map((run) => ({
								id: run.id,
								kind: run.kind,
								title: run.title,
								status: run.status,
								step: run.step,
								subject: run.subject,
								waiting_for: run.waitingFor,
								wake_at: run.wakeAt,
								error: run.error,
								updated_at: run.updatedAt,
								summary: explainFlowRun(run, at).split('. ')[0],
								url: `/runs/${run.id}`
							})),
							note:
								runs.length === 0
									? 'No flow runs match. Finished runs are kept 30 days.'
									: undefined
						})
					};
				} catch (error) {
					return failure(error);
				}
			}
		},
		{
			name: CANCEL_FLOW_TOOL,
			title: 'Cancel a multi-step change',
			description: CANCEL_DESCRIPTION,
			// Always a Confirm card (D465); also listed in CONFIRM_TOOLS.
			destructive: true,
			schema: cancelFlowSchema,
			run: async (args) => {
				const parsed = cancelFlowSchema.safeParse(args);
				if (!parsed.success)
					return {
						ok: false,
						text: `Invalid arguments for ${CANCEL_FLOW_TOOL}: ${parsed.error.message}`
					};
				const id = parsed.data.run_id;
				try {
					const run = deps.cancel(principal, id);
					deps.audit?.(principal, id, true);
					return {
						ok: true,
						text: json({
							cancelled: run.status === 'cancelled',
							run: flowRunForModel(run, now()),
							note:
								run.status === 'cancelled'
									? 'The run is cancelled; its compensation has run.'
									: 'The cancel is recorded; the run stops when the process holding it releases it.'
						})
					};
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					deps.audit?.(principal, id, false, message);
					return failure(error);
				}
			}
		}
	];
}
