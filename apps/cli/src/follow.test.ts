import { describe, expect, test } from 'bun:test';
import type { ApiClient } from './api.ts';
import { followOperation } from './follow.ts';
import type { OperationItemView, OperationView } from './operations.ts';

const enc = new TextEncoder();

const running = { id: 'op_1', kind: 'bulk', action: 'x', status: 'running' } as unknown as OperationView;
const succeeded = { ...running, status: 'succeeded' } as unknown as OperationView;

/** One SSE `items` event carrying a single finished item, then the stream closes or stalls. */
function itemStream(seq: number, stallMs = 0): ReadableStream<Uint8Array> {
	const item = { seq, status: 'succeeded' } as unknown as OperationItemView;
	const body = `event: items\nid: ${seq}\ndata: ${JSON.stringify({ items: [item] })}\n\n`;
	return new ReadableStream({
		async start(controller) {
			controller.enqueue(enc.encode(body));
			if (stallMs > 0) await new Promise((resolve) => setTimeout(resolve, stallMs));
			controller.close();
		},
	});
}

function emptyStream(): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.close();
		},
	});
}

/** A client whose stream opens follow `streams` in order (then empty streams), and which polls to success. */
function fakeClient(streams: Array<() => ReadableStream<Uint8Array>>) {
	const state = { opens: 0, polls: 0 };
	const client = {
		openOperationStream: async () => {
			const next = streams[state.opens] ?? emptyStream;
			state.opens++;
			return next();
		},
		getOperation: async () => {
			state.polls++;
			return succeeded;
		},
		getOperationItems: async () => ({ items: [], hasMore: false }),
	} as unknown as ApiClient;
	return { client, state };
}

describe('followOperation retry budget', () => {
	test('a stream that drops right after an event still exhausts the budget and falls back to polling', async () => {
		const { client, state } = fakeClient([() => itemStream(1), () => itemStream(2), () => itemStream(3)]);
		const modes: string[] = [];
		const seen: number[] = [];
		const result = await followOperation(client, running, {
			untilDone: false,
			retries: 2,
			backoffMs: 0,
			handlers: {
				reconnecting: (_attempt, mode) => modes.push(mode),
				items: (items) => seen.push(...items.map((item) => item.seq)),
			},
		});
		expect(result.status).toBe('succeeded');
		expect(state.opens).toBe(3);
		expect(modes).toEqual(['stream', 'stream', 'poll']);
		expect(seen).toEqual([1, 2, 3]);
	});

	test('a stream that stayed up for a while resets the budget when it drops', async () => {
		// With retries = 1: the first stream is healthy (stalls past idleMs before closing), so its
		// drop resets the budget; the next two immediate drops then exhaust it and poll.
		const { client, state } = fakeClient([() => itemStream(1, 60), emptyStream, emptyStream]);
		const modes: string[] = [];
		await followOperation(client, running, {
			untilDone: false,
			retries: 1,
			backoffMs: 0,
			idleMs: 20,
			handlers: { reconnecting: (_attempt, mode) => modes.push(mode) },
		});
		expect(state.opens).toBe(3);
		expect(modes).toEqual(['stream', 'poll']);
	});
});
