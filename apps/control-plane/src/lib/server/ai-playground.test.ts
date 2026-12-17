import { describe, expect, test } from 'bun:test';
import type { Principal } from '@yoal/contracts';
import {
	gatewayChatBody,
	gatewayInvokeBody,
	handlePlaygroundInvoke,
	handlePlaygroundStream,
	PLAYGROUND_MAX_BODY_BYTES,
	type AiPlaygroundDeps
} from './ai-playground.ts';

const principal = { kind: 'user', userId: 'usr_1', orgId: 'org_1' } as unknown as Principal;

interface Seen {
	url?: string;
	init?: RequestInit;
}

function deps(overrides: Partial<AiPlaygroundDeps> = {}, upstream?: () => Response | Promise<Response>) {
	const seen: Seen = {};
	const value: AiPlaygroundDeps = {
		enabled: () => true,
		canInvoke: () => true,
		gatewayUrl: () => 'https://ai.example.test/v1/',
		mintToken: async () => 'jwt-token',
		fetch: (async (url: string | URL | Request, init?: RequestInit) => {
			seen.url = String(url);
			seen.init = init;
			return upstream
				? upstream()
				: new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
						headers: { 'content-type': 'text/event-stream' }
					});
		}) as typeof fetch,
		...overrides
	};
	return { value, seen };
}

const post = (body: unknown) =>
	new Request('https://dash.example.test/ai/playground/stream', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: typeof body === 'string' ? body : JSON.stringify(body)
	});

const valid = { model: 'yoal/qwen3-4b', messages: [{ role: 'user', content: 'Hello' }] };

async function errorOf(response: Response) {
	return ((await response.json()) as { error: { message: string; code: string } }).error;
}

describe('handlePlaygroundStream', () => {
	test('refuses without a session, when AI is off, and without ai:invoke', async () => {
		const { value } = deps();
		expect((await handlePlaygroundStream(value, { principal: undefined, request: post(valid) })).status).toBe(401);
		const off = deps({ enabled: () => false }).value;
		expect((await handlePlaygroundStream(off, { principal, request: post(valid) })).status).toBe(404);
		const denied = deps({ canInvoke: () => false });
		const response = await handlePlaygroundStream(denied.value, { principal, request: post(valid) });
		expect(response.status).toBe(403);
		expect((await errorOf(response)).message).toContain('ai:invoke');
		expect(denied.seen.url).toBeUndefined();
	});

	test('rejects malformed and oversized bodies', async () => {
		const { value, seen } = deps();
		expect((await handlePlaygroundStream(value, { principal, request: post('not json') })).status).toBe(400);
		const missing = await handlePlaygroundStream(value, { principal, request: post({ model: 'x', messages: [] }) });
		expect(missing.status).toBe(400);
		expect((await errorOf(missing)).message).toContain('messages');
		const huge = { ...valid, messages: [{ role: 'user', content: 'x'.repeat(PLAYGROUND_MAX_BODY_BYTES) }] };
		expect((await handlePlaygroundStream(value, { principal, request: post(huge) })).status).toBe(413);
		expect(seen.url).toBeUndefined();
	});

	test('streams the gateway answer with the minted token and usage requested', async () => {
		const { value, seen } = deps();
		const response = await handlePlaygroundStream(value, {
			principal,
			request: post({ ...valid, temperature: 0.2, max_tokens: 64 })
		});
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('text/event-stream');
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.text()).toContain('"content":"hi"');
		expect(seen.url).toBe('https://ai.example.test/v1/chat/completions');
		const headers = new Headers(seen.init?.headers);
		expect(headers.get('authorization')).toBe('Bearer jwt-token');
		const sent = JSON.parse(String(seen.init?.body));
		expect(sent).toEqual({
			model: 'yoal/qwen3-4b',
			messages: [{ role: 'user', content: 'Hello' }],
			stream: true,
			stream_options: { include_usage: true },
			temperature: 0.2,
			max_tokens: 64
		});
	});

	test('passes the gateway error through in the OpenAI shape', async () => {
		const { value } = deps({}, () =>
			Response.json({ error: { message: 'Model not found', code: 'model_not_found' } }, { status: 404 })
		);
		const response = await handlePlaygroundStream(value, { principal, request: post(valid) });
		expect(response.status).toBe(404);
		expect(await errorOf(response)).toEqual({ message: 'Model not found', code: 'model_not_found' });
	});

	test('reports an unreachable gateway and a failed token', async () => {
		const unreachable = deps({
			fetch: (async () => {
				throw new Error('ECONNREFUSED');
			}) as unknown as typeof fetch
		}).value;
		const response = await handlePlaygroundStream(unreachable, { principal, request: post(valid) });
		expect(response.status).toBe(502);
		expect((await errorOf(response)).message).toContain('ECONNREFUSED');

		const noToken = deps({
			mintToken: async () => {
				throw new Error('no key');
			}
		}).value;
		expect((await handlePlaygroundStream(noToken, { principal, request: post(valid) })).status).toBe(503);
	});
});

