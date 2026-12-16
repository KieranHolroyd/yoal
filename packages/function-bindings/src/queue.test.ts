import { describe, expect, test } from 'bun:test';
import { QueueProducer } from './queue.js';

const env = {
	QUEUE_NAME: 'jobs',
	BROKER: { connect: () => ({}) },
	BROKER_USER: 'user',
	BROKER_PASSWORD: 'pass',
};

/** Send one message through a producer whose broker connection fails with `message`. */
async function sendWithBrokerError(message: string, code = 'jetstream') {
	const producer = new QueueProducer(env, {
		connect: async () => {
			throw Object.assign(new Error(message), { code });
		},
	});
	return producer.fetch(new Request('http://queue/message', { method: 'POST', body: 'hello' }));
}

describe('queue broker error mapping', () => {
	test('resource-limit JetStream errors are reported as queue full (429)', async () => {
		const response = await sendWithBrokerError('insufficient storage resources available');
		expect(response.status).toBe(429);
	});

	test('maximum bytes exceeded is reported as queue full (429)', async () => {
		const response = await sendWithBrokerError('maximum bytes exceeded');
		expect(response.status).toBe(429);
	});

	test('a stream-config error that mentions a store is not reported as queue full', async () => {
		const response = await sendWithBrokerError('stream store configuration is invalid');
		expect(response.status).toBe(503);
	});

	test('a storage permission error is not reported as queue full', async () => {
		const response = await sendWithBrokerError('permission denied writing to the store directory');
		expect(response.status).toBe(503);
	});
});
