import { describe, expect, test } from 'bun:test';
import type { AgentNodeTask, WorkloadDesired } from '@yoal/contracts';
import { encodeHeaders } from '../../../packages/function-bindings/src/nats.js';
import { NodeTaskRunner, taskTargets } from './node-tasks.ts';

/** Queue and function tools on the node (D124). */

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function broker(id = 'mq_1'): WorkloadDesired {
	return {
		id,
		projectId: id,
		projectSlug: 'jobs',
		deploymentId: id,
		runtime: 'container',
		status: 'running',
		release: null,
		image: 'nats:2.12-alpine',
		upstream: '127.0.0.1:14222',
		memoryMb: 256,
		cpus: 0.5,
		port: 14222,
		healthPath: '/',
		socketActivation: false,
		activationVersion: 'v1',
		env: {},
		secrets: [],
		dataSizeMb: null,
		broker: { engine: 'nats', version: '2.12', storageMb: 2048 },
	} as WorkloadDesired;
}

function fn(id = 'wl_fn'): WorkloadDesired {
	return {
		...broker(id),
		projectId: 'prj_fn',
		projectSlug: 'fn',
		runtime: 'process',
		broker: undefined,
		function: { triggers: { crons: ['*/5 * * * *'], queues: [] } },
	} as unknown as WorkloadDesired;
}

interface StoredMessage {
	seq: number;
	subject: string;
	data: Uint8Array;
	headers: Record<string, string>;
}

/** Just enough JetStream for the task verbs: streams, publish, MSG.GET/DELETE, PURGE, DELETE. */
function fakeJetStream() {
	const streams = new Map<string, { subject: string; lastSeq: number; messages: StoredMessage[] }>();
	const reply = (body: unknown) => ({ data: encoder.encode(JSON.stringify(body)) });
	const jsError = (code: number, description: string) => reply({ error: { code: 404, err_code: code, description } });
	const info = (name: string) => {
		const stream = streams.get(name)!;
		const first = stream.messages[0];
		return {
			config: { name },
			state: {
				messages: stream.messages.length,
				bytes: stream.messages.reduce((sum, item) => sum + item.data.length, 0),
				first_seq: first?.seq ?? stream.lastSeq + 1,
				last_seq: stream.lastSeq,
				first_ts: first ? '2026-11-07T10:00:00Z' : '0001-01-01T00:00:00Z',
				last_ts: first ? '2026-11-07T10:00:01Z' : '0001-01-01T00:00:00Z',
			},
		};
	};
	const connection = {
		request: async (subject: string, data: string | Uint8Array, options: { headers?: Record<string, string> } = {}) => {
			const text = typeof data === 'string' ? data : decoder.decode(data);
			const body = text && subject.startsWith('$JS.API.') ? JSON.parse(text) : {};
			const api = /^\$JS\.API\.([A-Z.]+?)\.([^.]+)$/.exec(subject);
			if (api) {
				const [, verb, name] = api as unknown as [string, string, string];
				if (verb === 'STREAM.CREATE') {
					streams.set(name, { subject: body.subjects[0], lastSeq: 0, messages: [] });
					return reply(info(name));
				}
				const stream = streams.get(name);
				if (!stream) return jsError(10059, 'stream not found');
				switch (verb) {
					case 'STREAM.INFO':
						return reply(info(name));
					case 'STREAM.PURGE': {
						const purged = stream.messages.length;
						stream.messages = [];
						return reply({ success: true, purged });
					}
					case 'STREAM.DELETE':
						streams.delete(name);
						return reply({ success: true });
					case 'STREAM.MSG.GET': {
						const found = stream.messages.find((item) => item.seq >= body.seq);
						if (!found) return jsError(10037, 'no message found');
						return reply({
							message: {
								subject: found.subject,
								seq: found.seq,
								time: '2026-11-07T10:00:00Z',
								hdrs: Buffer.from(encodeHeaders(found.headers)).toString('base64'),
								data: Buffer.from(found.data).toString('base64'),
							},
						});
					}
					case 'STREAM.MSG.DELETE': {
						const before = stream.messages.length;
						stream.messages = stream.messages.filter((item) => item.seq !== body.seq);
						return before === stream.messages.length ? jsError(10037, 'no message found') : reply({ success: true });
					}
				}
				throw new Error(`fake JetStream has no ${verb}`);
			}
			const target = [...streams.entries()].find(([, stream]) => stream.subject === subject);
			if (!target) throw Object.assign(new Error('no responders'), { code: 'no_responders' });
			const [name, stream] = target;
			stream.lastSeq += 1;
			stream.messages.push({ seq: stream.lastSeq, subject, data: typeof data === 'string' ? encoder.encode(data) : data, headers: options.headers ?? {} });
			return reply({ stream: name, seq: stream.lastSeq });
		},
		close: async () => undefined,
	};
	return { streams, connect: async () => connection as never };
}

