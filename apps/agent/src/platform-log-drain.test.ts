import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NodeLogBatch, PlatformLogUnit } from '@yoal/contracts';
import type { HelperLogEntry, HelperLogResult, LogReadOptions } from './helper-client.ts';
import { PlatformLogDrain, type PlatformLogReader } from './platform-log-drain.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-platform-log-drain-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** One journal per unit; a read returns the lines after the cursor, like the helper's platform log verb. */
function fakeJournals(lines: Partial<Record<PlatformLogUnit, string[]>>) {
	const reads: string[] = [];
	const helper: PlatformLogReader = {
		async platformLogs(unit: PlatformLogUnit, options: LogReadOptions = {}): Promise<HelperLogResult> {
			reads.push(unit);
			const entries: HelperLogEntry[] = (lines[unit] ?? []).map((message, index) => ({
				cursor: `${unit}:${index}`,
				ts: 1_000 + index,
				priority: 6,
				message,
			}));
			const start = options.cursor ? entries.findIndex((e) => e.cursor === options.cursor) + 1 : 0;
			const page = entries.slice(start, start + (options.lines ?? 200));
			return { entries: page, nextCursor: page.at(-1)?.cursor ?? options.cursor ?? null };
		},
	};
	return { helper, reads };
}

/** Units in `refuse` get a permanent 400 from the control plane; the rest are stored. */
function fakeControl(refuse: PlatformLogUnit[], posted: NodeLogBatch[]) {
	return (async (_url: string, init?: RequestInit) => {
		const batch = JSON.parse(String(init?.body)) as NodeLogBatch;
		posted.push(batch);
		const unit = batch.target.kind === 'platform' ? batch.target.unit : '';
		if (refuse.includes(unit as PlatformLogUnit)) return Response.json({ error: 'invalid record' }, { status: 400 });
		return Response.json({ stored: batch.records.length });
	}) as unknown as typeof fetch;
}

function drainWith(helper: PlatformLogReader, statePath: string, fetchImpl: typeof fetch, units: PlatformLogUnit[]) {
	return new PlatformLogDrain({
		helper,
		controlUrl: 'http://control.test',
		nodeToken: 'node-token',
		statePath,
		units,
		fetch: fetchImpl,
	});
}

describe('platform log drain refusals', () => {
	test('a permanently refused unit is skipped so the units after it still ship', async () => {
		const { helper } = fakeJournals({
			'yoal-agent': ['invalid line'],
			caddy: ['access one', 'access two'],
		});
		const posted: NodeLogBatch[] = [];
		const statePath = join(dir, 'refused.json');
		const drain = drainWith(helper, statePath, fakeControl(['yoal-agent'], posted), ['yoal-agent', 'caddy']);

		expect(await drain.drain()).toBe(2);
		expect(posted.map((batch) => (batch.target.kind === 'platform' ? batch.target.unit : ''))).toEqual(['yoal-agent', 'caddy']);
		// The refused unit's cursor moved past the rejected batch, so it is not re-read every tick.
		expect(drain.cursorFor('yoal-agent')).toBe('yoal-agent:0');
		expect(drain.cursorFor('caddy')).toBe('caddy:1');
		expect(JSON.parse(readFileSync(statePath, 'utf8')).cursors).toMatchObject({ 'yoal-agent': 'yoal-agent:0', caddy: 'caddy:1' });
	});

	test('a refused batch is not re-posted on the next pass', async () => {
		const { helper } = fakeJournals({ 'yoal-agent': ['invalid line'], caddy: ['access one'] });
		const posted: NodeLogBatch[] = [];
		const drain = drainWith(helper, join(dir, 'no-repeat.json'), fakeControl(['yoal-agent'], posted), ['yoal-agent', 'caddy']);

		await drain.drain();
		await drain.drain();
		const agentPosts = posted.filter((batch) => batch.target.kind === 'platform' && batch.target.unit === 'yoal-agent');
		expect(agentPosts).toHaveLength(1);
	});
});

describe('batched platform log drain (H6)', () => {
	test('reads all units in a single batch IPC call when supported', async () => {
		let batchCalls = 0;
		let singleCalls = 0;
		const helper: PlatformLogReader = {
			async platformLogs() {
				singleCalls += 1;
				return { entries: [], nextCursor: null };
			},
			async platformLogsBatch(cursors): Promise<Record<string, HelperLogResult>> {
				batchCalls += 1;
				if (!cursors.caddy) {
					return {
						caddy: {
							entries: [{ cursor: 'caddy:0', ts: 1_000, priority: 6, message: 'started' }],
							nextCursor: 'caddy:0',
						},
					};
				}
				return {};
			},
		};
		const posted: NodeLogBatch[] = [];
		const drain = drainWith(helper, join(dir, 'batch.json'), fakeControl([], posted), ['yoal-agent', 'caddy']);
		expect(await drain.drain()).toBe(1);
		expect(await drain.drain()).toBe(0);
		expect(batchCalls).toBe(2);
		expect(singleCalls).toBe(0);
		expect(posted).toHaveLength(1);
	});
});
