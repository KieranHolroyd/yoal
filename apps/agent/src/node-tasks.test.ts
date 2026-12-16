import { describe, expect, test } from 'bun:test';
import type { NatsConnection } from '../../../packages/function-bindings/src/nats.js';
import { NodeTaskRunner, type NodeTaskRunnerOptions } from './node-tasks.ts';

type Target = { id: string; port: number; activationVersion: string };
type ConnectionFor = (broker: Target, signal: AbortSignal) => Promise<NatsConnection>;

function fakeConnection(): NatsConnection & { closeCalls: number } {
	const fake = {
		closed: false,
		closeCalls: 0,
		async close() {
			fake.closeCalls += 1;
			fake.closed = true;
		},
	};
	return fake as unknown as NatsConnection & { closeCalls: number };
}

function runnerWith(connect: NodeTaskRunnerOptions['connect']) {
	const runner = new NodeTaskRunner({
		controlUrl: 'https://control.invalid',
		nodeToken: 'token',
		socketDir: '/tmp/yoal-node-tasks-test',
		fetchActivation: async () => ({ env: { YOAL_BROKER_USER: 'u', YOAL_BROKER_PASSWORD: 'p' } }) as never,
		connect,
	});
	return (runner as unknown as { connectionFor: ConnectionFor }).connectionFor.bind(runner);
}

const broker: Target = { id: 'broker-1', port: 4222, activationVersion: 'v1' };
const signal = new AbortController().signal;

describe('NodeTaskRunner broker connections', () => {
	test('concurrent tasks for one broker share a single connect', async () => {
		let connects = 0;
		const connectionFor = runnerWith(async () => {
			connects += 1;
			await new Promise((resolve) => setTimeout(resolve, 5));
			return fakeConnection();
		});

		const [first, second] = await Promise.all([connectionFor(broker, signal), connectionFor(broker, signal)]);

		expect(connects).toBe(1);
		expect(second).toBe(first);
		// The shared connection is the cached one, so a later call reuses it too.
		expect(await connectionFor(broker, signal)).toBe(first);
	});

	test('a failed open is not cached, so the next call retries', async () => {
		let attempts = 0;
		const connectionFor = runnerWith(async () => {
			attempts += 1;
			if (attempts === 1) throw new Error('broker not ready');
			return fakeConnection();
		});

		await expect(connectionFor(broker, signal)).rejects.toThrow('broker not ready');
		const connection = await connectionFor(broker, signal);

		expect(attempts).toBe(2);
		expect(connection.closed).toBe(false);
	});
});