function runner(options: { js?: ReturnType<typeof fakeJetStream>; fetch?: typeof fetch; status?: string } = {}) {
	const activity: string[] = [];
	const instance = new NodeTaskRunner({
		controlUrl: 'https://control.test',
		nodeToken: 'tok',
		socketDir: '/run/yoal/workloads',
		fetchActivation: async () => ({ env: { YOAL_BROKER_USER: 'u', YOAL_BROKER_PASSWORD: 'p' } }) as never,
		connect: (options.js ?? fakeJetStream()).connect,
		workloadStatus: async () => (options.status ?? 'running') as never,
		noteActivity: (projectId) => activity.push(projectId),
		...(options.fetch ? { fetch: options.fetch } : {}),
	});
	return { instance, activity };
}

const targets = (...items: WorkloadDesired[]) => new Map(items.map((item) => [item.id, item]));
const task = (spec: Omit<AgentNodeTask, 'id' | 'targetId'>, targetId = 'mq_1', id = 'ntk_1') => ({ id, targetId, ...spec }) as AgentNodeTask;

describe('NodeTaskRunner: broker tasks', () => {
	test('create, send, peek, delete a message, purge and delete a stream', async () => {
		const js = fakeJetStream();
		const { instance } = runner({ js });
		const signal = new AbortController().signal;
		const on = targets(broker());

		const created = await instance.runOne(task({ kind: 'broker.queue.create', input: { queue: 'jobs' } }), on, signal);
		expect(created).toMatchObject({ ok: true, result: { stream: 'YOAL_Q_jobs', created: true, state: { messages: 0, firstAt: null } } });
		const again = await instance.runOne(task({ kind: 'broker.queue.create', input: { queue: 'jobs' } }), on, signal);
		expect(again.result).toMatchObject({ created: false });

		const sent = await instance.runOne(
			task({ kind: 'broker.queue.send', input: { queue: 'jobs', body: '{"n":1}', contentType: 'json', count: 3, delaySeconds: 5 } }, 'mq_1', 'ntk_send'),
			on,
			signal,
		);
		expect(sent).toMatchObject({ ok: true, result: { sent: 3, seqs: [1, 2, 3], state: { messages: 3 } } });
		const stored = js.streams.get('YOAL_Q_jobs')!.messages;
		expect(stored.map((item) => item.headers['Nats-Msg-Id'])).toEqual(['ntk_send-0', 'ntk_send-1', 'ntk_send-2']);
		expect(stored[0]!.headers['Yoal-Content-Type']).toBe('json');
		expect(Number(stored[0]!.headers['Yoal-Not-Before'])).toBeGreaterThan(Date.now());

		const peek = await instance.runOne(task({ kind: 'broker.stream.peek', input: { stream: 'YOAL_Q_jobs', limit: 2 } }), on, signal);
		expect(peek.result).toMatchObject({ total: 3, firstSeq: 1, lastSeq: 3, nextSeq: 3 });
		const messages = (peek.result as { messages: Array<{ seq: number; body: string; encoding: string; headers: Record<string, string> }> }).messages;
		expect(messages.map((item) => [item.seq, item.body, item.encoding])).toEqual([
			[1, '{"n":1}', 'utf8'],
			[2, '{"n":1}', 'utf8'],
		]);
		expect(messages[0]!.headers['yoal-content-type']).toBe('json');
		// Peeking consumes nothing.
		expect(js.streams.get('YOAL_Q_jobs')!.messages).toHaveLength(3);

		const removed = await instance.runOne(task({ kind: 'broker.stream.deleteMessage', input: { stream: 'YOAL_Q_jobs', seq: 2 } }), on, signal);
		expect(removed.result).toMatchObject({ deleted: true, state: { messages: 2 } });
		const gone = await instance.runOne(task({ kind: 'broker.stream.deleteMessage', input: { stream: 'YOAL_Q_jobs', seq: 2 } }), on, signal);
		expect(gone.result).toMatchObject({ deleted: false });

		const purged = await instance.runOne(task({ kind: 'broker.stream.purge', input: { stream: 'YOAL_Q_jobs' } }), on, signal);
		expect(purged.result).toMatchObject({ purged: 2, state: { messages: 0 } });
		const deleted = await instance.runOne(task({ kind: 'broker.stream.delete', input: { stream: 'YOAL_Q_jobs' } }), on, signal);
		expect(deleted.result).toEqual({ stream: 'YOAL_Q_jobs', deleted: true });
		expect(js.streams.has('YOAL_Q_jobs')).toBe(false);

		const missing = await instance.runOne(task({ kind: 'broker.stream.peek', input: { stream: 'YOAL_Q_jobs', limit: 5 } }), on, signal);
		expect(missing).toMatchObject({ ok: false, error: 'Stream YOAL_Q_jobs does not exist on this broker.' });
	});

	test('redrive moves dead-lettered messages back, keeping body and id but not the attempt count', async () => {
		const js = fakeJetStream();
		const { instance } = runner({ js });
		const signal = new AbortController().signal;
		const on = targets(broker());
		await instance.runOne(task({ kind: 'broker.queue.create', input: { queue: 'jobs-dlq' } }), on, signal);
		const dlq = js.streams.get('YOAL_Q_jobs-dlq')!;
		for (const [index, body] of ['a', 'b', 'c'].entries())
			dlq.messages.push({ seq: index + 1, subject: 'yoal.q.jobs-dlq', data: encoder.encode(JSON.stringify(body)), headers: { 'Nats-Msg-Id': `m${index}`, 'Yoal-Content-Type': 'json', 'Yoal-Attempts': '4' } });
		dlq.lastSeq = 3;

		const result = await instance.runOne(task({ kind: 'broker.queue.redrive', input: { from: 'jobs-dlq', to: 'jobs', limit: 2 } }), on, signal);
		expect(result).toMatchObject({ ok: true, result: { moved: 2, remaining: 1, state: { stream: 'YOAL_Q_jobs', messages: 2 }, source: { messages: 1 } } });
		const moved = js.streams.get('YOAL_Q_jobs')!.messages;
		expect(moved.map((item) => [decoder.decode(item.data), item.headers['Nats-Msg-Id'], item.headers['Yoal-Attempts']])).toEqual([
			['"a"', 'm0', undefined],
			['"b"', 'm1', undefined],
		]);
	});

	test('a target that left this node fails the task without touching anything', async () => {
		const { instance } = runner();
		const result = await instance.runOne(task({ kind: 'broker.stream.purge', input: { stream: 'S' } }), targets(), new AbortController().signal);
		expect(result).toEqual({ id: 'ntk_1', ok: false, error: 'The service is not running on this node any more.' });
	});
});

