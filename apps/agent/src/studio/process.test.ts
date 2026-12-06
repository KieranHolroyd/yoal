import { afterEach, describe, expect, test } from 'bun:test';
import { STUDIO_SESSION_HEADER, type DatabaseStudioActivation } from '@yoal/contracts';
import { decodeEvents, type StudioEvent } from '@yoal/studio/protocol';
import { runStudioProcess, type StudioProcess, type StudioProcessOptions } from './process.ts';
import { tempSocket, testActivation, trackedFake } from './test-support.ts';

const SESSION = 'dss_AAAAAAAAAAAAAAAA';

const quiet = () => undefined;
const running: StudioProcess[] = [];

async function start(options: Partial<StudioProcessOptions> = {}) {
	const fake = trackedFake();
	const proc = await runStudioProcess({
		socketPath: tempSocket(),
		loaders: fake.loaders,
		exit: quiet,
		log: quiet,
		...options,
	});
	running.push(proc);
	const call = (path: string, init: RequestInit = {}) =>
		fetch(`http://studio${path}`, { ...init, unix: proc.socketPath });
	const put = (activation: DatabaseStudioActivation, id = activation.sessionId) =>
		call(`/sessions/${id}`, {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(activation),
		});
	const op = (name: string, body: unknown, session = SESSION, signal?: AbortSignal) =>
		call(`/v1/${name}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', [STUDIO_SESSION_HEADER]: session },
			body: JSON.stringify(body),
			...(signal ? { signal } : {}),
		});
	return { proc, fake, call, put, op };
}

async function collect(response: Response): Promise<StudioEvent[]> {
	const events: StudioEvent[] = [];
	if (!response.body) return events;
	for await (const event of decodeEvents(response.body)) events.push(event);
	return events;
}

afterEach(async () => {
	await Promise.all(running.splice(0).map((proc) => proc.stop()));
});

describe('studio process', () => {
	test('a read-only session refuses writes', async () => {
		const { put, op } = await start();
		await put(testActivation(SESSION, { readOnly: true }));
		const refused = await op('run', { input: 'delete from items' });
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({ error: { code: 'read_only' } });

		// Once rows have streamed, the refusal is an error event followed by done.
		const events = await collect(await op('run', { input: 'select count; delete from items' }));
		expect(events.map((event) => event.t)).toEqual(['columns', 'rows', 'result', 'error', 'done']);
		expect(events[3]).toMatchObject({ t: 'error', code: 'read_only' });
	});
});
