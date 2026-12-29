import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import type { AiGatewayDesired } from '@yoal/contracts';
import { AiGatewayApp } from './server.ts';

function sha256(s: string): string {
	return createHash('sha256').update(s).digest('hex');
}

function makeEs256Jwt(
	privateKey: KeyObject,
	kid: string,
	payload: Record<string, unknown>,
): string {
	const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid })).toString('base64url');
	const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
	const sig = cryptoSign('sha256', Buffer.from(`${header}.${body}`), {
		key: privateKey,
		dsaEncoding: 'ieee-p1363',
	}).toString('base64url');
	return `${header}.${body}.${sig}`;
}

function buildTestState(rawKey: string, jwk: Record<string, unknown>, overrides: Partial<AiGatewayDesired> = {}): AiGatewayDesired {
	return {
		host: 'ai.sites.test',
		gatewayCount: 1,
		jwks: [jwk],
		directRoutes: [],
		providers: [],
		aliases: [],
		routes: [
			{
				routeName: 'org_1/chat-4b',
				shortName: 'chat-4b',
				scope: 'dedicated',
				orgId: 'org_1',
				serverId: 'ais_chat1',
				modelName: 'qwen3-4b',
				engine: 'llama.cpp',
				protocol: 'openai',
				tasks: ['chat'],
				supportsResponses: false,
				disabledOrgIds: [],
				perOrgConcurrency: 4,
				copies: [
					{
						copyId: 'ais_chat1',
						serverId: 'ais_chat1',
						upstreamUrl: 'http://fake-llama',
						status: 'ready',
						idleMode: 'always',
						coldStartTimeoutSeconds: 30,
						maxConcurrency: 4,
					},
				],
			},
			{
				routeName: 'org_1/embed-small',
				shortName: 'embed-small',
				scope: 'dedicated',
				orgId: 'org_1',
				serverId: 'ais_tei1',
				modelName: 'bge-small-en',
				engine: 'tei',
				protocol: 'tei',
				tasks: ['embed', 'rerank'],
				supportsResponses: false,
				disabledOrgIds: [],
				perOrgConcurrency: 4,
				copies: [
					{
						copyId: 'ais_tei1',
						serverId: 'ais_tei1',
						upstreamUrl: 'http://fake-tei',
						status: 'ready',
						idleMode: 'always',
						coldStartTimeoutSeconds: 30,
						maxConcurrency: 4,
					},
				],
			},
			{
				routeName: 'yoal/nsfw',
				shortName: 'nsfw',
				scope: 'shared',
				orgId: null,
				serverId: 'ais_nsfw_shared',
				modelName: 'nsfw',
				engine: 'yoal-tasks',
				protocol: 'yoal-tasks',
				tasks: ['moderate'],
				supportsResponses: false,
				disabledOrgIds: [],
				perOrgConcurrency: 2,
				copies: [
					{
						copyId: 'ais_nsfw_shared',
						serverId: 'ais_nsfw_shared',
						upstreamUrl: 'http://fake-nsfw',
						status: 'stopped',
						idleMode: 'stop',
						coldStartTimeoutSeconds: 5,
						maxConcurrency: 4,
					},
				],
			},
			{
				routeName: 'org_1/ocr-1',
				shortName: 'ocr-1',
				scope: 'dedicated',
				orgId: 'org_1',
				serverId: 'ais_ocr1',
				modelName: 'pp-ocrv5',
				engine: 'yoal-tasks',
				protocol: 'yoal-tasks',
				tasks: ['read'],
				supportsResponses: false,
				disabledOrgIds: [],
				perOrgConcurrency: 4,
				copies: [
					{
						copyId: 'ais_ocr1',
						serverId: 'ais_ocr1',
						upstreamUrl: 'http://fake-ocr',
						status: 'ready',
						idleMode: 'always',
						coldStartTimeoutSeconds: 30,
						maxConcurrency: 4,
					},
				],
			},
			{
				routeName: 'org_1/tts-1',
				shortName: 'tts-1',
				scope: 'dedicated',
				orgId: 'org_1',
				serverId: 'ais_tts1',
				modelName: 'kokoro-82m',
				engine: 'yoal-tasks',
				protocol: 'yoal-tasks',
				tasks: ['speak'],
				supportsResponses: false,
				disabledOrgIds: [],
				perOrgConcurrency: 4,
				copies: [
					{
						copyId: 'ais_tts1',
						serverId: 'ais_tts1',
						upstreamUrl: 'http://fake-tts',
						status: 'ready',
						idleMode: 'always',
						coldStartTimeoutSeconds: 30,
						maxConcurrency: 4,
					},
				],
			},
		],
		keys: [
			{
				id: 'ak_1',
				orgId: 'org_1',
				projectId: 'prj_1',
				hash: sha256(rawKey),
				hashScheme: 'sha256',
				models: ['*'],
				allowedCidrs: [],
				expiresAt: null,
				limits: {
					rpm: 100,
					tpm: 100_000,
					maxConcurrency: 10,
					dailyTokenBudget: null,
					monthlyTokenBudget: null,
					dailyRequestBudget: null,
					maxRequestBytes: 20 * 1024 * 1024,
				},
				spentTokensToday: 0,
				spentTokensMonth: 0,
				spentRequestsToday: 0,
			},
		],
		digest: '1'.repeat(64),
		...overrides,
	};
}

