import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeLogBatchSchema, type DesiredState, type RuntimeLogBatch } from '@yoal/contracts';
import type { HelperApi, HelperLogEntry, LogReadOptions } from './helper-client.ts';
import { WorkloadLogDrain } from './log-drain.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-log-drain-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A journal per unit; with no cursor the helper answers with the last page, like journalctl -n. */
function fakeJournal() {
	const units = new Map<string, HelperLogEntry[]>();
	const helper = {
		async logs(id: string, options: LogReadOptions = {}) {
			const entries = units.get(id) ?? [];
			const start = options.cursor ? entries.findIndex((e) => e.cursor === options.cursor) + 1 : Math.max(0, entries.length - 200);
			const page = entries.slice(start, start + (options.lines ?? 200));
			return { entries: page, nextCursor: page.at(-1)?.cursor ?? options.cursor ?? entries.at(-1)?.cursor ?? null };
		},
	} as unknown as HelperApi;
	const write = (id: string, message: string) => {
		const list = units.get(id) ?? [];
		list.push({ cursor: `${id}:${list.length}`, ts: 1_000 + list.length * 5_000, priority: 6, message });
		units.set(id, list);
	};
	return { helper, write };
}

function drainWith(helper: HelperApi, statePath: string, posted: RuntimeLogBatch[]) {
	return new WorkloadLogDrain({
		helper,
		controlUrl: 'http://control.test',
		nodeToken: 'node-token',
		statePath,
		fetch: (async (_url: string, init?: RequestInit) => {
			posted.push(JSON.parse(String(init?.body)) as RuntimeLogBatch);
			return Response.json({ ok: true });
		}) as unknown as typeof fetch,
	});
}

function state(ids: string[]): DesiredState {
	return {
		workloads: ids.map((id) => ({ id, projectSlug: id, status: 'running' })),
	} as unknown as DesiredState;
}

const messages = (posted: RuntimeLogBatch[]) => posted.flatMap((batch) => batch.lines.map((line) => line.message));

describe('workload log drain cursors', () => {
	test('a restarted agent resumes after its last line instead of re-sending the last page', async () => {
		const { helper, write } = fakeJournal();
		const statePath = join(dir, 'restart.json');
		write('ais_tts', 'Started yoal-workload-ais_tts.service');
		write('ais_tts', 'listening on :8000');

		const first: RuntimeLogBatch[] = [];
		expect(await drainWith(helper, statePath, first).drain(state(['ais_tts']))).toBe(2);
		expect(JSON.parse(readFileSync(statePath, 'utf8')).cursors).toEqual([['ais_tts', 'ais_tts:1']]);

		write('ais_tts', 'Stopping yoal-workload-ais_tts.service');
		const second: RuntimeLogBatch[] = [];
		expect(await drainWith(helper, statePath, second).drain(state(['ais_tts']))).toBe(1);
		expect(messages(second)).toEqual(['Stopping yoal-workload-ais_tts.service']);
	});

	test('a workload that leaves and comes back (an idle AI server woken) is not shipped twice', async () => {
		const { helper, write } = fakeJournal();
		const posted: RuntimeLogBatch[] = [];
		const drain = drainWith(helper, join(dir, 'wake.json'), posted);
		write('ais_nsfw', 'first run');
		await drain.drain(state(['ais_nsfw']));
		// Scaled to zero: absent from desired state for a while.
		await drain.drain(state([]));
		expect(drain.cursorFor('ais_nsfw')).toBe('ais_nsfw:0');
		write('ais_nsfw', 'second run');
		await drain.drain(state(['ais_nsfw']));
		expect(messages(posted)).toEqual(['first run', 'second run']);
	});

	test('an unreadable cursor file starts from the last page', async () => {
		const { helper, write } = fakeJournal();
		const statePath = join(dir, 'torn.json');
		writeFileSync(statePath, '{"version":1,"cursors":[[');
		write('ais_x', 'line');
		const posted: RuntimeLogBatch[] = [];
		expect(await drainWith(helper, statePath, posted).drain(state(['ais_x']))).toBe(1);
	});

	test('a batch the control plane permanently rejects is dropped and does not block other workloads', async () => {
		const { helper, write } = fakeJournal();
		write('bad', 'line the control plane refuses');
		write('good', 'shipped');
		const posted: RuntimeLogBatch[] = [];
		const drain = new WorkloadLogDrain({
			helper,
			controlUrl: 'http://control.test',
			nodeToken: 'node-token',
			fetch: (async (_url: string, init?: RequestInit) => {
				const batch = JSON.parse(String(init?.body)) as RuntimeLogBatch;
				if (batch.workloadId === 'bad') return new Response('unknown workload', { status: 404 });
				posted.push(batch);
				return Response.json({ ok: true });
			}) as unknown as typeof fetch,
		});
		expect(await drain.drain(state(['bad', 'good']))).toBe(1);
		expect(messages(posted)).toEqual(['shipped']);
		// The rejected batch is not retried forever: its cursor moved past it.
		expect(drain.cursorFor('bad')).toBe('bad:0');
	});

	test('a transient control-plane failure keeps its cursor and does not stop other workloads', async () => {
		const { helper, write } = fakeJournal();
		write('flaky', 'retry me');
		write('good', 'shipped');
		const posted: RuntimeLogBatch[] = [];
		const drain = new WorkloadLogDrain({
			helper,
			controlUrl: 'http://control.test',
			nodeToken: 'node-token',
			fetch: (async (_url: string, init?: RequestInit) => {
				const batch = JSON.parse(String(init?.body)) as RuntimeLogBatch;
				if (batch.workloadId === 'flaky') return new Response('busy', { status: 503 });
				posted.push(batch);
				return Response.json({ ok: true });
			}) as unknown as typeof fetch,
		});
		expect(await drain.drain(state(['flaky', 'good']))).toBe(1);
		expect(messages(posted)).toEqual(['shipped']);
		expect(drain.cursorFor('flaky')).toBeNull();
	});
});

