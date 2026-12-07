import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { AiGatewayDesired, NodeLogBatch } from '@yoal/contracts';
import { GatewayRequestLog } from './request-log.ts';
import { AiGatewayApp } from './server.ts';

const RAW_KEY = 'yoal_ai_logtest_0123456789abcdef';

function state(logging: 'off' | 'metadata' | 'full' = 'off'): AiGatewayDesired {
	return {
		host: 'ai.sites.test',
		gatewayCount: 1,
		jwks: [],
		directRoutes: [],
		providers: [],
		aliases: [],
		controlOrigin: 'http://control.test',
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
		],
		keys: [
			{
				id: 'ak_1',
				orgId: 'org_1',
				projectId: 'prj_1',
				hash: createHash('sha256').update(RAW_KEY).digest('hex'),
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
					maxRequestBytes: 1024 * 1024,
				},
				...(logging === 'off'
					? {}
					: {
							policy: {
								moderation: { input: 'off', output: 'off', model: 'yoal/nsfw', threshold: 0.7 },
								logging,
								maxImages: 10,
								maxPdfPages: 50,
							},
						}),
				spentTokensToday: 0,
				spentTokensMonth: 0,
				spentRequestsToday: 0,
			},
		],
		digest: '1'.repeat(64),
	} as AiGatewayDesired;
}

function chat(model: string, content = 'hello'): Request {
	return new Request('http://ai.sites.test/v1/chat/completions', {
		method: 'POST',
		headers: { authorization: `Bearer ${RAW_KEY}`, 'content-type': 'application/json' },
		body: JSON.stringify({ model, messages: [{ role: 'user', content }] }),
	});
}

function harness(
	logging: 'off' | 'metadata' | 'full',
	upstream: (url: string, init?: RequestInit) => Promise<Response>,
) {
	const journal: Array<Record<string, unknown>> = [];
	const posted: NodeLogBatch[] = [];
	const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url === 'http://control.test/api/agent/log-records') {
			posted.push(JSON.parse(String(init?.body)) as NodeLogBatch);
			return Response.json({ ok: true, stored: 1 });
		}
		return upstream(url, init);
	}) as typeof fetch;
	const app = new AiGatewayApp(state(logging), { fetchFn, nodeToken: 'node-token' });
	// Route the operator journal into the test instead of the console.
	const requestLog = new GatewayRequestLog({
		write: (_level, line) => journal.push(JSON.parse(line) as Record<string, unknown>),
		post: (batch) => (app as unknown as { postLogBatch(b: NodeLogBatch): Promise<void> }).postLogBatch(batch),
	});
	(app as unknown as { logs: GatewayRequestLog }).logs = requestLog;
	return { app, journal, posted };
}