describe('NodeTaskRunner: function tasks', () => {
	test('invoke sends the request to the host socket and returns the response', async () => {
		const calls: Array<{ url: string; init: RequestInit & { unix?: string } }> = [];
		const fetchFake = (async (url: string, init: RequestInit & { unix?: string }) => {
			calls.push({ url, init });
			return new Response('hello', { status: 201, statusText: 'Created', headers: { 'x-out': '1' } });
		}) as unknown as typeof fetch;
		const { instance, activity } = runner({ fetch: fetchFake, status: 'stopped' });
		const result = await instance.runOne(
			task({ kind: 'function.invoke', input: { method: 'POST', path: '/hook?x=1', headers: { 'content-type': 'text/plain', 'x-yoal-internal': '1' }, body: 'hi' } }, 'wl_fn'),
			targets(fn()),
			new AbortController().signal,
		);
		expect(result).toMatchObject({ ok: true, result: { status: 201, statusText: 'Created', body: 'hello', encoding: 'utf8', size: 5, truncated: false, coldStart: true } });
		expect((result.result as { headers: string[][] }).headers).toContainEqual(['x-out', '1']);
		expect(calls[0]!.url).toBe('http://localhost/hook?x=1');
		expect(calls[0]!.init.unix).toBe('/run/yoal/workloads/wl_fn.sock');
		const sent = calls[0]!.init.headers as Headers;
		expect(sent.get('x-yoal-internal')).toBeNull();
		expect(sent.get('user-agent')).toBe('yoal-test-request');
		expect(activity).toEqual(['prj_fn']);
	});

	test('scheduled posts to the internal cron route and reports the handler error', async () => {
		const calls: Array<{ url: string; headers: Record<string, string> }> = [];
		const fetchFake = (async (url: string, init: RequestInit) => {
			calls.push({ url, headers: init.headers as Record<string, string> });
			return new Response(JSON.stringify({ error: 'this function has no scheduled handler' }), { status: 501 });
		}) as unknown as typeof fetch;
		const { instance } = runner({ fetch: fetchFake });
		const on = targets(fn());
		const result = await instance.runOne(task({ kind: 'function.scheduled', input: { cron: '*/5 * * * *' } }, 'wl_fn'), on, new AbortController().signal);
		expect(result).toMatchObject({ ok: true, result: { status: 501, error: 'this function has no scheduled handler', coldStart: false } });
		expect(calls[0]!.url).toBe('http://localhost/__yoal/scheduled');
		expect(calls[0]!.headers).toMatchObject({ 'x-yoal-internal': '1', 'x-yoal-cron': '*/5 * * * *' });

		const unknown = await instance.runOne(task({ kind: 'function.scheduled', input: { cron: '0 0 * * *' } }, 'wl_fn'), on, new AbortController().signal);
		expect(unknown).toMatchObject({ ok: false });
		expect(unknown.error).toMatch(/no cron "0 0 \* \* \*"/);
	});
});

