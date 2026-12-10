import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataplaneRuntime, type DataplaneState } from './dataplane.ts';
import { DataplaneSync } from './dataplane-sync.ts';

function startEchoServer(): Promise<{ server: Server; port: number }> {
	return new Promise((resolve, reject) => {
		const server = createServer((socket) => {
			socket.on('data', (chunk) => socket.write(chunk));
		});
		server.on('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const addr = server.address();
			if (!addr || typeof addr === 'string') return reject(new Error('unexpected address'));
			resolve({ server, port: addr.port });
		});
	});
}

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createServer();
		s.on('error', reject);
		s.listen(0, '127.0.0.1', () => {
			const addr = s.address();
			if (!addr || typeof addr === 'string') return reject(new Error('unexpected address'));
			const port = addr.port;
			s.close(() => resolve(port));
		});
	});
}

function sendAndRead(socket: Socket, text: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const onData = (chunk: Buffer) => {
			socket.off('error', onErr);
			resolve(chunk.toString('utf8'));
		};
		const onErr = (err: Error) => {
			socket.off('data', onData);
			reject(err);
		};
		socket.once('data', onData);
		socket.once('error', onErr);
		socket.write(text);
	});
}

describe('DataplaneRuntime and DataplaneSync (HA-PLANES H30/I18)', () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			const fn = cleanups.pop()!;
			await fn();
		}
	});

	test('boots from cached snapshot, forwards TCP, and survives POST /reload without dropping active connections', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-dataplane-'));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

		const echo = await startEchoServer();
		cleanups.push(() => new Promise<void>((r) => echo.server.close(() => r())));

		const localPort1 = await freePort();
		const localPort2 = await freePort();
		const statePath = join(dir, 'dataplane-state.json');
		const socketPath = join(dir, 'dataplane.sock');

		const baseState = (version: number, includeSecond: boolean): Omit<DataplaneState, 'digest' | 'writtenAt'> => ({
			version: 1,
			desiredStateVersion: version,
			nodeId: 'node_test',
			dataDir: dir,
			serviceEndpoints: [
				{
					id: 'ep_1',
					kind: 'database',
					serviceId: 'db_1',
					localPort: localPort1,
					upstream: {
						nodeId: 'node_provider',
						address: '127.0.0.1',
						port: echo.port,
					},
					tlsFingerprint: null,
				},
				...(includeSecond
					? [
							{
								id: 'ep_2',
								kind: 'database' as const,
								serviceId: 'db_2',
								localPort: localPort2,
								upstream: {
									nodeId: 'node_provider',
									address: '127.0.0.1',
									port: echo.port,
								},
								tlsFingerprint: null,
							},
						]
					: []),
			],
			readEndpoints: [],
			serviceProviders: [],
			gatewayAllowed: false,
			trust: null,
			nodeCertificate: null,
			databaseReplicaLinks: [],
			publicDatabases: {
				listeners: [],
				firewallReady: true,
				helperOutdated: false,
				certificates: [],
			},
		});

		// Pre-write snapshot on disk to test cold-boot convergence without control-plane or agent.
		const initialSnapshot: DataplaneState = {
			...baseState(10, false),
			digest: 'initial-digest',
			writtenAt: new Date().toISOString(),
		};
		writeFileSync(statePath, JSON.stringify(initialSnapshot));

		const runtime = new DataplaneRuntime({ statePath, socketPath, dataDir: dir });
		await runtime.start();
		cleanups.push(() => runtime.stop());

		// Open a persistent TCP connection through ep_1.
		const client = await new Promise<Socket>((resolve, reject) => {
			const sock = connect({ host: '127.0.0.1', port: localPort1 }, () => resolve(sock));
			sock.once('error', reject);
		});
		cleanups.push(() => {
			client.destroy();
		});

		expect(await sendAndRead(client, 'ping-before-reload\n')).toBe('ping-before-reload\n');

		// Reload through DataplaneSync adding a second endpoint while the first connection stays open.
		let startCalls = 0;
		const sync = new DataplaneSync({
			statePath,
			socketPath,
			helper: {
				dataplaneStart: async () => {
					startCalls += 1;
				},
				dataplaneStop: async () => undefined,
			},
		});

		const reloaded = await sync.apply(baseState(11, true));
		expect(reloaded).not.toBeNull();
		expect(reloaded!.appliedStateVersion).toBe(11);
		expect(reloaded!.endpointsActive).toBe(2);
		// Socket was already live, so helper.dataplaneStart() was not even needed.
		expect(startCalls).toBe(0);

		// An agent on another build restarts the long-lived dataplane onto its own, once (I18 keeps
		// it running across agent restarts, so an update would otherwise never reach it).
		let restartCalls = 0;
		const updated = new DataplaneSync({
			statePath,
			socketPath,
			version: 'agent-after-update',
			helper: {
				dataplaneStart: async () => undefined,
				dataplaneStop: async () => undefined,
				dataplaneRestart: async () => {
					restartCalls += 1;
				},
			},
		});
		expect(await updated.apply(baseState(11, true))).not.toBeNull();
		expect(await updated.apply(baseState(11, true))).not.toBeNull();
		expect(restartCalls).toBe(1);
		// The same build is never restarted.
		let sameBuildRestarts = 0;
		const current = new DataplaneSync({
			statePath,
			socketPath,
			version: reloaded!.version,
			helper: { dataplaneStart: async () => undefined, dataplaneStop: async () => undefined, dataplaneRestart: async () => void (sameBuildRestarts += 1) },
		});
		await current.apply(baseState(11, true));
		expect(sameBuildRestarts).toBe(0);

		// Existing TCP connection on ep_1 MUST still be alive and responsive (zero rebind, I18).
		expect(await sendAndRead(client, 'ping-after-reload\n')).toBe('ping-after-reload\n');

		// New endpoint ep_2 is also active immediately.
		const client2 = await new Promise<Socket>((resolve, reject) => {
			const sock = connect({ host: '127.0.0.1', port: localPort2 }, () => resolve(sock));
			sock.once('error', reject);
		});
		cleanups.push(() => {
			client2.destroy();
		});
		expect(await sendAndRead(client2, 'hello-ep2\n')).toBe('hello-ep2\n');
	});
});
