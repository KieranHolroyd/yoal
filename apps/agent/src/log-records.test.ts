import { describe, expect, test } from 'bun:test';
import type { NodeLogBatch, NodeLogRecord } from '@yoal/contracts';
import { NodeLogBatcher } from './log-records.ts';

function sampleRecord(body: string): NodeLogRecord {
	return { ts: 1_000, source: 'access', severityNumber: 9, body, attributes: {}, resource: {} };
}

describe('NodeLogBatcher target eviction', () => {
	test('evicts the idlest target, not the first one created', async () => {
		const posted: NodeLogBatch[] = [];
		const batcher = new NodeLogBatcher({
			maxTargets: 2,
			post: async (batch) => {
				posted.push(batch);
			},
		});

		batcher.add({ kind: 'site', host: 'a.test' }, sampleRecord('a1'));
		batcher.add({ kind: 'site', host: 'b.test' }, sampleRecord('b1'));
		// `a.test` gets records again, so `b.test` is now the idlest target.
		batcher.add({ kind: 'site', host: 'a.test' }, sampleRecord('a2'));
		batcher.add({ kind: 'site', host: 'c.test' }, sampleRecord('c1'));

		await batcher.flush();
		const hosts = posted.map((batch) => (batch.target.kind === 'site' ? batch.target.host : batch.target.kind));
		expect(hosts.sort()).toEqual(['a.test', 'c.test']);
		expect(batcher.stats.dropped).toBe(1);
	});

	test('a flush in flight does not delete a buffer recreated for the same key', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let calls = 0;
		const batcher = new NodeLogBatcher({
			maxTargets: 1,
			post: async () => {
				calls += 1;
				if (calls === 1) await gate;
			},
		});

		batcher.add({ kind: 'site', host: 'a.test' }, sampleRecord('a1'));
		const flushing = batcher.flush();
		// While the POST for `a.test` is in flight, another target evicts it and `a.test` is recreated.
		batcher.add({ kind: 'site', host: 'b.test' }, sampleRecord('b1'));
		batcher.add({ kind: 'site', host: 'a.test' }, sampleRecord('a2'));
		release();
		await flushing;

		expect(batcher.stats.pending).toBe(1);
		await batcher.flush();
		expect(batcher.stats.sent).toBe(2);
		expect(batcher.stats.pending).toBe(0);
	});
});
