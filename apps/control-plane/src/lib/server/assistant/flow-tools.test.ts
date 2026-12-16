import { describe, expect, test } from 'bun:test';
import type { FlowRunView, Principal } from '@yoal/contracts';
import { CONFIRM_TOOLS, needsConfirmation } from './confirm-policy';
import { ASSISTANT_ONLY_TOOLS } from './constants';
import {
	CANCEL_FLOW_TOOL,
	GET_FLOW_RUN_TOOL,
	LIST_FLOW_RUNS_TOOL,
	explainFlowRun,
	flowTools,
	type FlowToolDeps
} from './flow-tools';
import { CORE_TOOLS } from './tool-search';

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const principal = { userId: 'user_1', orgId: 'org_1' } as Principal;

function run(patch: Partial<FlowRunView> = {}): FlowRunView {
	return {
		id: 'flw_move',
		kind: 'database.move',
		title: 'Database move',
		status: 'waiting',
		step: 'dump',
		subject: { kind: 'database', id: 'db_1' },
		waitingFor: 'backup-result',
		waitDeadline: at(90 * 60_000),
		wakeAt: null,
		deadlineAt: null,
		orgId: 'org_1',
		attempt: 0,
		detail: 'Dumping on node-a.',
		error: null,
		result: null,
		cancelRequested: false,
		cancellable: true,
		createdBy: 'user_1',
		createdAt: at(-10 * 60_000),
		updatedAt: at(-5 * 60_000),
		finishedAt: null,
		steps: Array.from({ length: 7 }, (_, index) => ({
			seq: index + 1,
			step: index < 3 ? 'quiesce' : 'dump',
			attempt: 0,
			event: index === 6 ? ('wait' as const) : ('next' as const),
			detail: `entry ${index + 1}`,
			at: at(-10 * 60_000 + index * 1000)
		})),
		...patch
	};
}

class NotFound extends Error {
	readonly status = 404;
}

function fakeDeps(runs: FlowRunView[] = [run()]) {
	const calls: string[] = [];
	const audits: Array<{ id: string; ok: boolean; error?: string }> = [];
	const deps: FlowToolDeps = {
		get: (who, id) => {
			calls.push(`get:${who.userId}:${id}`);
			const found = runs.find((entry) => entry.id === id);
			if (!found) throw new NotFound('Operation not found');
			return found;
		},
		list: (_who, filter) => {
			calls.push(`list:${JSON.stringify(filter)}`);
			return runs.filter((entry) => !filter.status || entry.status === filter.status);
		},
		latestFor: (_who, subject, kind) => {
			calls.push(`latest:${subject.kind}:${subject.id}:${kind ?? ''}`);
			return (
				runs.find((entry) => entry.subject?.id === subject.id && (!kind || entry.kind === kind)) ??
				null
			);
		},
		cancel: (_who, id) => {
			if (id === 'flw_late')
				throw Object.assign(
					new Error('This database move cannot be cancelled while it is in step "cutover".'),
					{ status: 409 }
				);
			return run({
				id,
				status: 'cancelled',
				cancellable: false,
				waitingFor: null,
				waitDeadline: null,
				finishedAt: at(0)
			});
		},
		audit: (_who, id, ok, error) => audits.push({ id, ok, error }),
		now: () => NOW
	};
	const tools = flowTools(principal, deps);
	const tool = (name: string) => tools.find((entry) => entry.name === name)!;
	return { tools, tool, calls, audits };
}

describe('flow tools: catalogue and policy', () => {
	test('assistant-only, get_flow_run is a core tool and only cancel_flow asks for a click', () => {
		const { tools } = fakeDeps();
		expect(tools.map((entry) => entry.name)).toEqual([
			GET_FLOW_RUN_TOOL,
			LIST_FLOW_RUNS_TOOL,
			CANCEL_FLOW_TOOL
		]);
		for (const entry of tools) expect(ASSISTANT_ONLY_TOOLS.has(entry.name)).toBe(true);
		expect(CORE_TOOLS.has(GET_FLOW_RUN_TOOL)).toBe(true);
		expect(CONFIRM_TOOLS.has(CANCEL_FLOW_TOOL)).toBe(true);
		expect(needsConfirmation(CANCEL_FLOW_TOOL, undefined)).toBe(true);
		expect(tools.filter((entry) => entry.destructive).map((entry) => entry.name)).toEqual([
			CANCEL_FLOW_TOOL
		]);
	});

	test('the description teaches what a stuck move looks like', () => {
		const description = fakeDeps().tool(GET_FLOW_RUN_TOOL).description;
		expect(description).toContain('why is my database move stuck?');
		expect(description).toContain('waiting_for');
		expect(description).toContain('wake_at');
	});
});

