import { describe, expect, test } from 'bun:test';
import type { RouteChoices } from '../../_lib/ai.ts';
import { cost, costKind, formatMs, formatRate, runMetrics } from './metrics.ts';
import {
	MAX_SAVED_PROMPTS,
	readSavedPrompts,
	savedPromptsKey,
	withSavedPrompt,
	withoutSavedPrompt,
	writeSavedPrompts,
	type SavedPrompt
} from './saved-prompts.ts';
import { chatEventsFromData, createChatStreamParser, type ChatStreamEvent } from './sse.ts';
import { invokeTask } from './invoke.ts';
import { streamChat } from './stream.ts';

const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
	`data: ${JSON.stringify({ choices: [{ index: 0, delta }], ...extra })}\n\n`;
const usageChunk = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 5 } })}\n\n`;

describe('SSE parsing', () => {
	test('reads deltas, usage and DONE from a whole stream', () => {
		const parser = createChatStreamParser();
		const events = [
			...parser.push(chunk({ role: 'assistant' })),
			...parser.push(chunk({ content: 'Hel' })),
			...parser.push(chunk({ content: 'lo' }, {})),
			...parser.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`),
			...parser.push(usageChunk),
			...parser.push('data: [DONE]\n\n'),
			...parser.end()
		];
		expect(events).toEqual([
			{ type: 'delta', text: 'Hel' },
			{ type: 'delta', text: 'lo' },
			{ type: 'finish', reason: 'stop' },
			{ type: 'usage', usage: { promptTokens: 12, completionTokens: 5 } },
			{ type: 'done' }
		]);
	});

	test('handles lines split across chunks, CRLF and comments', () => {
		const whole = `: keep-alive\r\n${chunk({ content: 'a' }).replace(/\n/g, '\r\n')}${chunk({ content: 'b' })}`;
		const parser = createChatStreamParser();
		const events: ChatStreamEvent[] = [];
		for (const char of whole) events.push(...parser.push(char));
		events.push(...parser.end());
		expect(events).toEqual([
			{ type: 'delta', text: 'a' },
			{ type: 'delta', text: 'b' }
		]);
	});

	test('flushes a final event without a trailing blank line', () => {
		const parser = createChatStreamParser();
		expect(parser.push('data: {"choices":[{"delta":{"content":"x"}}]}')).toEqual([]);
		expect(parser.end()).toEqual([{ type: 'delta', text: 'x' }]);
	});

	test('reasoning, errors and junk', () => {
		expect(chatEventsFromData(JSON.stringify({ choices: [{ delta: { reasoning_content: 'hmm' } }] }))).toEqual([
			{ type: 'reasoning', text: 'hmm' }
		]);
		expect(chatEventsFromData(JSON.stringify({ error: { message: 'overloaded' } }))).toEqual([
			{ type: 'error', message: 'overloaded' }
		]);
		expect(chatEventsFromData('not json')).toEqual([]);
		expect(chatEventsFromData('')).toEqual([]);
		expect(chatEventsFromData('[DONE]')).toEqual([{ type: 'done' }]);
	});
});

describe('streamChat', () => {
	const body = { model: 'm', messages: [{ role: 'user' as const, content: 'hi' }] };

	function streamOf(parts: string[]): Response {
		const encoder = new TextEncoder();
		return new Response(
			new ReadableStream({
				start(controller) {
					for (const part of parts) controller.enqueue(encoder.encode(part));
					controller.close();
				}
			}),
			{ headers: { 'content-type': 'text/event-stream' } }
		);
	}

	test('emits events as the body arrives', async () => {
		const events: ChatStreamEvent[] = [];
		let sent: RequestInit | undefined;
		const outcome = await streamChat({
			body,
			signal: new AbortController().signal,
			url: '/x',
			fetch: (async (_url: string, init?: RequestInit) => {
				sent = init;
				return streamOf([chunk({ content: 'he' }).slice(0, 20), chunk({ content: 'he' }).slice(20), usageChunk]);
			}) as unknown as typeof fetch,
			onEvent: (event) => events.push(event)
		});
		expect(outcome).toEqual({ aborted: false });
		expect(JSON.parse(String(sent?.body))).toEqual(body);
		expect(events).toEqual([
			{ type: 'delta', text: 'he' },
			{ type: 'usage', usage: { promptTokens: 12, completionTokens: 5 } }
		]);
	});

	test('throws the server message on a refusal', async () => {
		await expect(
			streamChat({
				body,
				signal: new AbortController().signal,
				fetch: (async () =>
					Response.json({ error: { message: 'No such model' } }, { status: 404 })) as unknown as typeof fetch,
				onEvent: () => {}
			})
		).rejects.toThrow('No such model');
	});

	test('an abort resolves quietly', async () => {
		const controller = new AbortController();
		controller.abort();
		const outcome = await streamChat({
			body,
			signal: controller.signal,
			fetch: (async () => {
				throw new DOMException('aborted', 'AbortError');
			}) as unknown as typeof fetch,
			onEvent: () => {}
		});
		expect(outcome).toEqual({ aborted: true });
	});
});