describe('AI gateway request logs (docs/AI.md §7.8)', () => {
	test('a refused request reaches the org scope with its error code, even with logging off', async () => {
		const { app, journal, posted } = harness('off', async () => Response.json({}));
		const res = await app.handle(chat('no-such-model', 'secret prompt'));
		expect(res.status).toBe(404);
		expect(await app.flushLogs()).toBe(1);
		expect(posted).toHaveLength(1);
		const batch = posted[0]!;
		expect(batch.target).toEqual({ kind: 'ai', orgId: 'org_1' });
		const record = batch.records[0]!;
		expect(record.source).toBe('access');
		expect(record.severityNumber).toBe(13);
		expect(record.body).toContain('POST /v1/chat/completions 404');
		expect(record.attributes['error.code']).toBe('model_not_found');
		expect(record.attributes['ai.key']).toBe('ak_1');
		expect(record.attributes['ai.request']).toBeUndefined();
		expect(JSON.stringify(batch)).not.toContain('secret prompt');
		// 4xx is the caller's problem: nothing for the operator.
		expect(journal.filter((line) => line.event === 'request_failed')).toHaveLength(0);
	});

	test('an engine that is down logs to the server scope and the operator journal', async () => {
		const { app, journal, posted } = harness('off', async () => {
			throw new Error('connect ECONNREFUSED 127.0.0.1:41000');
		});
		const res = await app.handle(chat('chat-4b'));
		expect(res.status).toBe(502);
		await app.flushLogs();
		const batch = posted[0]!;
		expect(batch.target).toEqual({ kind: 'ai', orgId: 'org_1', serverId: 'ais_chat1' });
		const record = batch.records[0]!;
		expect(record.severityNumber).toBe(17);
		expect(record.attributes['ai.route']).toBe('org_1/chat-4b');
		expect(record.attributes['ai.upstream_error']).toContain('ECONNREFUSED');
		expect(record.body).toContain('ECONNREFUSED');
		expect(journal.some((line) => line.event === 'upstream_failed' && line.server === 'ais_chat1')).toBe(true);
		const failed = journal.find((line) => line.event === 'request_failed');
		expect(failed?.status).toBe(502);
		expect(failed?.org).toBe('org_1');
	});

	test('an engine error body is summarised in the line', async () => {
		const { app, posted } = harness('off', async () =>
			Response.json({ error: { message: 'context length exceeded', code: 'context_length' } }, { status: 400 }),
		);
		const res = await app.handle(chat('chat-4b'));
		expect(res.status).toBe(400);
		// The client still gets the whole body.
		expect(((await res.json()) as { error: { message: string } }).error.message).toBe('context length exceeded');
		await app.flushLogs();
		const record = posted[0]!.records[0]!;
		expect(record.attributes['error.message']).toBe('context length exceeded');
	});

	test('successes are logged only under a metadata or full policy, bodies only under full', async () => {
		const ok = async () =>
			Response.json({ choices: [{ message: { role: 'assistant', content: 'hi' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });

		const off = harness('off', ok);
		expect((await off.app.handle(chat('chat-4b'))).status).toBe(200);
		expect(await off.app.flushLogs()).toBe(0);

		const meta = harness('metadata', ok);
		await meta.app.handle(chat('chat-4b', 'meta prompt'));
		await meta.app.flushLogs();
		const metaRecord = meta.posted[0]!.records[0]!;
		expect(metaRecord.severityNumber).toBe(9);
		expect(metaRecord.attributes['ai.request']).toBeUndefined();
		expect(JSON.stringify(meta.posted)).not.toContain('meta prompt');

		const full = harness('full', ok);
		await full.app.handle(chat('chat-4b', 'full prompt'));
		await full.app.flushLogs();
		expect(full.posted[0]!.records[0]!.attributes['ai.request']).toContain('full prompt');
	});

	test('a failed POST keeps the lines for the next flush', async () => {
		let fail = true;
		const posted: NodeLogBatch[] = [];
		const log = new GatewayRequestLog({
			write: () => undefined,
			post: async (batch) => {
				if (fail) throw Object.assign(new Error('down'), { status: 503 });
				posted.push(batch);
			},
		});
		log.record({ kind: 'ai', orgId: 'org_1' }, { ts: 1, source: 'access', severityNumber: 17, body: 'x', attributes: {}, resource: {} });
		expect(await log.flush()).toBe(0);
		expect(log.pending).toBe(1);
		fail = false;
		expect(await log.flush()).toBe(1);
		expect(posted[0]!.records[0]!.body).toBe('x');
		expect(log.pending).toBe(0);
	});

	test('the buffer is bounded and counts what it dropped', async () => {
		const posted: NodeLogBatch[] = [];
		const log = new GatewayRequestLog({ write: () => undefined, maxBuffered: 3, post: async (batch) => void posted.push(batch) });
		for (let i = 0; i < 5; i++)
			log.record({ kind: 'ai', orgId: 'org_1' }, { ts: i, source: 'access', severityNumber: 9, body: String(i), attributes: {}, resource: {} });
		await log.flush();
		expect(posted[0]!.records.map((r) => r.body)).toEqual(['2', '3', '4']);
		expect(posted[0]!.dropped).toBe(2);
	});
});
