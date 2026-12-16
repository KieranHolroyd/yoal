import { describe, expect, test } from 'bun:test';
import type { AgentNodeTask, WorkloadDesired } from '@yoal/contracts';
import { NodeTaskRunner } from './node-tasks.ts';

type Handler = (task: AgentNodeTask, target: WorkloadDesired, signal: AbortSignal) => Promise<unknown>;

/** A broker connection stand-in: `closed` flips the way the NATS client's does when the socket dies. */
function fakeConnection() {
	const conn = {
		closed: false,
		closes: 0,
		async close() {
			conn.closes += 1;
			conn.closed = true;
		},
	};
	return conn;
}

const JS_STREAM_NOT_FOUND = 10059;

function runnerWith(connections: ReturnType<typeof fakeConnection>[]) {
	let connects = 0;
	const runner = new NodeTaskRunner({
		controlUrl: 'http://control.invalid',
		nodeToken: 'token',
		socketDir: '/tmp',
		fetchActivation: async () => ({ env: { YOAL_BROKER_USER: 'u', YOAL_BROKER_PASSWORD: 'p' } }) as never,
		connect: async () => {
			const conn = connections[connects] ?? fakeConnection();
			connects += 1;
			return conn as never;
		},
		log: () => undefined,
	});
	const handlers = (runner as unknown as { handlers: Record<string, Handler> }).handlers;
	const useConnection = (kind: string, body: (conn: unknown) => Promise<unknown>) => {
		handlers[kind] = async (_task, target, signal) => {
			const connection = await (runner as unknown as { connectionFor: (t: WorkloadDesired, s: AbortSignal) => Promise<unknown> }).connectionFor(target, signal);
			return body(connection);
		};
	};
	return { runner, useConnection, connects: () => connects };
}

const target = (activationVersion = 'v1') => ({ id: 'broker-1', port: 4222, activationVersion }) as unknown as WorkloadDesired;
const task = (id: string, kind: string) => ({ id, kind, targetId: 'broker-1', input: {} }) as unknown as AgentNodeTask;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('broker connections shared by node tasks', () => {
	test('a JetStream API error from one task leaves the connection open for a concurrent task', async () => {
		const conn = fakeConnection();
		const { runner, useConnection, connects } = runnerWith([conn]);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		useConnection('broker.queue.redrive', async () => {
			await gate;
			return 'moved';
		});
		useConnection('broker.stream.purge', async () => {
			throw Object.assign(new Error('stream not found'), { errCode: JS_STREAM_NOT_FOUND });
		});
		const targets = new Map([['broker-1', target()]]);

		const redrive = runner.runOne(task('redrive', 'broker.queue.redrive'), targets, new AbortController().signal);
		await flush(); // The redrive has its connection cached before the purge looks for it.
		const purge = await runner.runOne(task('purge', 'broker.stream.purge'), targets, new AbortController().signal);
		await flush();
		expect(purge.ok).toBe(false);
		expect(conn.closes).toBe(0);

		release();
		expect(await redrive).toEqual({ id: 'redrive', ok: true, result: 'moved' });
		expect(connects()).toBe(1);
	});

	test('a connection that died is dropped, so the next task reconnects', async () => {
		const dead = fakeConnection();
		const fresh = fakeConnection();
		const { runner, useConnection, connects } = runnerWith([dead, fresh]);
		useConnection('broker.stream.peek', async () => {
			dead.closed = true;
			throw new Error('connection closed');
		});
		useConnection('broker.stream.purge', async (conn) => (conn === fresh ? 'ok' : 'stale'));
		const targets = new Map([['broker-1', target()]]);
		const signal = new AbortController().signal;

		expect((await runner.runOne(task('peek', 'broker.stream.peek'), targets, signal)).ok).toBe(false);
		await flush();
		expect(dead.closes).toBe(1);
		expect(await runner.runOne(task('purge', 'broker.stream.purge'), targets, signal)).toEqual({ id: 'purge', ok: true, result: 'ok' });
		expect(connects()).toBe(2);
	});

	test('a connection replaced while a task is still using it closes only when that task finishes', async () => {
		const old = fakeConnection();
		const replacement = fakeConnection();
		const { runner, useConnection } = runnerWith([old, replacement]);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		useConnection('broker.queue.redrive', async () => {
			await gate;
			return 'moved';
		});
		useConnection('broker.stream.purge', async () => 'purged');
		const signal = new AbortController().signal;

		const running = runner.runOne(task('redrive', 'broker.queue.redrive'), new Map([['broker-1', target('v1')]]), signal);
		await flush();
		expect(await runner.runOne(task('purge', 'broker.stream.purge'), new Map([['broker-1', target('v2')]]), signal)).toEqual({
			id: 'purge',
			ok: true,
			result: 'purged',
		});
		await flush();
		expect(old.closes).toBe(0);

		release();
		expect((await running).ok).toBe(true);
		await flush();
		expect(old.closes).toBe(1);
		expect(replacement.closes).toBe(0);
	});
});
