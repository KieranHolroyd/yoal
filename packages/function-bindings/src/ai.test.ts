import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';

// `cloudflare:workers` exists only inside workerd, so stub it before importing ai.js.
let Ai: new (ctx: unknown, env: Record<string, string>) => {
	run(model: string, input?: unknown, options?: Record<string, unknown>): Promise<unknown>;
};

beforeAll(async () => {
	mock.module('cloudflare:workers', () => ({
		WorkerEntrypoint: class {
			env: unknown;
			constructor(_ctx: unknown, env: unknown) {
				this.env = env;
			}
		},
	}));
	({ Ai } = (await import('./ai.js')) as unknown as { Ai: typeof Ai });
});

const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = ORIGINAL_FETCH;
});

function makeAi() {
	return new Ai({}, { YOAL_AI_URL: 'https://ai.internal', YOAL_AI_KEY: 'k' });
}

function stubFetch() {
	const calls: { url: string; body: string }[] = [];
	globalThis.fetch = (async (url: string, init: { body: string }) => {
		calls.push({ url: String(url), body: init.body });
		return new Response(JSON.stringify({ ok: true }), {
			headers: { 'content-type': 'application/json' },
		});
	}) as unknown as typeof fetch;
	return calls;
}

describe('env.AI.run input handling', () => {
	test('rejects a string input instead of silently dropping it', async () => {
		const calls = stubFetch();
		await expect(makeAi().run('chat-default', 'hello')).rejects.toThrow(TypeError);
		expect(calls).toHaveLength(0);
	});

	test('still forwards object input to the gateway', async () => {
		const calls = stubFetch();
		await makeAi().run('chat-default', { messages: [{ role: 'user', content: 'hi' }] });
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe('https://ai.internal/chat/completions');
		expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
			model: 'chat-default',
			messages: [{ role: 'user', content: 'hi' }],
		});
	});

	test('uses the default empty object when input is omitted', async () => {
		const calls = stubFetch();
		await makeAi().run('chat-default');
		expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ model: 'chat-default' });
	});
});

test('a binding that extends WorkerEntrypoint imports it: workerd has no such global', () => {
	const files = readdirSync(import.meta.dir).filter((name) => name.endsWith('.js'));
	const extending = files.filter((name) =>
		/extends WorkerEntrypoint/.test(readFileSync(`${import.meta.dir}/${name}`, 'utf8')),
	);
	expect(extending).toContain('ai.js');
	for (const name of extending)
		expect(readFileSync(`${import.meta.dir}/${name}`, 'utf8')).toMatch(
			/^import \{ WorkerEntrypoint \} from 'cloudflare:workers';$/m,
		);
});