test('taskTargets lists running brokers, function hosts, databases and apps', () => {
	const stopped = { ...broker('mq_2'), status: 'stopped' } as WorkloadDesired;
	const plain = { ...fn('wl_app'), function: undefined } as WorkloadDesired;
	const runner = { ...plain, id: 'wl_runner', runner: { provider: 'github' } } as WorkloadDesired;
	const storage = { ...plain, id: 'st_1', runtime: 'container', objectStorage: {} } as unknown as WorkloadDesired;
	const shell = { ...plain, id: 'csh_1', runtime: 'container', cloudShell: {} } as unknown as WorkloadDesired;
	const state = { workloads: [broker(), fn(), stopped, plain, database(), runner, storage, shell] } as never;
	expect([...taskTargets(state).keys()]).toEqual(['mq_1', 'wl_fn', 'wl_app', 'db_1']);
});

function app(id = 'wl_app', upstream = '127.0.0.1:3000'): WorkloadDesired {
	return { ...fn(id), projectId: 'prj_app', projectSlug: 'api', function: undefined, upstream, port: 3000 } as unknown as WorkloadDesired;
}

function database(id = 'db_1', engine = 'postgres'): WorkloadDesired {
	return { ...broker(id), broker: undefined, port: 15432, upstream: '127.0.0.1:15432', database: { engine, version: '17' } } as unknown as WorkloadDesired;
}

