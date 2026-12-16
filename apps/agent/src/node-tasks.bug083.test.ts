import { describe, expect, test } from 'bun:test';
import { NodeTaskRunner } from './node-tasks.ts';

// Drives the broker send loop directly with a fake NATS connection: every publish is acked with
// an increasing sequence number, and the caller decides when shutdown (the abort signal) fires.
function fakeRunner(onPublish: (published: number) => void) {
	const subjects: string[] = [];
	const connection = {
		request: async (subject: string) => {
			if (subject.startsWith('$JS.API.')) throw new Error('not a stream api call in this test');
			subjects.push(subject);
			onPublish(subjects.length);
			return { data: new TextEncoder().encode(JSON.stringify({ seq: subjects.length })) };
		},
	};
	const runner = new NodeTaskRunner({
		controlUrl: 'http://control.test',
		nodeToken: 'token',
		socketDir: '/tmp',
		fetchActivation: async () => {
			throw new Error('not used');
		},
	});
	(runner as unknown as { connectionFor: unknown }).connectionFor = async () => connection;
	return { runner, subjects };
}

function sendTask(count: number) {
	return {
		id: 'task-1',
		kind: 'broker.queue.send',
		input: { queue: 'jobs', body: '{}', contentType: 'json', count },
	} as never;
}

const broker = { id: 'broker-1', port: 4222, activationVersion: 1 } as never;

describe('broker.queue.send shutdown', () => {
	test('sends every message when no shutdown arrives', async () => {
		const { runner, subjects } = fakeRunner(() => undefined);
		const result = await (runner as unknown as { queueSend: (t: unknown, b: unknown, s: AbortSignal) => Promise<{ sent: number; seqs: number[] }> }).queueSend(
			sendTask(3),
			broker,
			new AbortController().signal,
		);
		expect(result.sent).toBe(3);
		expect(result.seqs).toEqual([1, 2, 3]);
		expect(subjects.length).toBe(3);
	});

	test('fails instead of reporting a partial count when aborted mid-send', async () => {
		const controller = new AbortController();
		const { runner, subjects } = fakeRunner((published) => {
			if (published === 2) controller.abort();
		});
		const send = (runner as unknown as { queueSend: (t: unknown, b: unknown, s: AbortSignal) => Promise<unknown> }).queueSend(
			sendTask(5),
			broker,
			controller.signal,
		);
		await expect(send).rejects.toThrow('2 of 5 messages');
		expect(subjects.length).toBe(2);
	});
});