describe('get_flow_run', () => {
	test('by id: the wait, its deadline, an explanation and the last five steps', async () => {
		const { tool, calls } = fakeDeps();
		const result = await tool(GET_FLOW_RUN_TOOL).run({ run_id: 'flw_move' });
		expect(result.ok).toBe(true);
		const body = JSON.parse(result.text);
		expect(body).toMatchObject({
			id: 'flw_move',
			status: 'waiting',
			step: 'dump',
			waiting_for: 'backup-result',
			wait_deadline: at(90 * 60_000),
			wake_at: null,
			cancel_requested: false,
			url: '/runs/flw_move'
		});
		expect(body.explanation).toContain('waiting for the "backup-result" signal');
		expect(body.explanation).toContain('in 1h 30m');
		expect(body.last_steps).toHaveLength(5);
		expect(body.last_steps.at(-1)).toMatchObject({ event: 'wait', detail: 'entry 7' });
		expect(calls).toEqual(['get:user_1:flw_move']);
	});

	test('by subject: the newest run of that resource', async () => {
		const { tool, calls } = fakeDeps();
		const result = await tool(GET_FLOW_RUN_TOOL).run({
			subject_kind: 'database',
			subject_id: 'db_1',
			kind: 'database.move'
		});
		expect(JSON.parse(result.text).id).toBe('flw_move');
		expect(calls).toEqual(['latest:database:db_1:database.move', 'get:user_1:flw_move']);

		const none = await tool(GET_FLOW_RUN_TOOL).run({
			subject_kind: 'database',
			subject_id: 'db_9'
		});
		expect(none.ok).toBe(true);
		expect(none.text).toContain('No flow run the user may see');
	});

	test('needs an id or a subject, and an unreadable run looks missing', async () => {
		const { tool } = fakeDeps();
		expect((await tool(GET_FLOW_RUN_TOOL).run({})).ok).toBe(false);
		expect((await tool(GET_FLOW_RUN_TOOL).run({ subject_kind: 'database' })).ok).toBe(false);
		expect((await tool(GET_FLOW_RUN_TOOL).run({ run_id: 'op_123' })).ok).toBe(false);
		const missing = await tool(GET_FLOW_RUN_TOOL).run({ run_id: 'flw_other_org' });
		expect(missing).toEqual({ ok: false, text: 'No such flow run, or the user may not see it.' });
	});
});

describe('list_flow_runs', () => {
	test('"active" leaves out finished runs', async () => {
		const { tool, calls } = fakeDeps([
			run(),
			run({ id: 'flw_done', status: 'succeeded', waitingFor: null, finishedAt: at(-60_000) })
		]);
		const body = JSON.parse((await tool(LIST_FLOW_RUNS_TOOL).run({ status: 'active' })).text);
		expect(body.runs.map((entry: { id: string }) => entry.id)).toEqual(['flw_move']);
		expect(JSON.parse(calls[0]!.slice('list:'.length))).toMatchObject({ limit: 200 });
		expect((await tool(LIST_FLOW_RUNS_TOOL).run({ subject_kind: 'database' })).ok).toBe(false);
	});
});

describe('cancel_flow', () => {
	test('cancels through core and audits', async () => {
		const { tool, audits } = fakeDeps();
		const result = await tool(CANCEL_FLOW_TOOL).run({ run_id: 'flw_move' });
		expect(result.ok).toBe(true);
		expect(JSON.parse(result.text)).toMatchObject({
			cancelled: true,
			run: { status: 'cancelled' }
		});
		expect(audits).toEqual([{ id: 'flw_move', ok: true, error: undefined }]);
	});

	test('a refusal reaches the model with its reason', async () => {
		const { tool, audits } = fakeDeps();
		const result = await tool(CANCEL_FLOW_TOOL).run({ run_id: 'flw_late' });
		expect(result.ok).toBe(false);
		expect(result.text).toContain('cutover');
		expect(audits[0]).toMatchObject({ id: 'flw_late', ok: false });
	});
});

describe('explainFlowRun', () => {
	test('a backing-off step, a passed wait deadline and a failure', () => {
		expect(
			explainFlowRun(
				run({
					status: 'queued',
					waitingFor: null,
					waitDeadline: null,
					wakeAt: at(40_000),
					attempt: 2
				}),
				NOW
			)
		).toContain('hit an error 2 times and is backing off');
		expect(explainFlowRun(run({ waitDeadline: at(-5 * 60_000) }), NOW)).toContain(
			'The wait deadline passed 5m ago'
		);
		expect(
			explainFlowRun(run({ status: 'failed', error: 'The restore failed.', waitingFor: null }), NOW)
		).toBe('It failed in step "dump": The restore failed.');
	});
});