describe('NodeTaskRunner: app requests (workload.invoke)', () => {
	test('a TCP upstream gets the request, without Yoal internal header', async () => {
		const calls: Array<{ url: string; init: RequestInit & { unix?: string } }> = [];
		const fetchFake = (async (url: string, init: RequestInit & { unix?: string }) => {
			calls.push({ url, init });
			return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
		}) as unknown as typeof fetch;
		const { instance, activity } = runner({ fetch: fetchFake });
		const result = await instance.runOne(
			task({ kind: 'workload.invoke', input: { method: 'POST', path: '/internal/cron?x=1', headers: { 'x-yoal-internal': '1', 'yoal-cron-run-id': 'cronr_1' }, body: '{}', timeoutSeconds: 30 } }, 'wl_app'),
			targets(app()),
			new AbortController().signal,
		);
		expect(result).toMatchObject({ ok: true, result: { status: 200, body: '{"ok":true}', coldStart: false } });
		expect(calls[0]!.url).toBe('http://127.0.0.1:3000/internal/cron?x=1');
		expect(calls[0]!.init.unix).toBeUndefined();
		expect(calls[0]!.init.redirect).toBe('manual');
		const sent = calls[0]!.init.headers as Headers;
		expect(sent.get('x-yoal-internal')).toBeNull();
		expect(sent.get('yoal-cron-run-id')).toBe('cronr_1');
		expect(sent.get('user-agent')).toBe('yoal-cron');
		// An app request is not function activity.
		expect(activity).toEqual([]);
	});

	test('a socket-activated app is reached over its unix socket', async () => {
		const calls: Array<{ url: string; unix?: string }> = [];
		const fetchFake = (async (url: string, init: RequestInit & { unix?: string }) => {
			calls.push({ url, unix: init.unix });
			return new Response('ok');
		}) as unknown as typeof fetch;
		const { instance } = runner({ fetch: fetchFake });
		await instance.runOne(
			task({ kind: 'workload.invoke', input: { method: 'GET', path: '/tick', headers: {}, timeoutSeconds: 5 } }, 'wl_sock'),
			targets(app('wl_sock', 'unix//run/yoal-workloads/prj_app.sock')),
			new AbortController().signal,
		);
		expect(calls).toEqual([{ url: 'http://localhost/tick', unix: '/run/yoal-workloads/prj_app.sock' }]);
	});

	test('a worker with no port, and a request that outlives its timeout, fail', async () => {
		const hang = (async (_url: string, init: RequestInit) =>
			new Promise<Response>((_, reject) => {
				init.signal?.addEventListener('abort', () => reject(new Error('The operation timed out.')));
			})) as unknown as typeof fetch;
		const { instance } = runner({ fetch: hang });
		const none = await instance.runOne(
			task({ kind: 'workload.invoke', input: { method: 'GET', path: '/', headers: {}, timeoutSeconds: 5 } }, 'wl_w'),
			targets(app('wl_w', 'none')),
			new AbortController().signal,
		);
		expect(none.error).toMatch(/no port/);
		const slow = await instance.runOne(
			task({ kind: 'workload.invoke', input: { method: 'GET', path: '/', headers: {}, timeoutSeconds: 1 } }, 'wl_app'),
			targets(app()),
			new AbortController().signal,
		);
		expect(slow).toMatchObject({ ok: false });
		expect(slow.error).toMatch(/No answer in time/);
	});

	test('function.invoke honours a cron timeout', async () => {
		const hang = (async (_url: string, init: RequestInit) =>
			new Promise<Response>((_, reject) => {
				init.signal?.addEventListener('abort', () => reject(new Error('The operation timed out.')));
			})) as unknown as typeof fetch;
		const { instance } = runner({ fetch: hang });
		const started = Date.now();
		const result = await instance.runOne(
			task({ kind: 'function.invoke', input: { method: 'GET', path: '/', headers: {}, timeoutSeconds: 1 } }, 'wl_fn'),
			targets(fn()),
			new AbortController().signal,
		);
		expect(result.ok).toBe(false);
		expect(Date.now() - started).toBeLessThan(5_000);
	});
});

describe('NodeTaskRunner: database calls (database.call)', () => {
	test('fetches the owner from the activation and runs the call over loopback', async () => {
		const seen: Array<{ port: number; username: string; adapter: string; statements: string[] }> = [];
		const instance = new NodeTaskRunner({
			controlUrl: 'https://control.test',
			nodeToken: 'tok',
			socketDir: '/run/yoal/workloads',
			fetchActivation: async (id) => ({ workloadId: id, env: { POSTGRES_USER: 'app', POSTGRES_PASSWORD: 'pw', POSTGRES_DB: 'appdb' } }) as never,
			connectDatabase: (options) => ({
				run: async (statements) => {
					seen.push({ port: options.port, username: options.username, adapter: options.adapter, statements: statements.map((item) => item.text) });
					return [{ result: 3 }];
				},
				close: async () => undefined,
			}),
		});
		const result = await instance.runOne(
			task({ kind: 'database.call', input: { engine: 'postgres', function: 'public.refresh', args: [1], mode: 'select', timeoutSeconds: 30, resultBytes: 1024 } }, 'db_1'),
			targets(database()),
			new AbortController().signal,
		);
		expect(result).toMatchObject({ ok: true, result: { rowCount: 1, row: { result: 3 }, truncated: false } });
		expect(seen).toEqual([
			{ port: 15432, username: 'app', adapter: 'postgres', statements: ['SET LOCAL statement_timeout = 30000', 'SELECT "public"."refresh"($1) AS result'] },
		]);
		const wrong = await instance.runOne(
			task({ kind: 'database.call', input: { engine: 'mysql', function: 'x', args: [], mode: 'select', timeoutSeconds: 30, resultBytes: 0 } }, 'db_1'),
			targets(database()),
			new AbortController().signal,
		);
		expect(wrong.error).toMatch(/is postgres, not mysql/);
	});
});