describe('gatewayChatBody', () => {
	test('omits unset parameters', () => {
		expect(gatewayChatBody({ model: 'm', messages: [{ role: 'user', content: 'x' }] })).toEqual({
			model: 'm',
			messages: [{ role: 'user', content: 'x' }],
			stream: true,
			stream_options: { include_usage: true }
		});
	});
});

describe('handlePlaygroundInvoke', () => {
	const invokeJson = (body: unknown) =>
		new Request('https://dash.example.test/ai/playground/invoke', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});

	test('proxies multipart image uploads to /moderations and /read with the minted token', async () => {
		const { value, seen } = deps({}, () =>
			Response.json({
				id: 'modr_1',
				model: 'yoal/nsfw',
				results: [{ flagged: false, categories: { sexual: false }, category_scores: { sexual: 0.02 } }]
			})
		);
		const form = new FormData();
		form.set('task', 'moderate');
		form.set('model', 'yoal/nsfw');
		form.set('threshold', '0.6');
		form.set('file', new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'sample.png');

		const res = await handlePlaygroundInvoke(value, {
			principal,
			request: new Request('https://dash.example.test/ai/playground/invoke', { method: 'POST', body: form })
		});
		expect(res.status).toBe(200);
		expect(seen.url).toBe('https://ai.example.test/v1/moderations');
		expect(new Headers(seen.init?.headers).get('authorization')).toBe('Bearer jwt-token');
		expect(seen.init?.body).toBeInstanceOf(FormData);
		const forwarded = seen.init?.body as FormData;
		expect(forwarded.get('model')).toBe('yoal/nsfw');
		expect(forwarded.get('threshold')).toBe('0.6');
		expect(forwarded.get('file')).toBeInstanceOf(Blob);
		const json = (await res.json()) as { results: Array<{ flagged: boolean }> };
		expect(json.results[0]?.flagged).toBe(false);
	});

	test('proxies speak JSON to /audio/speech and returns audio bytes with duration header', async () => {
		const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x01]);
		const { value, seen } = deps({}, () =>
			new Response(wav, {
				status: 200,
				headers: { 'content-type': 'audio/wav', 'x-yoal-audio-seconds': '1.25' }
			})
		);
		const res = await handlePlaygroundInvoke(value, {
			principal,
			request: invokeJson({ task: 'speak', model: 'tts', input: 'Hello world', voice: 'af_heart', speed: 1.1 })
		});
		expect(res.status).toBe(200);
		expect(seen.url).toBe('https://ai.example.test/v1/audio/speech');
		expect(res.headers.get('content-type')).toBe('audio/wav');
		expect(res.headers.get('x-yoal-audio-seconds')).toBe('1.25');
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(wav);
	});

	test('maps JSON tasks (embed, rerank, moderate URL) and rejects invalid tasks/auth', async () => {
		expect(gatewayInvokeBody({ task: 'moderate', model: 'nsfw', url: 'https://a.test/i.png', threshold: 0.5 })).toEqual({
			model: 'nsfw',
			input: [{ type: 'image_url', image_url: { url: 'https://a.test/i.png' } }],
			threshold: 0.5
		});
		expect(gatewayInvokeBody({ task: 'embed', model: 'bge', input: ['one', 'two'] })).toEqual({
			model: 'bge',
			input: ['one', 'two']
		});
		expect(
			gatewayInvokeBody({ task: 'rerank', model: 'reranker', query: 'q', documents: ['a', 'b'], top_n: 1 })
		).toEqual({
			model: 'reranker',
			query: 'q',
			documents: ['a', 'b'],
			top_n: 1
		});

		const { value } = deps();
		expect((await handlePlaygroundInvoke(value, { principal: undefined, request: invokeJson({ task: 'embed', model: 'm', input: ['a'] }) })).status).toBe(401);
		expect((await handlePlaygroundInvoke(value, { principal, request: invokeJson({ task: 'unknown', model: 'm' }) })).status).toBe(400);
	});
});