describe('metrics', () => {
	test('time to first token, total, and generation rate after the first token', () => {
		const metrics = runMetrics(
			{ startedAt: 1000, firstTokenAt: 1400, endedAt: 3400 },
			{ promptTokens: 20, completionTokens: 41 }
		);
		expect(metrics).toEqual({ ttftMs: 400, totalMs: 2400, tokensIn: 20, tokensOut: 41, tokensPerSecond: 20 });
	});

	test('a run still going or without usage leaves blanks', () => {
		expect(runMetrics({ startedAt: 0, firstTokenAt: null, endedAt: null }, null)).toEqual({
			ttftMs: null,
			totalMs: null,
			tokensIn: null,
			tokensOut: null,
			tokensPerSecond: null
		});
		expect(runMetrics({ startedAt: 0, firstTokenAt: 10, endedAt: 10 }, { promptTokens: 1, completionTokens: 1 }).tokensPerSecond).toBeNull();
	});

	test('formatting', () => {
		expect(formatMs(null)).toBe('—');
		expect(formatMs(850)).toBe('850 ms');
		expect(formatMs(2400)).toBe('2.40 s');
		expect(formatMs(12_345)).toBe('12.3 s');
		expect(formatRate(null)).toBe('—');
		expect(formatRate(4.25)).toBe('4.3 tok/s');
		expect(formatRate(23.6)).toBe('24 tok/s');
	});

	test('cost is only "local" or unknown: Yoal stores no prices', () => {
		const choices: RouteChoices = {
			shared: [{ route: 'yoal/qwen3-4b', tasks: ['chat'], note: '' }],
			servers: [{ route: 'mine', tasks: ['chat'], note: '' }],
			aliases: [{ route: 'chat', tasks: [], note: '' }],
			providers: [{ name: 'openai', kind: 'openai-compatible', prefix: 'openai/', models: [] }]
		};
		expect(costKind(choices, 'yoal/qwen3-4b')).toBe('local');
		expect(costKind(choices, 'mine')).toBe('local');
		expect(costKind(choices, 'chat')).toBe('unknown');
		expect(costKind(choices, 'openai/gpt-x')).toBe('provider');
		expect(costKind(choices, 'typed/route')).toBe('unknown');
		expect(cost('local').text).toBe('local');
		expect(cost('provider').text).toBe('—');
		expect(cost('unknown').text).toBe('—');
	});
});