describe('structured lines', () => {
	test('the fields beside the message are sent as attributes (D523)', async () => {
		const { helper, write } = fakeJournal();
		const posted: RuntimeLogBatch[] = [];
		write('wld_1', '{"level":"error","msg":"the server could not start\\n","err":{"code":"EADDRINUSE"},"port":3000}');
		write('wld_1', 'plain text');
		await drainWith(helper, join(dir, 'fields.json'), posted).drain(state(['wld_1']));
		const [structured, plain] = posted.flatMap((batch) => batch.lines);
		expect(structured).toMatchObject({ level: 'error', message: 'the server could not start', attributes: { 'err.code': 'EADDRINUSE', port: '3000' } });
		expect(plain).not.toHaveProperty('attributes');
		expect(() => runtimeLogBatchSchema.parse(posted[0])).not.toThrow();
	});
});

describe('workload log drain backlog', () => {
	test('a backlog larger than one page is drained in the same tick', async () => {
		const { helper, write } = fakeJournal();
		const posted: RuntimeLogBatch[] = [];
		const drain = drainWith(helper, join(dir, 'backlog.json'), posted);
		write('ais_busy', 'warm-up');
		await drain.drain(state(['ais_busy']));
		for (let i = 0; i < 450; i += 1) write('ais_busy', `line ${i}`);
		expect(await drain.drain(state(['ais_busy']))).toBe(450);
		expect(messages(posted).slice(-1)).toEqual(['line 449']);
	});

	test('a single tick reads at most a bounded number of pages', async () => {
		const { helper, write } = fakeJournal();
		const posted: RuntimeLogBatch[] = [];
		const drain = drainWith(helper, join(dir, 'flood.json'), posted);
		write('ais_flood', 'warm-up');
		await drain.drain(state(['ais_flood']));
		for (let i = 0; i < 2_000; i += 1) write('ais_flood', `line ${i}`);
		expect(await drain.drain(state(['ais_flood']))).toBe(1_000);
		expect(await drain.drain(state(['ais_flood']))).toBe(1_000);
	});
});