describe('AiGatewayApp (N2)', () => {
	const kp = generateKeyPairSync('ec', { namedCurve: 'P-256' });
	const pubJwk = { ...(kp.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'kid_1' };
	const rawKey = 'yoal_ai_testkey_0123456789abcdef';

	test('authenticates yoal_ai_ keys and ES256 workload JWTs, filters /v1/models, rejects bad tokens', async () => {
		const app = new AiGatewayApp(buildTestState(rawKey, pubJwk));

		// Missing key -> 401
		const noAuth = await app.handle(new Request('http://ai.sites.test/v1/models'));
		expect(noAuth.status).toBe(401);

		// Valid yoal_ai_ key -> lists org + shared models
		const okRes = await app.handle(
			new Request('http://ai.sites.test/v1/models', { headers: { authorization: `Bearer ${rawKey}` } }),
		);
		expect(okRes.status).toBe(200);
		const listed = (await okRes.json()) as { data: Array<{ id: string }> };
		expect(listed.data.map((m) => m.id)).toContain('yoal/nsfw');
		expect(listed.data.map((m) => m.id)).toContain('org_1/chat-4b');

		// Valid ES256 workload JWT with aud='ai'
		const jwt = makeEs256Jwt(kp.privateKey, 'kid_1', {
			aud: 'ai',
			org_id: 'org_1',
			project_id: 'prj_wl',
			exp: Math.floor(Date.now() / 1000) + 3600,
		});
		const jwtOk = await app.handle(
			new Request('http://ai.sites.test/v1/models', { headers: { authorization: `Bearer ${jwt}` } }),
		);
		expect(jwtOk.status).toBe(200);

		// Wrong audience -> 403
		const badAud = makeEs256Jwt(kp.privateKey, 'kid_1', {
			aud: 'registry',
			org_id: 'org_1',
			exp: Math.floor(Date.now() / 1000) + 3600,
		});
		const jwtFail = await app.handle(
			new Request('http://ai.sites.test/v1/models', { headers: { authorization: `Bearer ${badAud}` } }),
		);
		expect(jwtFail.status).toBe(403);
	});

	test('streams /v1/chat/completions with include_usage injection/stripping and rejects /v1/responses on llama.cpp', async () => {
		let sawIncludeUsage = false;
		const mockFetch = (async (url: string | URL, init?: RequestInit) => {
			if (String(url) === 'http://fake-llama/v1/chat/completions') {
				const sent = JSON.parse(String(init?.body ?? '{}'));
				sawIncludeUsage = sent.stream_options?.include_usage === true;
				const enc = new TextEncoder();
				const stream = new ReadableStream({
					start(ctrl) {
						ctrl.enqueue(enc.encode('data: {"id":"c1","choices":[{"delta":{"content":"hello"}}]}\n\n'));
						ctrl.enqueue(enc.encode('data: {"id":"c1","choices":[],"usage":{"prompt_tokens":15,"completion_tokens":5}}\n\n'));
						ctrl.enqueue(enc.encode('data: [DONE]\n\n'));
						ctrl.close();
					},
				});
				return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
			}
			return new Response('not found', { status: 404 });
		}) as unknown as typeof fetch;

		const app = new AiGatewayApp(buildTestState(rawKey, pubJwk), { fetchFn: mockFetch });

		// `/v1/responses` rejected on llama.cpp (Q6)
		const respErr = await app.handle(
			new Request('http://ai.sites.test/v1/responses', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'chat-4b', input: 'hi' }),
			}),
		);
		expect(respErr.status).toBe(400);
		expect(((await respErr.json()) as { error: { code: string } }).error.code).toBe('unsupported_endpoint');

		// Streaming chat completion without client stream_options.include_usage
		const res = await app.handle(
			new Request('http://ai.sites.test/v1/chat/completions', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'chat-4b', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
			}),
		);
		expect(res.status).toBe(200);
		expect(sawIncludeUsage).toBe(true);
		const sseBody = await res.text();
		expect(sseBody).toContain('"content":"hello"');
		// Synthetic usage-only chunk stripped because caller did not ask for include_usage
		expect(sseBody).not.toContain('"prompt_tokens":15');

		const records = app.usage.drain();
		expect(records).toHaveLength(1);
		expect(records[0]!.inputTokens).toBe(15);
		expect(records[0]!.outputTokens).toBe(5);
	});

	test('wakes stopped shared yoal/nsfw on first /v1/moderations request, never emits sexual/minors, and blocks SSRF', async () => {
		let wokeIds: string[] = [];
		let nsfwAwake = false;
		const mockFetch = (async (url: string | URL) => {
			const u = String(url);
			if (u === 'http://fake-nsfw/healthz') {
				return new Response(nsfwAwake ? '{"ok":true}' : 'starting', { status: nsfwAwake ? 200 : 503 });
			}
			if (u === 'http://fake-nsfw/tasks/classify-image') {
				return Response.json({
					model: 'nsfw',
					scores: { normal: 0.08, nsfw: 0.92 },
					flagged: true,
					flagged_labels: ['nsfw'],
					threshold: 0.7,
				});
			}
			return new Response('not found', { status: 404 });
		}) as unknown as typeof fetch;

		const app = new AiGatewayApp(buildTestState(rawKey, pubJwk), {
			fetchFn: mockFetch,
			wakePollIntervalMs: 10,
			onWake: async (serverId) => {
				wokeIds.push(serverId);
				setTimeout(() => {
					nsfwAwake = true;
				}, 20);
			},
		});

		// First request wakes stopped `yoal/nsfw` and succeeds transparently!
		const modRes = await app.handle(
			new Request('http://ai.sites.test/v1/moderations', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({
					model: 'yoal/nsfw',
					input: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }],
				}),
			}),
		);
		expect(modRes.status).toBe(200);
		expect(wokeIds).toEqual(['ais_nsfw_shared']);
		expect(modRes.headers.get('x-yoal-categories')).toBe('sexual');
		const modBody = (await modRes.json()) as {
			results: Array<{ flagged: boolean; categories: Record<string, boolean>; category_scores: Record<string, number> }>;
		};
		expect(modBody.results[0]!.flagged).toBe(true);
		expect(modBody.results[0]!.categories).toEqual({ sexual: true });
		expect(modBody.results[0]!.categories['sexual/minors']).toBeUndefined();

		// SSRF guard blocks metadata / loopback URLs
		const ssrfRes = await app.handle(
			new Request('http://ai.sites.test/v1/moderations', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({
					model: 'yoal/nsfw',
					input: [{ type: 'image_url', image_url: { url: 'http://169.254.169.254/latest/meta-data/' } }],
				}),
			}),
		);
		expect(ssrfRes.status).toBe(400);
		expect(await ssrfRes.text()).toContain('egress guard');
	});

	test('translates TEI /v1/embeddings, /v1/read OCR, /v1/audio/speech and enforces budgets/rate limits', async () => {
		const mockFetch = (async (url: string | URL) => {
			const u = String(url);
			if (u === 'http://fake-tei/embed') return Response.json([[0.1, 0.2, 0.3]]);
			if (u === 'http://fake-ocr/tasks/ocr') {
				return Response.json({
					pages: [{ index: 1, width: 100, height: 100, text: 'Hello', markdown: 'Hello', blocks: [] }],
					usage: { pages: 2 },
				});
			}
			if (u === 'http://fake-tts/tasks/speak') {
				return new Response(new Uint8Array([82, 73, 70, 70]), {
					status: 200,
					headers: { 'content-type': 'audio/wav', 'x-yoal-audio-seconds': '3.5' },
				});
			}
			return new Response('not found', { status: 404 });
		}) as unknown as typeof fetch;

		const state = buildTestState(rawKey, pubJwk);
		state.keys[0]!.limits.rpm = 3;
		const app = new AiGatewayApp(state, { fetchFn: mockFetch });

		// 1. TEI embeddings translation
		const emb = await app.handle(
			new Request('http://ai.sites.test/v1/embeddings', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'embed-small', input: 'hello world' }),
			}),
		);
		expect(emb.status).toBe(200);
		expect(((await emb.json()) as { data: Array<{ embedding: number[] }> }).data[0]!.embedding).toEqual([0.1, 0.2, 0.3]);

		// 2. /v1/read OCR
		const rd = await app.handle(
			new Request('http://ai.sites.test/v1/read', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'ocr-1', input: { data: Buffer.from('%PDF-1.4').toString('base64'), mime: 'application/pdf' } }),
			}),
		);
		expect(rd.status).toBe(200);
		expect(((await rd.json()) as { usage: { pages: number } }).usage.pages).toBe(2);

		// 3. /v1/audio/speech TTS
		const sp = await app.handle(
			new Request('http://ai.sites.test/v1/audio/speech', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'tts-1', input: 'Hello from Yoal' }),
			}),
		);
		expect(sp.status).toBe(200);
		expect(sp.headers.get('content-type')).toBe('audio/wav');

		// 4. 4th request in same minute hits RPM limit (3) -> 429 rate_limited
		const limited = await app.handle(
			new Request('http://ai.sites.test/v1/embeddings', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'embed-small', input: 'fourth' }),
			}),
		);
		expect(limited.status).toBe(429);
		expect(limited.headers.get('x-ratelimit-limit-requests')).toBe('3');
	});

	test('N3: translates OpenAI chat/tools/streaming to Anthropic Messages and falls back via alias when local server is down', async () => {
		let seenAnthropicReq: Record<string, unknown> | null = null;
		let seenAnthropicHeaders: Record<string, string> = {};
		let localCalls = 0;

		const mockFetch = (async (input: string | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.startsWith('http://fake-llama')) {
				localCalls++;
				return new Response('local server overloaded', { status: 503 });
			}
			if (url === 'https://api.anthropic.com/v1/messages') {
				seenAnthropicReq = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
				seenAnthropicHeaders = (init?.headers ?? {}) as Record<string, string>;
				if (seenAnthropicReq.stream === true) {
					const sse = [
						'event: message_start',
						'data: {"type":"message_start","message":{"id":"msg_stream_1","usage":{"input_tokens":14,"cache_read_input_tokens":4}}}',
						'',
						'event: content_block_start',
						'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
						'',
						'event: content_block_delta',
						'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello "}}',
						'',
						'event: content_block_start',
						'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_weather","input":{}}}',
						'',
						'event: content_block_delta',
						'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\"London\\"}"}}',
						'',
						'event: message_delta',
						'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}',
						'',
						'event: message_stop',
						'data: {"type":"message_stop"}',
						'',
					].join('\n');
					return new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(new TextEncoder().encode(sse));
								controller.close();
							},
						}),
						{ status: 200, headers: { 'content-type': 'text/event-stream' } },
					);
				}
				return Response.json({
					id: 'msg_nonstream_1',
					type: 'message',
					role: 'assistant',
					content: [
						{ type: 'text', text: 'Checking London.' },
						{ type: 'tool_use', id: 'toolu_99', name: 'get_weather', input: { city: 'London' } },
					],
					stop_reason: 'tool_use',
					usage: { input_tokens: 20, output_tokens: 12, cache_read_input_tokens: 5 },
				});
			}
			if (url === 'https://api.openai.com/v1/responses') {
				return Response.json({ id: 'resp_1', output_text: 'ok', usage: { input_tokens: 6, output_tokens: 3 } });
			}
			return new Response('unexpected', { status: 500 });
		}) as unknown as typeof fetch;

		const state = buildTestState(rawKey, pubJwk, {
			providers: [
				{
					id: 'aipc_anth1',
					orgId: 'org_1',
					name: 'anthropic',
					kind: 'anthropic',
					baseUrl: 'https://api.anthropic.com',
					apiKey: 'sk-ant-test-secret',
					models: ['claude-sonnet-4-20250514'],
					defaultHeaders: {},
					supportsResponses: false,
				},
				{
					id: 'aipc_oai1',
					orgId: 'org_1',
					name: 'openai',
					kind: 'openai-compatible',
					baseUrl: 'https://api.openai.com/v1',
					apiKey: 'sk-oai-test-secret',
					models: ['gpt-4.1-mini'],
					defaultHeaders: { 'x-custom': 'yoal' },
					supportsResponses: true,
				},
			],
			aliases: [
				{
					id: 'aia_chatdef',
					orgId: 'org_1',
					name: 'chat-default',
					routeName: 'org_1/chat-default',
					targets: [
						{ route: 'org_1/chat-4b', weight: 1 },
						{ route: 'org_1/anthropic/claude-sonnet-4-20250514', weight: 1 },
					],
					fallbackOn: ['unavailable', 'overloaded', 'timeout', 'rate_limited'],
					timeoutMs: 10_000,
				},
			],
		});

		const app = new AiGatewayApp(state, { fetchFn: mockFetch });

		// 1. /v1/models lists aliases and provider allowlisted models
		const modelsRes = await app.handle(
			new Request('http://ai.sites.test/v1/models', {
				headers: { authorization: `Bearer ${rawKey}` },
			}),
		);
		const modelIds = ((await modelsRes.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);
		expect(modelIds).toContain('chat-default');
		expect(modelIds).toContain('org_1/anthropic/claude-sonnet-4-20250514');
		expect(modelIds).toContain('org_1/openai/gpt-4.1-mini');

		// 2. Alias fallback: local chat-4b returns 503 -> falls back to Anthropic with tools & usage
		const fallbackRes = await app.handle(
			new Request('http://ai.sites.test/v1/chat/completions', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({
					model: 'chat-default',
					messages: [
						{ role: 'system', content: 'Be terse.' },
						{
							role: 'user',
							content: [
								{ type: 'text', text: 'Weather in London?' },
								{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
							],
						},
					],
					tools: [
						{
							type: 'function',
							function: {
								name: 'get_weather',
								description: 'Get weather',
								parameters: { type: 'object', properties: { city: { type: 'string' } } },
							},
						},
					],
				}),
			}),
		);
		expect(fallbackRes.status).toBe(200);
		expect(localCalls).toBe(1);
		expect(fallbackRes.headers.get('x-yoal-fallback-from')).toBe('org_1/chat-4b');
		expect(fallbackRes.headers.get('x-yoal-route')).toBe('org_1/anthropic/claude-sonnet-4-20250514');
		expect(seenAnthropicHeaders['x-api-key']).toBe('sk-ant-test-secret');
		expect(seenAnthropicReq!.system).toBe('Be terse.');
		const payload = (await fallbackRes.json()) as {
			choices: Array<{ finish_reason: string; message: { content: string; tool_calls: Array<{ function: { name: string } }> } }>;
			usage: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens: number } };
		};
		expect(payload.choices[0]!.finish_reason).toBe('tool_calls');
		expect(payload.choices[0]!.message.tool_calls[0]!.function.name).toBe('get_weather');
		expect(payload.usage.prompt_tokens).toBe(20);
		expect(payload.usage.completion_tokens).toBe(12);
		expect(payload.usage.prompt_tokens_details?.cached_tokens).toBe(5);

		// 3. Anthropic streaming SSE translation with tool_calls + usage chunk
		const streamRes = await app.handle(
			new Request('http://ai.sites.test/v1/chat/completions', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({
					model: 'anthropic/claude-sonnet-4-20250514',
					stream: true,
					stream_options: { include_usage: true },
					messages: [{ role: 'user', content: 'Hi' }],
				}),
			}),
		);
		expect(streamRes.status).toBe(200);
		const sseText = await streamRes.text();
		expect(sseText).toContain('"content":"Hello "');
		expect(sseText).toContain('"name":"get_weather"');
		expect(sseText).toContain('"finish_reason":"tool_calls"');
		expect(sseText).toContain('"prompt_tokens":14');
		expect(sseText).toContain('data: [DONE]');

		// 4. /v1/responses rejected on Anthropic (Q6), allowed on openai-compatible
		const anthResp = await app.handle(
			new Request('http://ai.sites.test/v1/responses', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'anthropic/claude-sonnet-4-20250514', input: 'hi' }),
			}),
		);
		expect(anthResp.status).toBe(400);
		expect(((await anthResp.json()) as { error: { code: string } }).error.code).toBe('unsupported_endpoint');

		const oaiResp = await app.handle(
			new Request('http://ai.sites.test/v1/responses', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'openai/gpt-4.1-mini', input: 'hi' }),
			}),
		);
		expect(oaiResp.status).toBe(200);

		// 5. Provider allowlist enforced
		const disallowed = await app.handle(
			new Request('http://ai.sites.test/v1/chat/completions', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'openai/o3-pro', messages: [{ role: 'user', content: 'hi' }] }),
			}),
		);
		expect(disallowed.status).toBe(403);

		// 6. Usage ledger records winning Anthropic route tokens
		const records = app.usage.drain();
		const anthUsage = records.find((r) => r.route === 'org_1/anthropic/claude-sonnet-4-20250514');
		expect(anthUsage).toBeDefined();
		expect(anthUsage!.inputTokens).toBe(34);
		expect(anthUsage!.outputTokens).toBe(21);
		expect(anthUsage!.cachedTokens).toBe(9);
	});

	test('N4: serves /v1/images/detect and /v1/images/redact via yoal-tasks and enforces block/flag moderation policies on chat', async () => {
		let llmCalls = 0;
		const mockFetch = (async (input: string | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === 'http://fake-detect/tasks/detect-image') {
				return Response.json({
					model: 'yolo-det',
					width: 640,
					height: 480,
					detections: [{ label: 'face', score: 0.94, box: [10, 20, 110, 120] }],
				});
			}
			if (url === 'http://fake-detect/tasks/redact-image') {
				const body = JSON.parse(String(init?.body ?? '{}')) as { mode?: string };
				expect(body.mode).toBe('pixelate');
				return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
					status: 200,
					headers: { 'content-type': 'image/png', 'x-yoal-redacted-count': '1' },
				});
			}
			if (url === 'http://fake-nsfw/tasks/classify-image') {
				return Response.json({
					scores: { normal: 0.04, nsfw: 0.96 },
					flagged: true,
					flagged_labels: ['nsfw'],
					threshold: 0.7,
				});
			}
			if (url === 'http://fake-llama/v1/chat/completions') {
				llmCalls++;
				return Response.json({
					id: 'chatcmpl_ok',
					object: 'chat.completion',
					choices: [{ index: 0, message: { role: 'assistant', content: 'flagged-but-allowed' }, finish_reason: 'stop' }],
					usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
				});
			}
			return new Response('unexpected ' + url, { status: 500 });
		}) as unknown as typeof fetch;

		const state = buildTestState(rawKey, pubJwk);
		// Make yoal/nsfw ready and add a detect route
		state.routes.find((r) => r.routeName === 'yoal/nsfw')!.copies[0]!.status = 'ready';
		state.routes.push({
			routeName: 'org_1/yolo-det',
			shortName: 'yolo-det',
			scope: 'dedicated',
			orgId: 'org_1',
			serverId: 'ais_det1',
			modelName: 'yolo-det',
			engine: 'yoal-tasks',
			protocol: 'yoal-tasks',
			tasks: ['detect'],
			supportsResponses: false,
			disabledOrgIds: [],
			perOrgConcurrency: 4,
			copies: [
				{
					copyId: 'ais_det1',
					serverId: 'ais_det1',
					upstreamUrl: 'http://fake-detect',
					status: 'ready',
					idleMode: 'always',
					coldStartTimeoutSeconds: 30,
					maxConcurrency: 4,
				},
			],
		});
		// Attach blocking moderation policy to the key
		state.keys[0]!.policy = {
			moderation: { input: 'block', output: 'off', model: 'yoal/nsfw', threshold: 0.7 },
			logging: 'off',
			maxImages: 10,
			maxPdfPages: 50,
		};

		const app = new AiGatewayApp(state, { fetchFn: mockFetch });
		const tinyPng = 'data:image/png;base64,iVBORw0KGgo=';

		// 1. /v1/images/detect
		const detRes = await app.handle(
			new Request('http://ai.sites.test/v1/images/detect', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'yolo-det', image_url: tinyPng, labels: ['face'] }),
			}),
		);
		expect(detRes.status).toBe(200);
		const detJson = (await detRes.json()) as { detections: Array<{ label: string; score: number }> };
		expect(detJson.detections[0]!.label).toBe('face');

		// 2. /v1/images/redact (runs inside yoal-tasks, returns redacted PNG bytes)
		const redRes = await app.handle(
			new Request('http://ai.sites.test/v1/images/redact', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'yolo-det', image_url: tinyPng, mode: 'pixelate', labels: ['face'] }),
			}),
		);
		expect(redRes.status).toBe(200);
		expect(redRes.headers.get('content-type')).toBe('image/png');
		expect(redRes.headers.get('x-yoal-redacted-count')).toBe('1');

		// 3. Policy input = block -> blocks chat with flagged image before reaching LLM
		const blockedRes = await app.handle(
			new Request('http://ai.sites.test/v1/chat/completions', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({
					model: 'chat-4b',
					messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: tinyPng } }] }],
				}),
			}),
		);
		expect(blockedRes.status).toBe(400);
		expect(((await blockedRes.json()) as { error: { code: string } }).error.code).toBe('moderation_blocked');
		expect(llmCalls).toBe(0);

		// 4. Switch policy to flag -> lets chat through with x-yoal-moderation-flagged header
		const flaggedState = structuredClone(state);
		flaggedState.keys[0]!.policy!.moderation.input = 'flag';
		flaggedState.digest = 'f'.repeat(64);
		app.reload(flaggedState);

		const flaggedRes = await app.handle(
			new Request('http://ai.sites.test/v1/chat/completions', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({
					model: 'chat-4b',
					messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: tinyPng } }] }],
				}),
			}),
		);
		expect(flaggedRes.status).toBe(200);
		expect(llmCalls).toBe(1);
		expect(flaggedRes.headers.get('x-yoal-moderation-flagged')).toBe('true');
		expect(flaggedRes.headers.get('x-yoal-moderation-categories')).toBe('sexual');
	});

	describe('one bad request does not take a model away, and a block policy never lets unchecked input through (D536)', () => {
		const rawKey = 'yoal_ai_block_1234567890abcdef';
		const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } };

		function setup(options: { policy?: 'block' | 'flag'; llm?: () => Response; classify?: () => Response; copies?: number; model?: string }) {
			const state = buildTestState(rawKey, pubJwk);
			const nsfw = state.routes.find((r) => r.routeName === 'yoal/nsfw')!;
			nsfw.copies[0]!.status = 'ready';
			const chat = state.routes.find((r) => r.routeName === 'org_1/chat-4b')!;
			if (options.copies === 2) chat.copies.push({ ...chat.copies[0]!, copyId: 'copy_2', upstreamUrl: 'http://fake-llama-2' });
			if (options.policy)
				state.keys[0]!.policy = {
					moderation: { input: options.policy, output: 'off', model: options.model ?? 'yoal/nsfw', threshold: 0.7 },
					logging: 'off',
					maxImages: 2,
					maxPdfPages: 50,
				};
			const calls: string[] = [];
			const app = new AiGatewayApp(state, {
				fetchFn: (async (input: string | URL) => {
					calls.push(String(input));
					return String(input).includes('classify-image')
						? (options.classify?.() ?? Response.json({ flagged: false, scores: { nsfw: 0.1 } }))
						: (options.llm?.() ?? Response.json({ choices: [], usage: {} }));
				}) as typeof fetch,
			});
			const post = async (content: unknown, path = '/v1/chat/completions', body?: object) => {
				const res = await app.handle(
					new Request(`http://ai.sites.test${path}`, {
						method: 'POST',
						headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
						body: JSON.stringify({ model: 'chat-4b', ...(body ?? { messages: [{ role: 'user', content }] }) }),
					}),
				);
				const json = (await res.json()) as { error?: { code: string; message: string } };
				return { status: res.status, code: json.error?.code, message: json.error?.message };
			};
			return { post, calls };
		}

		test('an image for a text-only model is a 400, and the next caller is served', async () => {
			let bad = true;
			const { post } = setup({
				llm: () =>
					bad
						? Response.json({ error: { code: 500, message: 'image input is not supported - hint: mmproj' } }, { status: 500 })
						: Response.json({ choices: [], usage: {} }),
			});
			expect(await post([image])).toEqual({
				status: 400,
				code: 'unsupported_input',
				message: 'Model "org_1/chat-4b" does not take images.',
			});
			bad = false;
			expect((await post('hi')).status).toBe(200);
		});

		test('a 5xx rests a copy only when another can take over', async () => {
			let bad = true;
			const llm = () => (bad ? Response.json({ error: { message: 'boom' } }, { status: 500 }) : Response.json({ choices: [], usage: {} }));
			const one = setup({ llm });
			expect(await one.post('hi')).toEqual({ status: 500, code: 'model_unavailable', message: 'boom' });
			bad = false;
			expect((await one.post('hi')).status).toBe(200);

			bad = true;
			const two = setup({ llm, copies: 2 });
			await two.post('hi');
			bad = false;
			await two.post('hi');
			await two.post('hi');
			expect(new Set(two.calls.slice(1))).toEqual(new Set(['http://fake-llama-2/v1/chat/completions']));
		});

		test('block refuses what it could not check; flag lets it through', async () => {
			const down = () => new Response('busy', { status: 503 });
			const blocked = setup({ policy: 'block', classify: down });
			expect(await blocked.post([image])).toMatchObject({ status: 503, code: 'moderation_unavailable' });
			expect(blocked.calls.filter((c) => c.includes('llama'))).toEqual([]);
			expect((await blocked.post('only text')).status).toBe(200);
			expect((await setup({ policy: 'flag', classify: down }).post([image])).status).toBe(200);
			expect((await setup({ policy: 'block', model: 'yoal/gone' }).post([image])).code).toBe('moderation_unavailable');
		});

		test('block checks every image, on every text route, and says when one is unreadable', async () => {
			const { post, calls } = setup({ policy: 'block' });
			expect((await post([image, image])).status).toBe(200);
			expect(calls.filter((c) => c.includes('classify-image')).length).toBe(2);
			expect(await post([image, image, image])).toMatchObject({ status: 400, code: 'invalid_media' });
			const bad = setup({ policy: 'block', classify: () => Response.json({ detail: 'not an image' }, { status: 400 }) });
			expect(await bad.post([image])).toMatchObject({ status: 400, code: 'invalid_media' });
			const flagged = setup({ policy: 'block', classify: () => Response.json({ flagged: true, scores: { nsfw: 0.9 } }) });
			const input = [{ role: 'user', content: [{ type: 'input_image', image_url: image.image_url.url }] }];
			expect((await flagged.post(null, '/v1/responses', { input })).code).toBe('moderation_blocked');
		});
	});

	test('N5: public direct access serves TEI /embed with AI key, refuses admin routes, and enforces opt-in full logging', async () => {
		const mockFetch = (async (input: string | URL) => {
			const url = String(input);
			if (url === 'http://fake-tei/embed') {
				return Response.json([[0.42, 0.58]]);
			}
			if (url === 'http://fake-llama/v1/chat/completions') {
				return Response.json({
					id: 'chatcmpl_log',
					object: 'chat.completion',
					choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
					usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
				});
			}
			return new Response('unexpected ' + url, { status: 500 });
		}) as unknown as typeof fetch;

		const state = buildTestState(rawKey, pubJwk, {
			directRoutes: [
				{
					serverId: 'ais_tei1',
					orgId: 'org_1',
					host: 'ais_tei1.ai.sites.test',
					routeName: 'org_1/embed-small',
					shortName: 'embed-small',
					engine: 'tei',
					upstreamUrl: 'http://fake-tei',
					nativePaths: ['/embed', '/rerank', '/info', '/health'],
					deniedAdminPaths: ['/sleep', '/slots', '/admin/*'],
					status: 'ready',
					idleMode: 'always',
					coldStartTimeoutSeconds: 30,
				},
			],
		});

		const app = new AiGatewayApp(state, { fetchFn: mockFetch });

		// 1. TEI native `/embed` succeeds on public direct host with AI key
		const directOk = await app.handle(
			new Request('http://ais_tei1.ai.sites.test/embed', {
				method: 'POST',
				headers: {
					host: 'ais_tei1.ai.sites.test',
					authorization: `Bearer ${rawKey}`,
					'content-type': 'application/json',
				},
				body: JSON.stringify({ inputs: 'hello direct' }),
			}),
		);
		expect(directOk.status).toBe(200);
		expect(directOk.headers.get('x-yoal-direct')).toBe('true');
		expect(await directOk.json()).toEqual([[0.42, 0.58]]);

		// 2. Engine admin & non-allowlisted paths are refused (AI20)
		for (const badPath of ['/sleep', '/slots', '/admin/reset', '/v1/chat/completions']) {
			const refused = await app.handle(
				new Request(`http://ais_tei1.ai.sites.test${badPath}`, {
					method: 'POST',
					headers: { host: 'ais_tei1.ai.sites.test', authorization: `Bearer ${rawKey}` },
				}),
			);
			expect(refused.status).toBe(403);
			expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('forbidden_path');
		}

		// 3. Logging: default off -> nothing logged; metadata -> no body; full -> body captured
		await app.handle(
			new Request('http://ai.sites.test/v1/chat/completions', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'chat-4b', messages: [{ role: 'user', content: 'secret off' }] }),
			}),
		);
		expect(app.recentLogs).toHaveLength(0);

		const metaState = structuredClone(state);
		metaState.keys[0]!.policy = {
			moderation: { input: 'off', output: 'off', model: 'yoal/nsfw', threshold: 0.7 },
			logging: 'metadata',
			maxImages: 10,
			maxPdfPages: 50,
		};
		metaState.digest = 'a'.repeat(64);
		app.reload(metaState);
		await app.handle(
			new Request('http://ai.sites.test/v1/chat/completions', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'chat-4b', messages: [{ role: 'user', content: 'secret meta' }] }),
			}),
		);
		expect(app.recentLogs).toHaveLength(1);
		expect(app.recentLogs[0]!.loggingMode).toBe('metadata');
		expect(app.recentLogs[0]!.requestBody).toBeUndefined();

		const fullState = structuredClone(metaState);
		fullState.keys[0]!.policy!.logging = 'full';
		fullState.digest = 'b'.repeat(64);
		app.reload(fullState);
		await app.handle(
			new Request('http://ai.sites.test/v1/chat/completions', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'chat-4b', messages: [{ role: 'user', content: 'opted-in body' }] }),
			}),
		);
		expect(app.recentLogs).toHaveLength(2);
		expect(app.recentLogs[1]!.loggingMode).toBe('full');
		expect((app.recentLogs[1]!.requestBody as { messages: Array<{ content: string }> }).messages[0]!.content).toBe('opted-in body');
	});

	test('opt-in exact-match response cache: hit/miss headers, zero upstream cost, TTL, cross-org isolation and policy enforcement (D506)', async () => {
		let now = 10_000_000;
		let llamaCalls = 0;
		let anthropicCalls = 0;
		let teiCalls = 0;
		let moderationFlagged = false;

		const org2Key = 'yoal_ai_org2_key_0123456789abcdef';
		const restrictedKey = 'yoal_ai_restricted_0123456789abcd';
		const modBlockKey = 'yoal_ai_modblock_0123456789abcdef';
		const modFlagKey = 'yoal_ai_modflag_0123456789abcdef0';
		const lowBudgetKey = 'yoal_ai_lowbudget_0123456789abcde';

		const baseState = buildTestState(rawKey, pubJwk, {
			providers: [
				{
					id: 'aipc_anth',
					orgId: 'org_1',
					name: 'anthropic',
					kind: 'anthropic',
					baseUrl: 'http://fake-anthropic',
					apiKey: 'sk-ant-test',
					models: ['claude-3-5-sonnet'],
					defaultHeaders: {},
					supportsResponses: false,
				},
			],
			aliases: [
				{
					id: 'aia_cached',
					orgId: 'org_1',
					name: 'chat-cached',
					routeName: 'org_1/chat-cached',
					targets: [
						{ route: 'org_1/chat-4b', weight: 1 },
						{ route: 'org_1/anthropic/claude-3-5-sonnet', weight: 1 },
					],
					fallbackOn: ['unavailable', 'overloaded', 'timeout', 'rate_limited'],
					timeoutMs: null,
					cache: { enabled: true, ttlSeconds: 60 },
				},
				{
					id: 'aia_uncached',
					orgId: 'org_1',
					name: 'chat-plain',
					routeName: 'org_1/chat-plain',
					targets: [{ route: 'org_1/chat-4b', weight: 1 }],
					fallbackOn: ['unavailable', 'overloaded', 'timeout', 'rate_limited'],
					timeoutMs: null,
					cache: { enabled: false, ttlSeconds: 60 },
				},
				{
					id: 'aia_anth',
					orgId: 'org_1',
					name: 'claude-cached',
					routeName: 'org_1/claude-cached',
					targets: [{ route: 'org_1/anthropic/claude-3-5-sonnet', weight: 1 }],
					fallbackOn: ['unavailable'],
					timeoutMs: null,
					cache: { enabled: true, ttlSeconds: 60 },
				},
				{
					id: 'aia_embed',
					orgId: 'org_1',
					name: 'embed-cached',
					routeName: 'org_1/embed-cached',
					targets: [{ route: 'org_1/embed-small', weight: 1 }],
					fallbackOn: ['unavailable'],
					timeoutMs: null,
					cache: { enabled: true, ttlSeconds: 60 },
				},
				{
					id: 'aia_shared_org1',
					orgId: 'org_1',
					name: 'shared-chat',
					routeName: 'org_1/shared-chat',
					targets: [{ route: 'yoal/shared-chat', weight: 1 }],
					fallbackOn: ['unavailable'],
					timeoutMs: null,
					cache: { enabled: true, ttlSeconds: 60 },
				},
				{
					id: 'aia_shared_org2',
					orgId: 'org_2',
					name: 'shared-chat',
					routeName: 'org_2/shared-chat',
					targets: [{ route: 'yoal/shared-chat', weight: 1 }],
					fallbackOn: ['unavailable'],
					timeoutMs: null,
					cache: { enabled: true, ttlSeconds: 60 },
				},
			],
		});

		// Add a ready shared chat model to test cross-org isolation
		baseState.routes.push({
			routeName: 'yoal/shared-chat',
			shortName: 'shared-chat',
			scope: 'shared',
			orgId: null,
			serverId: 'ais_shared_chat',
			modelName: 'qwen3-4b',
			engine: 'llama.cpp',
			protocol: 'openai',
			tasks: ['chat'],
			supportsResponses: false,
			disabledOrgIds: [],
			perOrgConcurrency: 4,
			copies: [
				{
					copyId: 'ais_shared_chat',
					serverId: 'ais_shared_chat',
					upstreamUrl: 'http://fake-llama',
					status: 'ready',
					idleMode: 'always',
					coldStartTimeoutSeconds: 30,
					maxConcurrency: 4,
				},
			],
		});
		// Make yoal/nsfw ready for input moderation checks
		baseState.routes.find((r) => r.routeName === 'yoal/nsfw')!.copies[0]!.status = 'ready';

		const baseKey = baseState.keys[0]!;
		baseState.keys.push(
			{ ...structuredClone(baseKey), id: 'ak_org2', orgId: 'org_2', projectId: 'prj_2', hash: sha256(org2Key) },
			{ ...structuredClone(baseKey), id: 'ak_restricted', models: ['org_1/chat-plain'], hash: sha256(restrictedKey) },
			{
				...structuredClone(baseKey),
				id: 'ak_mod_block',
				hash: sha256(modBlockKey),
				policy: {
					moderation: { input: 'block', output: 'off', model: 'yoal/nsfw', threshold: 0.7 },
					logging: 'off',
					maxImages: 10,
					maxPdfPages: 50,
				},
			},
			{
				...structuredClone(baseKey),
				id: 'ak_mod_flag',
				hash: sha256(modFlagKey),
				policy: {
					moderation: { input: 'flag', output: 'off', model: 'yoal/nsfw', threshold: 0.7 },
					logging: 'off',
					maxImages: 10,
					maxPdfPages: 50,
				},
			},
			{
				...structuredClone(baseKey),
				id: 'ak_low_budget',
				hash: sha256(lowBudgetKey),
				limits: { ...baseKey.limits, rpm: 3, dailyTokenBudget: 100 },
				spentTokensToday: 100,
			},
		);

		let failLlama = false;
		const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url.startsWith('http://fake-llama/v1/chat/completions')) {
				llamaCalls++;
				if (failLlama) return new Response('down', { status: 503 });
				return Response.json({
					id: `chatcmpl_${llamaCalls}`,
					object: 'chat.completion',
					model: 'qwen3-4b',
					choices: [{ index: 0, message: { role: 'assistant', content: `reply-${llamaCalls}` }, finish_reason: 'stop' }],
					usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
				});
			}
			if (url.startsWith('http://fake-anthropic/v1/messages')) {
				anthropicCalls++;
				return Response.json({
					id: `msg_${anthropicCalls}`,
					type: 'message',
					role: 'assistant',
					content: [{ type: 'text', text: `anth-${anthropicCalls}` }],
					stop_reason: 'end_turn',
					usage: { input_tokens: 15, output_tokens: 5 },
				});
			}
			if (url.startsWith('http://fake-tei/embed')) {
				teiCalls++;
				return Response.json([[0.1, 0.2, teiCalls]]);
			}
			if (url.startsWith('http://fake-nsfw/tasks/classify-image')) {
				return Response.json({
					flagged: moderationFlagged,
					scores: { nsfw: moderationFlagged ? 0.95 : 0.01 },
				});
			}
			throw new Error(`unexpected url ${url}`);
		}) as typeof fetch;

		const app = new AiGatewayApp(baseState, { fetchFn: fakeFetch, now: () => now });
		const post = (path: string, body: Record<string, unknown>, key = rawKey) =>
			app.handle(
				new Request(`http://ai.sites.test${path}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
					body: JSON.stringify(body),
				}),
			);

		// 1. Alias with cache disabled -> no x-yoal-cache header, hits upstream twice
		const plain1 = await post('/v1/chat/completions', {
			model: 'chat-plain',
			temperature: 0,
			messages: [{ role: 'user', content: 'ping' }],
		});
		const plain2 = await post('/v1/chat/completions', {
			model: 'chat-plain',
			temperature: 0,
			messages: [{ role: 'user', content: 'ping' }],
		});
		expect(plain1.headers.get('x-yoal-cache')).toBeNull();
		expect(plain2.headers.get('x-yoal-cache')).toBeNull();
		expect(llamaCalls).toBe(2);

		// 2. Cache-enabled alias: miss then hit (with normalised key order, user, single text part & qualified name)
		app.usage.drain();
		const missRes = await post('/v1/chat/completions', {
			model: 'chat-cached',
			temperature: 0,
			messages: [{ role: 'user', content: 'What is 2+2?' }],
		});
		expect(missRes.status).toBe(200);
		expect(missRes.headers.get('x-yoal-cache')).toBe('miss');
		const missJson = (await missRes.json()) as { choices: Array<{ message: { content: string } }> };
		expect(missJson.choices[0]!.message.content).toBe('reply-3');
		expect(llamaCalls).toBe(3);

		const hitRes = await post('/v1/chat/completions', {
			messages: [{ content: [{ type: 'text', text: 'What is 2+2?' }], role: 'user' }],
			user: 'caller-b',
			temperature: 0,
			model: 'org_1/chat-cached',
		});
		expect(hitRes.status).toBe(200);
		expect(hitRes.headers.get('x-yoal-cache')).toBe('hit');
		const hitJson = (await hitRes.json()) as { choices: Array<{ message: { content: string } }> };
		expect(hitJson.choices[0]!.message.content).toBe('reply-3');
		expect(llamaCalls).toBe(3); // upstream was NOT called

		// Usage records 2 requests, 1 cacheHit, and only the miss's upstream tokens (zero cost for hit)
		const usageRecords = app.usage.drain();
		const chatRecs = usageRecords.filter((r) => r.route === 'org_1/chat-4b');
		const totalReqs = chatRecs.reduce((s, r) => s + r.requests, 0);
		const totalHits = chatRecs.reduce((s, r) => s + r.cacheHits, 0);
		const totalIn = chatRecs.reduce((s, r) => s + r.inputTokens, 0);
		const totalOut = chatRecs.reduce((s, r) => s + r.outputTokens, 0);
		expect(totalReqs).toBe(2);
		expect(totalHits).toBe(1);
		expect(totalIn).toBe(20);
		expect(totalOut).toBe(10);

		// 3. Policy & auth enforcement on cache hit:
		// 3a. Key not allowed to call alias -> 403 even though entry is cached
		const forbidden = await post(
			'/v1/chat/completions',
			{ model: 'chat-cached', temperature: 0, messages: [{ role: 'user', content: 'What is 2+2?' }] },
			restrictedKey,
		);
		expect(forbidden.status).toBe(403);

		// 3b. Exhausted token budget -> 429 budget_exhausted even on cached entry
		const overBudget = await post(
			'/v1/chat/completions',
			{ model: 'chat-cached', temperature: 0, messages: [{ role: 'user', content: 'What is 2+2?' }] },
			lowBudgetKey,
		);
		expect(overBudget.status).toBe(429);
		expect(((await overBudget.json()) as { error: { code: string } }).error.code).toBe('budget_exhausted');

		// 3c. Input moderation policy runs on cache hit (block blocks, flag attaches header)
		const imgPrompt = {
			model: 'chat-cached',
			temperature: 0,
			messages: [
				{
					role: 'user',
					content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }],
				},
			],
		};
		// First populate cache with an unmoderated key
		const imgMiss = await post('/v1/chat/completions', imgPrompt, rawKey);
		expect(imgMiss.headers.get('x-yoal-cache')).toBe('miss');
		const callsAfterImg = llamaCalls;

		moderationFlagged = true;
		const modBlocked = await post('/v1/chat/completions', imgPrompt, modBlockKey);
		expect(modBlocked.status).toBe(400);
		expect(((await modBlocked.json()) as { error: { code: string } }).error.code).toBe('moderation_blocked');

		const modFlagged = await post('/v1/chat/completions', imgPrompt, modFlagKey);
		expect(modFlagged.status).toBe(200);
		expect(modFlagged.headers.get('x-yoal-cache')).toBe('hit');
		expect(modFlagged.headers.get('x-yoal-moderation-flagged')).toBe('true');
		expect(llamaCalls).toBe(callsAfterImg);
		moderationFlagged = false;

		// 4. Cross-org isolation: Org 1 and Org 2 share model `yoal/shared-chat` and alias name `shared-chat`
		const sharedPrompt = {
			model: 'shared-chat',
			temperature: 0,
			messages: [{ role: 'user', content: 'secret org prompt' }],
		};
		const org1Miss = await post('/v1/chat/completions', sharedPrompt, rawKey);
		expect(org1Miss.headers.get('x-yoal-cache')).toBe('miss');
		const org1Body = (await org1Miss.json()) as { choices: Array<{ message: { content: string } }> };

		const org2Res = await post('/v1/chat/completions', sharedPrompt, org2Key);
		expect(org2Res.headers.get('x-yoal-cache')).toBe('miss'); // MUST NOT hit org_1's entry
		const org2Body = (await org2Res.json()) as { choices: Array<{ message: { content: string } }> };
		expect(org2Body.choices[0]!.message.content).not.toBe(org1Body.choices[0]!.message.content);

		// 5. Seed on Anthropic is NOT cached; fallback from local (seed) to Anthropic is NOT cached
		const anthSeed1 = await post('/v1/chat/completions', {
			model: 'claude-cached',
			temperature: 0.7,
			seed: 42,
			messages: [{ role: 'user', content: 'seed test' }],
		});
		const anthSeed2 = await post('/v1/chat/completions', {
			model: 'claude-cached',
			temperature: 0.7,
			seed: 42,
			messages: [{ role: 'user', content: 'seed test' }],
		});
		expect(anthSeed1.headers.get('x-yoal-cache')).toBeNull();
		expect(anthSeed2.headers.get('x-yoal-cache')).toBeNull();
		expect(anthropicCalls).toBe(2);

		// Anthropic with temperature: 0 IS cached
		const anthDet1 = await post('/v1/chat/completions', {
			model: 'claude-cached',
			temperature: 0,
			messages: [{ role: 'user', content: 'det test' }],
		});
		const anthDet2 = await post('/v1/chat/completions', {
			model: 'claude-cached',
			temperature: 0,
			messages: [{ role: 'user', content: 'det test' }],
		});
		expect(anthDet1.headers.get('x-yoal-cache')).toBe('miss');
		expect(anthDet2.headers.get('x-yoal-cache')).toBe('hit');
		expect(anthropicCalls).toBe(3);

		// Primary local fails and falls back to Anthropic with seed: 42 -> must NOT be stored
		failLlama = true;
		const fb1 = await post('/v1/chat/completions', {
			model: 'chat-cached',
			temperature: 0.7,
			seed: 99,
			messages: [{ role: 'user', content: 'fallback seed' }],
		});
		expect(fb1.status).toBe(200);
		expect(fb1.headers.get('x-yoal-cache')).toBe('miss');
		expect(anthropicCalls).toBe(4);
		const fb2 = await post('/v1/chat/completions', {
			model: 'chat-cached',
			temperature: 0.7,
			seed: 99,
			messages: [{ role: 'user', content: 'fallback seed' }],
		});
		expect(fb2.headers.get('x-yoal-cache')).toBe('miss');
		expect(anthropicCalls).toBe(5);
		failLlama = false;

		// 6. Embeddings through cache-enabled alias are cached
		const emb1 = await post('/v1/embeddings', { model: 'embed-cached', input: 'hello vectors' });
		const emb2 = await post('/v1/embeddings', { model: 'embed-cached', input: 'hello vectors' });
		expect(emb1.headers.get('x-yoal-cache')).toBe('miss');
		expect(emb2.headers.get('x-yoal-cache')).toBe('hit');
		expect(teiCalls).toBe(1);

		// 7. TTL expiration -> misses after 60s
		now += 61_000;
		const afterTtl = await post('/v1/chat/completions', {
			model: 'chat-cached',
			temperature: 0,
			messages: [{ role: 'user', content: 'What is 2+2?' }],
		});
		expect(afterTtl.headers.get('x-yoal-cache')).toBe('miss');

		// 8. Reload disabling cache on alias invalidates its cached entries
		const nextState = structuredClone(baseState);
		nextState.aliases.find((a) => a.id === 'aia_cached')!.cache = { enabled: false, ttlSeconds: 60 };
		nextState.digest = 'c'.repeat(64);
		app.reload(nextState);
		const afterDisable = await post('/v1/chat/completions', {
			model: 'chat-cached',
			temperature: 0,
			messages: [{ role: 'user', content: 'What is 2+2?' }],
		});
		expect(afterDisable.headers.get('x-yoal-cache')).toBeNull();
	});

	test('alias timeoutMs aborts a hung local model upstream and reports timeout', async () => {
		const kp = generateKeyPairSync('ec', { namedCurve: 'P-256' });
		const pubJwk = { ...(kp.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'kid_1' };
		const rawKey = 'yoal_ai_testkey_timeout0123456789';
		const mockFetch = (async (url: string | URL, init?: RequestInit) => {
			if (String(url) === 'http://fake-llama/v1/chat/completions') {
				// Hang until the gateway aborts the upstream request, or give up after 2s so a
				// missing abort shows up as a normal 200 instead of hanging the test run.
				await new Promise<void>((resolve, reject) => {
					const timer = setTimeout(resolve, 2_000);
					init?.signal?.addEventListener('abort', () => {
						clearTimeout(timer);
						reject(new DOMException('The operation was aborted.', 'AbortError'));
					});
				});
				return new Response('{}', { headers: { 'content-type': 'application/json' } });
			}
			return new Response('not found', { status: 404 });
		}) as unknown as typeof fetch;

		const app = new AiGatewayApp(
			buildTestState(rawKey, pubJwk, {
				aliases: [
					{
						id: 'aia_slow',
						orgId: 'org_1',
						name: 'slow-chat',
						routeName: 'org_1/slow-chat',
						targets: [{ route: 'org_1/chat-4b', weight: 1 }],
						fallbackOn: ['timeout'],
						timeoutMs: 50,
					},
				],
			}),
			{ fetchFn: mockFetch },
		);

		const started = Date.now();
		const res = await app.handle(
			new Request('http://ai.sites.test/v1/chat/completions', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'slow-chat', messages: [{ role: 'user', content: 'hi' }] }),
			}),
		);
		expect(Date.now() - started).toBeLessThan(1_500);
		expect(res.status).toBe(504);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe('timeout');
	});

	test('accepts multipart/form-data, raw image/* bytes, and direct base64 JSON on image endpoints without ejecting healthy copies on bad URLs', async () => {
		const seen: Array<{ url: string; contentType: string | null; bodyBytes: number; threshold?: number }> = [];
		const mockFetch = (async (url: string | URL, init?: RequestInit) => {
			const u = String(url);
			const ct = new Headers(init?.headers).get('content-type');
			if (u === 'http://fake-nsfw/tasks/classify-image') {
				let bodyBytes = 0;
				let threshold: number | undefined;
				if (ct === 'application/json') {
					const parsed = JSON.parse(String(init?.body ?? '{}')) as { data: string; threshold?: number };
					bodyBytes = Buffer.from(parsed.data, 'base64').byteLength;
					threshold = parsed.threshold;
				} else if (init?.body instanceof Uint8Array) {
					bodyBytes = init.body.byteLength;
				}
				seen.push({ url: u, contentType: ct, bodyBytes, threshold });
				return Response.json({
					model: 'nsfw',
					scores: { normal: 0.96, nsfw: 0.04 },
					flagged: false,
					flagged_labels: [],
					threshold: threshold ?? 0.7,
				});
			}
			if (u === 'http://fake-ocr/tasks/ocr') {
				const parsed = JSON.parse(String(init?.body ?? '{}')) as { data: string; mime: string };
				seen.push({ url: u, contentType: parsed.mime, bodyBytes: Buffer.from(parsed.data, 'base64').byteLength });
				return Response.json({ pages: [{ index: 1, text: 'hello ocr' }], usage: { pages: 1 } });
			}
			return new Response('not found', { status: 404 });
		}) as unknown as typeof fetch;

		const state = buildTestState(rawKey, pubJwk);
		state.routes.find((r) => r.routeName === 'yoal/nsfw')!.copies[0]!.status = 'ready';
		const app = new AiGatewayApp(state, { fetchFn: mockFetch });
		const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

		// 1. multipart/form-data to /v1/moderations with threshold
		const form = new FormData();
		form.set('model', 'yoal/nsfw');
		form.set('threshold', '0.5');
		form.set('file', new Blob([pngBytes], { type: 'image/png' }), 'test.png');
		const multiRes = await app.handle(
			new Request('http://ai.sites.test/v1/moderations', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}` },
				body: form,
			}),
		);
		expect(multiRes.status).toBe(200);
		const multiBody = (await multiRes.json()) as { results: Array<{ flagged: boolean; yoal: { threshold: number } }> };
		expect(multiBody.results[0]!.flagged).toBe(false);
		expect(multiBody.results[0]!.yoal.threshold).toBe(0.5);
		expect(seen[0]!.bodyBytes).toBe(pngBytes.byteLength);
		expect(seen[0]!.threshold).toBe(0.5);

		// 2. Raw image/png binary upload with ?model=yoal/nsfw
		const rawRes = await app.handle(
			new Request('http://ai.sites.test/v1/moderations?model=yoal/nsfw', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'image/png' },
				body: pngBytes,
			}),
		);
		expect(rawRes.status).toBe(200);
		expect(seen[1]!.contentType).toBe('image/png');
		expect(seen[1]!.bodyBytes).toBe(pngBytes.byteLength);

		// 3. Direct base64 JSON `{ model, image }` on /v1/moderations
		const b64Res = await app.handle(
			new Request('http://ai.sites.test/v1/moderations', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'yoal/nsfw', image: Buffer.from(pngBytes).toString('base64'), mime: 'image/png' }),
			}),
		);
		expect(b64Res.status).toBe(200);
		expect(seen[2]!.bodyBytes).toBe(pngBytes.byteLength);

		// 4. Multipart upload to /v1/read
		const ocrForm = new FormData();
		ocrForm.set('model', 'pp-ocrv5');
		ocrForm.set('image', new Blob([pngBytes], { type: 'image/png' }), 'doc.png');
		const ocrRes = await app.handle(
			new Request('http://ai.sites.test/v1/read', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}` },
				body: ocrForm,
			}),
		);
		expect(ocrRes.status).toBe(200);
		expect(((await ocrRes.json()) as { pages: Array<{ text: string }> }).pages[0]!.text).toBe('hello ocr');

		// 5. SSRF-blocked external URL does NOT eject the healthy copy for the next caller
		const badRes = await app.handle(
			new Request('http://ai.sites.test/v1/moderations', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
				body: JSON.stringify({
					model: 'yoal/nsfw',
					input: [{ type: 'image_url', image_url: { url: 'http://127.0.0.1:8080/secret.png' } }],
				}),
			}),
		);
		expect(badRes.status).toBe(400);
		expect(((await badRes.json()) as { error: { code: string } }).error.code).toBe('invalid_media');

		const afterBad = await app.handle(
			new Request('http://ai.sites.test/v1/moderations?model=yoal/nsfw', {
				method: 'POST',
				headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'image/png' },
				body: pngBytes,
			}),
		);
		expect(afterBad.status).toBe(200);
	});
});

describe('answers a client library can use (D532)', () => {
	const kp = generateKeyPairSync('ec', { namedCurve: 'P-256' });
	const pubJwk = { ...(kp.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'kid_1' };
	const rawKey = 'yoal_ai_testkey_0123456789abcdef';

	function gateway(
		reply: (url: string, body: Record<string, unknown>) => Response | Promise<Response>,
		options: { keepAliveAfterMs?: number; keepAliveEveryMs?: number } = {},
	) {
		const state = buildTestState(rawKey, pubJwk);
		// Reranking on llama.cpp, next to the chat model of the fixture.
		const chat = state.routes[0]!;
		state.routes.push({
			...chat,
			routeName: 'org_1/rank',
			shortName: 'rank',
			serverId: 'ais_rank',
			tasks: ['rerank'],
			copies: [{ ...chat.copies[0]!, copyId: 'ais_rank', serverId: 'ais_rank', upstreamUrl: 'http://fake-rank' }],
		});
		state.routes.push({
			...chat,
			routeName: 'org_1/stt',
			shortName: 'stt',
			serverId: 'ais_stt',
			engine: 'whisper',
			tasks: ['transcribe'],
			copies: [{ ...chat.copies[0]!, copyId: 'ais_stt', serverId: 'ais_stt', upstreamUrl: 'http://fake-stt' }],
		});
		const app = new AiGatewayApp(state, {
			...options,
			fetchFn: (async (url: string | URL, init?: RequestInit) =>
				reply(String(url), typeof init?.body === 'string' ? JSON.parse(init.body) : {})) as unknown as typeof fetch,
		});
		const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
			app.handle(
				new Request(`http://ai.sites.test${path}`, {
					method: 'POST',
					headers: {
						authorization: `Bearer ${rawKey}`,
						...(body instanceof FormData ? {} : { 'content-type': 'application/json' }),
						...headers,
					},
					body: body instanceof FormData ? body : JSON.stringify(body),
				}),
			);
		return { app, post };
	}

	test('embeddings come back as base64 when asked, which the OpenAI SDK does by default', async () => {
		const { post } = gateway(() => Response.json([[0.5, -0.25]]));
		const res = await post('/v1/embeddings', { model: 'embed-small', input: 'x', encoding_format: 'base64' });
		const { data } = (await res.json()) as { data: Array<{ embedding: string }> };
		const bytes = Buffer.from(data[0]!.embedding, 'base64');
		expect([bytes.readFloatLE(0), bytes.readFloatLE(4)]).toEqual([0.5, -0.25]);
	});

	test('llama.cpp reranking gives 0-1 scores, best first, with the document', async () => {
		const { post } = gateway(() =>
			Response.json({
				results: [
					{ index: 0, relevance_score: -7.8 },
					{ index: 1, relevance_score: 0.457 },
				],
			}),
		);
		const res = await post('/v1/rerank', { model: 'rank', query: 'q', documents: ['train', 'bread'] });
		const { results } = (await res.json()) as {
			results: Array<{ index: number; relevance_score: number; document: { text: string } }>;
		};
		expect(results.map((r) => [r.index, Number(r.relevance_score.toFixed(3)), r.document.text])).toEqual([
			[1, 0.612, 'bread'],
			[0, 0, 'train'],
		]);
	});

	test('a voice that does not exist is the caller\'s mistake, in plain words', async () => {
		const seen: Array<Record<string, unknown>> = [];
		const { post } = gateway((_url, body) => {
			seen.push(body);
			return Response.json({ error: "Unknown voice 'bob'." }, { status: 400 });
		});
		const res = await post('/v1/audio/speech', { model: 'tts-1', input: 'Hi', voice: 'bob', response_format: 'mp3' });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: { code: 'invalid_request', message: "Unknown voice 'bob'." } });
		expect(seen[0]).toMatchObject({ voice: 'bob', response_format: 'mp3' });
		// The voice decides the language unless the caller names one.
		expect(seen[0]).not.toHaveProperty('lang');
	});

	test('a transcript keeps its own content type', async () => {
		const { post } = gateway(
			() => new Response('WEBVTT', { headers: { 'content-type': 'text/vtt', 'x-yoal-audio-seconds': '5.2' } }),
		);
		const form = new FormData();
		form.set('model', 'stt');
		form.set('response_format', 'vtt');
		form.set('file', new Blob(['x']), 'a.wav');
		const res = await post('/v1/audio/transcriptions', form);
		expect(res.headers.get('content-type')).toBe('text/vtt');
		expect(await res.text()).toBe('WEBVTT');
	});

	test('a slow answer behind Cloudflare starts early and is still valid JSON', async () => {
		const slow = async () => {
			await Bun.sleep(60);
			return Response.json({ choices: [{ message: { content: 'done' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
		};
		const { post } = gateway(slow, { keepAliveAfterMs: 10, keepAliveEveryMs: 10 });
		const res = await post('/v1/chat/completions', { model: 'chat-4b', messages: [] }, { 'cf-ray': '1' });
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text.length - text.trimStart().length).toBeGreaterThan(1);
		expect(JSON.parse(text).choices[0].message.content).toBe('done');

		// Without Cloudflare in front nothing is sent ahead.
		const direct = await post('/v1/chat/completions', { model: 'chat-4b', messages: [] });
		expect((await direct.text()).startsWith('{')).toBe(true);
	});

	test('a slow event stream gets comment lines, and a late failure is an error event', async () => {
		let fail = false;
		const { post } = gateway(
			async () => {
				await Bun.sleep(40);
				return fail
					? Response.json({ error: { message: 'context too long' } }, { status: 400 })
					: new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
							headers: { 'content-type': 'text/event-stream' },
						});
			},
			{ keepAliveAfterMs: 10, keepAliveEveryMs: 10 },
		);
		const ask = () => post('/v1/chat/completions', { model: 'chat-4b', messages: [], stream: true }, { 'cf-ray': '1' });
		const ok = await ask();
		expect(ok.headers.get('content-type')).toContain('text/event-stream');
		const text = await ok.text();
		expect(text).toStartWith(': waiting for the model\n\n');
		expect(text).toContain('"content":"hi"');
		fail = true;
		expect(await (await ask()).text()).toContain('context too long');
	});
});