describe('NodeTaskRunner: the loop', () => {
	test('keeps leasing while a slow task runs, and reports the fast one first', async () => {
		const leases = [
			{ tasks: [{ id: 'ntk_slow', targetId: 'wl_app', kind: 'workload.invoke', input: { method: 'GET', path: '/slow', headers: {}, timeoutSeconds: 60 } }], leaseSeconds: 90 },
			{ tasks: [{ id: 'ntk_fast', targetId: 'wl_app', kind: 'workload.invoke', input: { method: 'GET', path: '/fast', headers: {}, timeoutSeconds: 60 } }], leaseSeconds: 90 },
		];
		const reported: string[] = [];
		let releaseSlow!: () => void;
		const controller = new AbortController();
		const fetchFake = (async (url: string, init: RequestInit) => {
			if (url.includes('/api/agent/tasks/lease')) {
				const next = leases.shift();
				if (next) return Response.json(next);
				// Nothing more: hold the long-poll until shutdown, like the control plane.
				return new Promise<Response>((resolve) => init.signal?.addEventListener('abort', () => resolve(Response.json({ tasks: [], leaseSeconds: 90 }))));
			}
			if (url.includes('/api/agent/tasks/result')) {
				const body = JSON.parse(String(init.body)) as { results: Array<{ id: string; ok: boolean }> };
				for (const item of body.results) reported.push(`${item.id}:${item.ok}`);
				if (reported.length === 2) controller.abort();
				return Response.json({ ok: true });
			}
			if (url.endsWith('/slow')) {
				await new Promise<void>((resolve) => (releaseSlow = resolve));
				return new Response('slow');
			}
			// The fast request lets the slow one finish once it has been reported.
			setTimeout(() => releaseSlow?.(), 20);
			return new Response('fast');
		}) as unknown as typeof fetch;
		const { instance } = runner({ fetch: fetchFake });
		const state = { workloads: [app()] } as never;
		await instance.run(() => state, controller.signal);
		expect(reported).toEqual(['ntk_fast:true', 'ntk_slow:true']);
		expect(instance.running).toBe(0);
	});

	test('stops leasing at the in-flight cap until a task finishes', async () => {
		let leased = 0;
		const releases: Array<() => void> = [];
		const controller = new AbortController();
		const fetchFake = (async (url: string, init: RequestInit) => {
			if (url.includes('/api/agent/tasks/lease')) {
				leased += 1;
				if (leased > 3) {
					controller.abort();
					return Response.json({ tasks: [], leaseSeconds: 90 });
				}
				return Response.json({ tasks: [{ id: `ntk_${leased}`, targetId: 'wl_app', kind: 'workload.invoke', input: { method: 'GET', path: '/', headers: {}, timeoutSeconds: 60 } }], leaseSeconds: 90 });
			}
			if (url.includes('/api/agent/tasks/result')) return Response.json({ ok: true });
			return new Promise<Response>((resolve, reject) => {
				releases.push(() => resolve(new Response('ok')));
				init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
			});
		}) as unknown as typeof fetch;
		const instance = new NodeTaskRunner({
			controlUrl: 'https://control.test',
			nodeToken: 'tok',
			socketDir: '/run',
			fetchActivation: async () => ({ env: {} }) as never,
			fetch: fetchFake,
			maxInFlight: 2,
		});
		const state = { workloads: [app()] } as never;
		const loop = instance.run(() => state, controller.signal);
		await Bun.sleep(50);
		// Two leased and running; the third lease waits for a free slot.
		expect(leased).toBe(2);
		expect(instance.running).toBe(2);
		releases[0]!();
		await Bun.sleep(50);
		expect(leased).toBeGreaterThanOrEqual(3);
		controller.abort();
		await loop;
		expect(instance.running).toBe(0);
	});
});