describe('saved prompts', () => {
	function memoryStore() {
		const map = new Map<string, string>();
		return {
			map,
			store: () => ({
				getItem: (key: string) => map.get(key) ?? null,
				setItem: (key: string, value: string) => void map.set(key, value)
			})
		};
	}
	const input = {
		name: 'Haiku',
		system: 'Be brief.',
		user: 'Write a haiku.',
		temperature: 0.7,
		maxTokens: 128,
		models: ['yoal/qwen3-4b', '']
	};
	let counter = 0;
	const ids = () => `p${++counter}`;

	test('save, replace by name, delete, round-trip through storage', () => {
		const { store } = memoryStore();
		const key = savedPromptsKey('usr_1', 'org_1');
		let list = withSavedPrompt([], input, 100, ids);
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({ name: 'Haiku', models: ['yoal/qwen3-4b'], savedAt: 100 });
		const firstId = list[0]!.id;
		list = withSavedPrompt(list, { ...input, name: 'haiku', user: 'Another.' }, 200, ids);
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({ id: firstId, user: 'Another.' });
		list = withSavedPrompt(list, { ...input, name: 'Second' }, 300, ids);
		expect(list.map((item) => item.name)).toEqual(['Second', 'haiku']);

		expect(writeSavedPrompts(key, list, store)).toBe(true);
		expect(readSavedPrompts(key, store)).toEqual(list);
		expect(withoutSavedPrompt(list, firstId).map((item) => item.name)).toEqual(['Second']);
	});

	test('blank names are not saved and the list is capped', () => {
		expect(withSavedPrompt([], { ...input, name: '  ' }, 1, ids)).toEqual([]);
		let list: SavedPrompt[] = [];
		for (let i = 0; i < MAX_SAVED_PROMPTS + 5; i++) list = withSavedPrompt(list, { ...input, name: `n${i}` }, i, ids);
		expect(list).toHaveLength(MAX_SAVED_PROMPTS);
	});

	test('blocked, full or foreign storage means no prompts, never an error', () => {
		const throwing = () => ({
			getItem: () => {
				throw new Error('SecurityError');
			},
			setItem: () => {
				throw new Error('QuotaExceededError');
			}
		});
		expect(readSavedPrompts('k', throwing)).toEqual([]);
		expect(writeSavedPrompts('k', [], throwing)).toBe(false);
		expect(
			readSavedPrompts('k', () => {
				throw new Error('no localStorage');
			})
		).toEqual([]);

		const { map, store } = memoryStore();
		map.set('k', '{"not":"a list"}');
		expect(readSavedPrompts('k', store)).toEqual([]);
		map.set('k', JSON.stringify([{ id: 'a', name: 'ok', temperature: 9, maxTokens: 'x' }, { name: 'no id' }, 7]));
		expect(readSavedPrompts('k', store)).toEqual([
			{ id: 'a', name: 'ok', system: '', user: '', temperature: null, maxTokens: null, models: [], savedAt: 0 }
		]);
	});
});

describe('invokeTask', () => {
	test('sends multipart FormData when a file is attached and returns parsed JSON', async () => {
		let sentBody: unknown;
		const file = new File([new Uint8Array([1, 2, 3])], 'cat.png', { type: 'image/png' });
		const res = await invokeTask({
			url: '/ai/playground/invoke',
			signal: new AbortController().signal,
			input: { task: 'moderate', model: 'nsfw', file, threshold: 0.65 },
			fetch: (async (_url: string, init?: RequestInit) => {
				sentBody = init?.body;
				return Response.json(
					{ id: 'modr_1', results: [{ flagged: false }] },
					{ headers: { 'x-yoal-request-id': 'req_abc' } }
				);
			}) as unknown as typeof fetch
		});
		expect(sentBody).toBeInstanceOf(FormData);
		expect((sentBody as FormData).get('task')).toBe('moderate');
		expect((sentBody as FormData).get('model')).toBe('nsfw');
		expect((sentBody as FormData).get('threshold')).toBe('0.65');
		expect(res.aborted).toBe(false);
		if (!res.aborted && res.kind === 'json') {
			expect(res.requestId).toBe('req_abc');
			expect(res.data.id).toBe('modr_1');
		}
	});

	test('returns audio Blob and duration header for speak requests', async () => {
		const res = await invokeTask({
			url: '/ai/playground/invoke',
			signal: new AbortController().signal,
			input: { task: 'speak', model: 'tts', text: 'Hello', voice: 'af_heart', speed: 1.1 },
			fetch: (async () =>
				new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
					status: 200,
					headers: { 'content-type': 'audio/wav', 'x-yoal-audio-seconds': '0.85' }
				})) as unknown as typeof fetch
		});
		expect(res.aborted).toBe(false);
		if (!res.aborted && res.kind === 'audio') {
			expect(res.audioSeconds).toBe(0.85);
			expect(res.contentType).toBe('audio/wav');
			expect(res.blob.size).toBe(4);
		}
	});
});
