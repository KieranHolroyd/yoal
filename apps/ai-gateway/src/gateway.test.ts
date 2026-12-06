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
		expect(ssrfRes.status).toBe(502);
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
});
