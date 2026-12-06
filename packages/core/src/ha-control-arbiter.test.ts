import { describe, expect, test } from 'bun:test';
import { LocalObjectStore, type ConditionalStore, type ObjectStore } from './object-store.ts';
import { ArbiterUnavailableError, arbiterStore } from './ha-control-arbiter.ts';

/** A store whose conditional methods answer the scripted statuses. */
function scripted(reads: Array<Awaited<ReturnType<ConditionalStore['readVersioned']>>>, writes: Array<Awaited<ReturnType<ConditionalStore['writeConditional']>>>): ObjectStore & ConditionalStore {
	const store = {
		kind: 's3' as const,
		async readVersioned() {
			return reads.shift()!;
		},
		async writeConditional() {
			return writes.shift()!;
		},
	} as unknown as ObjectStore & ConditionalStore;
	return store;
}

describe('W9 arbiter store (W9-SPEC §2, CLUSTERING §6.3)', () => {
	test('a store without a conditional write fails closed before any lease exists', () => {
		const local = new LocalObjectStore('/tmp/yoal-arbiter-test', 'http://localhost', 'secret');
		expect(() => arbiterStore(local)).toThrow(ArbiterUnavailableError);
	});

	test('a success without a strong ETag is 501, not a renewable lease', async () => {
		const store = arbiterStore(
			scripted(
				[{ status: 200, body: '{"epoch":1}', etag: null, serverDate: 1_000 }],
				[{ status: 200, etag: null, serverDate: 1_000 }],
			),
		);
		expect((await store.readVersioned('k')).status).toBe(501);
		const write = await store.writeConditional('k', '{}', { ifNoneMatch: '*' });
		expect(write.status).toBe(501);
	});
});
