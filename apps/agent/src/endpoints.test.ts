import { afterEach, describe, expect, test } from 'bun:test';
import { connect, createServer, type Server } from 'node:net';
import { ServiceForwarder } from './endpoints.ts';

/** `ServiceForwarder` listener lifecycles that need no TLS material (a plain, pinned provider). */

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function listen(server: Server, port = 0): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
	});
}

function roundTrip(port: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, '127.0.0.1', () => socket.write('ping'));
		socket.once('data', (data) => {
			resolve(data.toString());
			socket.destroy();
		});
		socket.once('error', reject);
	});
}

async function until(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check().catch(() => false)) return true;
		await Bun.sleep(100);
	}
	return false;
}

describe('provider listeners', () => {
	test('a provider whose bind failed (the overlay address was not up yet) is retried until it listens', async () => {
		const echo = createServer((socket) => socket.on('data', (data) => socket.write(`echo:${data}`)));
		const targetPort = await listen(echo);
		cleanup.push(() => echo.close());
		// Something else holds the provider's port, as an address that is not up yet would refuse it.
		const squatter = createServer();
		const listenPort = await listen(squatter);
		const logs: string[] = [];
		const forwarder = new ServiceForwarder({ log: (_level, message) => logs.push(message) });
		cleanup.push(() => forwarder.close());

		forwarder.converge([], [{ id: 'svp_1', listenAddress: '127.0.0.1', listenPort, targetPort, allowedClientFingerprints: [] }]);
		await until(async () => logs.some((line) => line.includes('could not listen')), 2_000);
		expect(logs.filter((line) => line.includes('could not listen'))).toHaveLength(1);

		await new Promise<void>((resolve) => squatter.close(() => resolve()));
		expect(await until(async () => (await roundTrip(listenPort)) === 'echo:ping', 6_000)).toBe(true);
		expect(logs.some((line) => line.endsWith('is listening'))).toBe(true);
	});
});
