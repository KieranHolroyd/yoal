import type { AiGatewayProvider } from '@yoal/contracts';
import { meterOpenAiSseStream } from './translate.ts';

interface StreamUsageSummary {
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	ttftMs?: number;
}

/**
 * BYOK external provider adapters for `apps/ai-gateway` (docs/AI.md §7.4.1, AI30, Phase N3):
 *  - `openai-compatible`: OpenAI, OpenRouter, Groq, Together, Mistral, external vLLM
 *  - `anthropic`: Full OpenAI Chat Completions ⇄ Anthropic Messages translation (streaming, tools, images, usage)
 */

export interface ProviderInvokeResult {
	response: Response;
	/** True when upstream returned a retryable failure before any body was streamed to the caller. */
	retryableReason?: 'unavailable' | 'overloaded' | 'timeout' | 'rate_limited' | 'error';
}

export function classifyStatusFallbackReason(
	status: number,
): 'unavailable' | 'overloaded' | 'timeout' | 'rate_limited' | 'error' | undefined {
	if (status === 429) return 'rate_limited';
	if (status === 504 || status === 408) return 'timeout';
	if (status === 529) return 'overloaded';
	if (status === 503) return 'overloaded';
	if (status === 502) return 'unavailable';
	if (status >= 500) return 'error';
	return undefined;
}

export function joinProviderUrl(baseUrl: string, path: string): string {
	const base = baseUrl.replace(/\/+$/, '');
	const cleanPath = path.startsWith('/') ? path : `/${path}`;
	if (base.endsWith('/v1') && cleanPath.startsWith('/v1/')) {
		return `${base}${cleanPath.slice(3)}`;
	}
	return `${base}${cleanPath}`;
}

// ---------------------------------------------------------------------------
// OpenAI-compatible pass-through adapter
// ---------------------------------------------------------------------------

export async function invokeOpenAiCompatible(opts: {
	provider: AiGatewayProvider;
	providerModel: string;
	routeName: string;
	path: string;
	body: Record<string, unknown>;
	requestId: string;
	extraHeaders: Record<string, string>;
	fetchFn: typeof fetch;
	signal?: AbortSignal;
	startedAt: number;
	onUsage: (summary: {
		inputTokens: number;
		outputTokens: number;
		cachedTokens: number;
		ttftMs?: number;
		error?: boolean;
	}) => void;
}): Promise<ProviderInvokeResult> {
	const isStream = opts.body.stream === true;
	const clientAskedUsage =
		typeof opts.body.stream_options === 'object' &&
		opts.body.stream_options !== null &&
		(opts.body.stream_options as Record<string, unknown>).include_usage === true;

	const upstreamBody: Record<string, unknown> = {
		...opts.body,
		model: opts.providerModel,
	};
	if (isStream && !clientAskedUsage && opts.path === '/v1/chat/completions') {
		upstreamBody.stream_options = {
			...(typeof opts.body.stream_options === 'object' && opts.body.stream_options !== null
				? (opts.body.stream_options as Record<string, unknown>)
				: {}),
			include_usage: true,
		};
	}

	const targetUrl = joinProviderUrl(opts.provider.baseUrl, opts.path);
	const headers: Record<string, string> = {
		...opts.provider.defaultHeaders,
		'content-type': 'application/json',
		authorization: `Bearer ${opts.provider.apiKey}`,
	};

	const upstreamRes = await opts.fetchFn(targetUrl, {
		method: 'POST',
		headers,
		body: JSON.stringify(upstreamBody),
		signal: opts.signal,
	});

	if (!upstreamRes.ok) {
		const retryableReason = classifyStatusFallbackReason(upstreamRes.status);
		const text = await upstreamRes.text();
		return {
			retryableReason,
			response: new Response(text, {
				status: upstreamRes.status,
				headers: {
					'content-type': upstreamRes.headers.get('content-type') ?? 'application/json',
					'x-yoal-request-id': opts.requestId,
					'x-yoal-route': opts.routeName,
					...opts.extraHeaders,
				},
			}),
		};
	}

	if (isStream && upstreamRes.body) {
		const metered = meterOpenAiSseStream(upstreamRes.body, {
			clientAskedUsage,
			startedAtMs: opts.startedAt,
			onComplete: (summary) => {
				opts.onUsage({
					inputTokens: summary.inputTokens,
					outputTokens: summary.outputTokens,
					cachedTokens: summary.cachedTokens,
					ttftMs: summary.ttftMs,
				});
			},
		});
		return {
			response: new Response(metered, {
				status: upstreamRes.status,
				headers: {
					'content-type': 'text/event-stream; charset=utf-8',
					'cache-control': 'no-cache',
					'x-yoal-request-id': opts.requestId,
					'x-yoal-route': opts.routeName,
					...opts.extraHeaders,
				},
			}),
		};
	}

	if (opts.path === '/v1/audio/speech') {
		const audioBytes = new Uint8Array(await upstreamRes.arrayBuffer());
		opts.onUsage({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
		return {
			response: new Response(audioBytes, {
				status: upstreamRes.status,
				headers: {
					'content-type': upstreamRes.headers.get('content-type') ?? 'audio/mpeg',
					'x-yoal-request-id': opts.requestId,
					'x-yoal-route': opts.routeName,
					...opts.extraHeaders,
				},
			}),
		};
	}

	const text = await upstreamRes.text();
	let inputTokens = 0;
	let outputTokens = 0;
	let cachedTokens = 0;
	try {
		const parsed = JSON.parse(text) as {
			usage?: {
				prompt_tokens?: number;
				completion_tokens?: number;
				input_tokens?: number;
				output_tokens?: number;
				prompt_tokens_details?: { cached_tokens?: number };
			};
		};
		inputTokens = parsed.usage?.prompt_tokens ?? parsed.usage?.input_tokens ?? 0;
		outputTokens = parsed.usage?.completion_tokens ?? parsed.usage?.output_tokens ?? 0;
		cachedTokens = parsed.usage?.prompt_tokens_details?.cached_tokens ?? 0;
	} catch {}
	opts.onUsage({ inputTokens, outputTokens, cachedTokens });

	return {
		response: new Response(text, {
			status: upstreamRes.status,
			headers: {
				'content-type': upstreamRes.headers.get('content-type') ?? 'application/json',
				'x-yoal-request-id': opts.requestId,
				'x-yoal-route': opts.routeName,
				...opts.extraHeaders,
			},
		}),
	};
}

// ---------------------------------------------------------------------------
// Anthropic Messages adapter (OpenAI /v1/chat/completions ⇄ /v1/messages)
// ---------------------------------------------------------------------------

interface OpenAiMessage {
	role?: string;
	content?: unknown;
	tool_call_id?: string;
	tool_calls?: Array<{
		id?: string;
		type?: string;
		function?: { name?: string; arguments?: string };
	}>;
}

function parseDataUrl(url: string): { mediaType: string; data: string } | null {
	const match = /^data:([^;,]+);base64,(.+)$/i.exec(url);
	if (!match) return null;
	return { mediaType: match[1]!, data: match[2]! };
}

function convertContentToAnthropicBlocks(content: unknown): Array<Record<string, unknown>> {
	if (typeof content === 'string') {
		return content ? [{ type: 'text', text: content }] : [];
	}
	if (!Array.isArray(content)) return [];
	const blocks: Array<Record<string, unknown>> = [];
	for (const part of content) {
		if (typeof part === 'string') {
			blocks.push({ type: 'text', text: part });
			continue;
		}
		if (typeof part !== 'object' || part === null) continue;
		const p = part as Record<string, unknown>;
		if (p.type === 'text' && typeof p.text === 'string') {
			blocks.push({ type: 'text', text: p.text });
		} else if (p.type === 'image_url') {
			const rawUrl =
				typeof p.image_url === 'string'
					? p.image_url
					: typeof (p.image_url as { url?: string } | undefined)?.url === 'string'
						? (p.image_url as { url: string }).url
						: '';
			if (!rawUrl) continue;
			const dataUrl = parseDataUrl(rawUrl);
			if (dataUrl) {
				blocks.push({
					type: 'image',
					source: { type: 'base64', media_type: dataUrl.mediaType, data: dataUrl.data },
				});
			} else {
				blocks.push({
					type: 'image',
					source: { type: 'url', url: rawUrl },
				});
			}
		}
	}
	return blocks;
}

export function openAiToAnthropicRequest(
	body: Record<string, unknown>,
	providerModel: string,
): Record<string, unknown> {
	const rawMessages = Array.isArray(body.messages) ? (body.messages as OpenAiMessage[]) : [];
	const systemParts: string[] = [];
	const messages: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];

	const pushMerged = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>) => {
		if (blocks.length === 0) return;
		const prev = messages[messages.length - 1];
		if (prev && prev.role === role) {
			prev.content.push(...blocks);
		} else {
			messages.push({ role, content: blocks });
		}
	};

	for (const msg of rawMessages) {
		const role = msg.role ?? 'user';
		if (role === 'system' || role === 'developer') {
			if (typeof msg.content === 'string') {
				systemParts.push(msg.content);
			} else if (Array.isArray(msg.content)) {
				for (const p of msg.content) {
					if (typeof p === 'object' && p !== null && (p as { type?: string }).type === 'text') {
						systemParts.push(String((p as { text?: string }).text ?? ''));
					}
				}
			}
			continue;
		}
		if (role === 'tool') {
			const toolContent =
				typeof msg.content === 'string'
					? msg.content
					: JSON.stringify(msg.content ?? '');
			pushMerged('user', [
				{
					type: 'tool_result',
					tool_use_id: msg.tool_call_id ?? 'tool_call',
					content: toolContent,
				},
			]);
			continue;
		}
		if (role === 'assistant') {
			const blocks = convertContentToAnthropicBlocks(msg.content);
			if (Array.isArray(msg.tool_calls)) {
				for (const tc of msg.tool_calls) {
					let input: unknown = {};
					if (typeof tc.function?.arguments === 'string') {
						try {
							input = JSON.parse(tc.function.arguments);
						} catch {
							input = { raw: tc.function.arguments };
						}
					}
					blocks.push({
						type: 'tool_use',
						id: tc.id ?? `toolu_${Math.random().toString(36).slice(2, 10)}`,
						name: tc.function?.name ?? 'unknown',
						input,
					});
				}
			}
			pushMerged('assistant', blocks);
			continue;
		}
		// Default: user
		const blocks = convertContentToAnthropicBlocks(msg.content);
		pushMerged('user', blocks.length > 0 ? blocks : [{ type: 'text', text: '' }]);
	}

	const maxTokens =
		typeof body.max_completion_tokens === 'number'
			? body.max_completion_tokens
			: typeof body.max_tokens === 'number'
				? body.max_tokens
				: 4096;

	const out: Record<string, unknown> = {
		model: providerModel,
		max_tokens: maxTokens,
		messages,
	};
	if (systemParts.length > 0) out.system = systemParts.join('\n\n');
	if (typeof body.temperature === 'number') out.temperature = body.temperature;
	if (typeof body.top_p === 'number') out.top_p = body.top_p;
	if (body.stream === true) out.stream = true;
	if (typeof body.stop === 'string') out.stop_sequences = [body.stop];
	else if (Array.isArray(body.stop)) out.stop_sequences = body.stop.map(String);

	// Tools & tool_choice translation
	const rawTools = Array.isArray(body.tools) ? body.tools : [];
	if (rawTools.length > 0 && body.tool_choice !== 'none') {
		const tools: Array<Record<string, unknown>> = [];
		for (const t of rawTools) {
			if (typeof t !== 'object' || t === null) continue;
			const fn = (t as { function?: { name?: string; description?: string; parameters?: unknown } }).function;
			if (!fn?.name) continue;
			tools.push({
				name: fn.name,
				description: fn.description ?? '',
				input_schema: fn.parameters ?? { type: 'object', properties: {} },
			});
		}
		if (tools.length > 0) {
			out.tools = tools;
			if (body.tool_choice === 'auto') out.tool_choice = { type: 'auto' };
			else if (body.tool_choice === 'required') out.tool_choice = { type: 'any' };
			else if (typeof body.tool_choice === 'object' && body.tool_choice !== null) {
				const fnName = (body.tool_choice as { function?: { name?: string } }).function?.name;
				if (fnName) out.tool_choice = { type: 'tool', name: fnName };
			}
		}
	}

	return out;
}

export function mapAnthropicStopReason(reason: string | null | undefined): string {
	switch (reason) {
		case 'end_turn':
		case 'stop_sequence':
			return 'stop';
		case 'max_tokens':
			return 'length';
		case 'tool_use':
			return 'tool_calls';
		default:
			return 'stop';
	}
}

export function anthropicToOpenAiResponse(
	raw: Record<string, unknown>,
	responseModel: string,
): { payload: Record<string, unknown>; inputTokens: number; outputTokens: number; cachedTokens: number } {
	const blocks = Array.isArray(raw.content) ? (raw.content as Array<Record<string, unknown>>) : [];
	const textParts: string[] = [];
	const toolCalls: Array<Record<string, unknown>> = [];

	for (const block of blocks) {
		if (block.type === 'text' && typeof block.text === 'string') {
			textParts.push(block.text);
		} else if (block.type === 'tool_use') {
			toolCalls.push({
				id: String(block.id ?? `call_${toolCalls.length}`),
				type: 'function',
				function: {
					name: String(block.name ?? ''),
					arguments: JSON.stringify(block.input ?? {}),
				},
			});
		}
	}

	const usage = (raw.usage ?? {}) as {
		input_tokens?: number;
		output_tokens?: number;
		cache_read_input_tokens?: number;
	};
	const inputTokens = usage.input_tokens ?? 0;
	const outputTokens = usage.output_tokens ?? 0;
	const cachedTokens = usage.cache_read_input_tokens ?? 0;

	const message: Record<string, unknown> = {
		role: 'assistant',
		content: textParts.length > 0 ? textParts.join('') : null,
	};
	if (toolCalls.length > 0) message.tool_calls = toolCalls;

	return {
		inputTokens,
		outputTokens,
		cachedTokens,
		payload: {
			id: typeof raw.id === 'string' ? `chatcmpl_${raw.id}` : `chatcmpl_${Date.now()}`,
			object: 'chat.completion',
			created: Math.floor(Date.now() / 1000),
			model: responseModel,
			choices: [
				{
					index: 0,
					message,
					finish_reason: mapAnthropicStopReason(typeof raw.stop_reason === 'string' ? raw.stop_reason : null),
				},
			],
			usage: {
				prompt_tokens: inputTokens,
				completion_tokens: outputTokens,
				total_tokens: inputTokens + outputTokens,
				...(cachedTokens > 0 ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
			},
		},
	};
}

export function translateAnthropicSseToOpenAi(
	upstream: ReadableStream<Uint8Array>,
	opts: {
		responseModel: string;
		clientAskedUsage: boolean;
		startedAtMs: number;
		onComplete: (summary: StreamUsageSummary) => void;
	},
): ReadableStream<Uint8Array> {
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let buffer = '';
	let completionId = `chatcmpl_${Date.now()}`;
	const created = Math.floor(Date.now() / 1000);
	let inputTokens = 0;
	let outputTokens = 0;
	let cachedTokens = 0;
	let ttftMs: number | undefined;
	let finished = false;
	let toolCallIndex = -1;
	const blockToToolIdx = new Map<number, number>();

	const emitChunk = (controller: TransformStreamDefaultController<Uint8Array>, payload: Record<string, unknown>) => {
		controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
	};

	const finish = () => {
		if (finished) return;
		finished = true;
		opts.onComplete({ inputTokens, outputTokens, cachedTokens, ttftMs });
	};

	const processEvent = (
		eventName: string,
		dataStr: string,
		controller: TransformStreamDefaultController<Uint8Array>,
	) => {
		if (!dataStr) return;
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(dataStr) as Record<string, unknown>;
		} catch {
			return;
		}

		const type = typeof parsed.type === 'string' ? parsed.type : eventName;
		if (type === 'message_start') {
			const msg = (parsed.message ?? {}) as {
				id?: string;
				usage?: { input_tokens?: number; cache_read_input_tokens?: number };
			};
			if (msg.id) completionId = `chatcmpl_${msg.id}`;
			inputTokens = msg.usage?.input_tokens ?? 0;
			cachedTokens = msg.usage?.cache_read_input_tokens ?? 0;
			emitChunk(controller, {
				id: completionId,
				object: 'chat.completion.chunk',
				created,
				model: opts.responseModel,
				choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
			});
			return;
		}

		if (type === 'content_block_start') {
			const idx = typeof parsed.index === 'number' ? parsed.index : 0;
			const block = (parsed.content_block ?? {}) as { type?: string; id?: string; name?: string };
			if (block.type === 'tool_use') {
				toolCallIndex++;
				blockToToolIdx.set(idx, toolCallIndex);
				if (ttftMs === undefined) ttftMs = performance.now() - opts.startedAtMs;
				emitChunk(controller, {
					id: completionId,
					object: 'chat.completion.chunk',
					created,
					model: opts.responseModel,
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{
										index: toolCallIndex,
										id: block.id ?? `call_${toolCallIndex}`,
										type: 'function',
										function: { name: block.name ?? '', arguments: '' },
									},
								],
							},
							finish_reason: null,
						},
					],
				});
			}
			return;
		}

		if (type === 'content_block_delta') {
			const idx = typeof parsed.index === 'number' ? parsed.index : 0;
			const delta = (parsed.delta ?? {}) as { type?: string; text?: string; partial_json?: string };
			if (delta.type === 'text_delta' && typeof delta.text === 'string') {
				if (ttftMs === undefined) ttftMs = performance.now() - opts.startedAtMs;
				emitChunk(controller, {
					id: completionId,
					object: 'chat.completion.chunk',
					created,
					model: opts.responseModel,
					choices: [{ index: 0, delta: { content: delta.text }, finish_reason: null }],
				});
			} else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
				const tIdx = blockToToolIdx.get(idx) ?? Math.max(0, toolCallIndex);
				emitChunk(controller, {
					id: completionId,
					object: 'chat.completion.chunk',
					created,
					model: opts.responseModel,
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [{ index: tIdx, function: { arguments: delta.partial_json } }],
							},
							finish_reason: null,
						},
					],
				});
			}
			return;
		}

		if (type === 'message_delta') {
			const delta = (parsed.delta ?? {}) as { stop_reason?: string };
			const usage = (parsed.usage ?? {}) as { output_tokens?: number };
			if (typeof usage.output_tokens === 'number') outputTokens = usage.output_tokens;
			emitChunk(controller, {
				id: completionId,
				object: 'chat.completion.chunk',
				created,
				model: opts.responseModel,
				choices: [
					{
						index: 0,
						delta: {},
						finish_reason: mapAnthropicStopReason(delta.stop_reason),
					},
				],
			});
			return;
		}

		if (type === 'message_stop') {
			if (opts.clientAskedUsage) {
				emitChunk(controller, {
					id: completionId,
					object: 'chat.completion.chunk',
					created,
					model: opts.responseModel,
					choices: [],
					usage: {
						prompt_tokens: inputTokens,
						completion_tokens: outputTokens,
						total_tokens: inputTokens + outputTokens,
						...(cachedTokens > 0 ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
					},
				});
			}
			controller.enqueue(encoder.encode('data: [DONE]\n\n'));
			finish();
		}
	};

	const transform = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			buffer += decoder.decode(chunk, { stream: true });
			let idx: number;
			while ((idx = buffer.indexOf('\n\n')) !== -1) {
				const rawEvent = buffer.slice(0, idx);
				buffer = buffer.slice(idx + 2);
				let eventName = '';
				const dataLines: string[] = [];
				for (const line of rawEvent.split(/\r?\n/)) {
					if (line.startsWith('event:')) eventName = line.slice(6).trim();
					else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
				}
				if (dataLines.length > 0) {
					processEvent(eventName, dataLines.join('\n'), controller);
				}
			}
		},
		flush(controller) {
			if (buffer.trim()) {
				let eventName = '';
				const dataLines: string[] = [];
				for (const line of buffer.split(/\r?\n/)) {
					if (line.startsWith('event:')) eventName = line.slice(6).trim();
					else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
				}
				if (dataLines.length > 0) {
					processEvent(eventName, dataLines.join('\n'), controller);
				}
			}
			finish();
		},
	});

	return upstream.pipeThrough(transform);
}

export async function invokeAnthropic(opts: {
	provider: AiGatewayProvider;
	providerModel: string;
	routeName: string;
	body: Record<string, unknown>;
	requestId: string;
	extraHeaders: Record<string, string>;
	fetchFn: typeof fetch;
	signal?: AbortSignal;
	startedAt: number;
	onUsage: (summary: {
		inputTokens: number;
		outputTokens: number;
		cachedTokens: number;
		ttftMs?: number;
		error?: boolean;
	}) => void;
}): Promise<ProviderInvokeResult> {
	const isStream = opts.body.stream === true;
	const clientAskedUsage =
		typeof opts.body.stream_options === 'object' &&
		opts.body.stream_options !== null &&
		(opts.body.stream_options as Record<string, unknown>).include_usage === true;

	const anthropicBody = openAiToAnthropicRequest(opts.body, opts.providerModel);
	const targetUrl = joinProviderUrl(opts.provider.baseUrl, '/v1/messages');
	const headers: Record<string, string> = {
		...opts.provider.defaultHeaders,
		'content-type': 'application/json',
		'x-api-key': opts.provider.apiKey,
		'anthropic-version': '2023-06-01',
	};

	const upstreamRes = await opts.fetchFn(targetUrl, {
		method: 'POST',
		headers,
		body: JSON.stringify(anthropicBody),
		signal: opts.signal,
	});

	if (!upstreamRes.ok) {
		const retryableReason = classifyStatusFallbackReason(upstreamRes.status);
		const text = await upstreamRes.text();
		let message = text;
		try {
			const parsed = JSON.parse(text) as { error?: { message?: string } };
			if (parsed.error?.message) message = parsed.error.message;
		} catch {}
		return {
			retryableReason,
			response: new Response(
				JSON.stringify({
					error: {
						message,
						type: upstreamRes.status === 429 ? 'rate_limit_error' : 'upstream_error',
						code: `anthropic_${upstreamRes.status}`,
					},
				}),
				{
					status: upstreamRes.status === 529 ? 503 : upstreamRes.status,
					headers: {
						'content-type': 'application/json',
						'x-yoal-request-id': opts.requestId,
						'x-yoal-route': opts.routeName,
						...opts.extraHeaders,
					},
				},
			),
		};
	}

	if (isStream && upstreamRes.body) {
		const translated = translateAnthropicSseToOpenAi(upstreamRes.body, {
			responseModel: opts.routeName,
			clientAskedUsage,
			startedAtMs: opts.startedAt,
			onComplete: (summary) => {
				opts.onUsage({
					inputTokens: summary.inputTokens,
					outputTokens: summary.outputTokens,
					cachedTokens: summary.cachedTokens,
					ttftMs: summary.ttftMs,
				});
			},
		});
		return {
			response: new Response(translated, {
				status: 200,
				headers: {
					'content-type': 'text/event-stream; charset=utf-8',
					'cache-control': 'no-cache',
					'x-yoal-request-id': opts.requestId,
					'x-yoal-route': opts.routeName,
					...opts.extraHeaders,
				},
			}),
		};
	}

	const raw = (await upstreamRes.json()) as Record<string, unknown>;
	const converted = anthropicToOpenAiResponse(raw, opts.routeName);
	opts.onUsage({
		inputTokens: converted.inputTokens,
		outputTokens: converted.outputTokens,
		cachedTokens: converted.cachedTokens,
	});

	return {
		response: new Response(JSON.stringify(converted.payload), {
			status: 200,
			headers: {
				'content-type': 'application/json',
				'x-yoal-request-id': opts.requestId,
				'x-yoal-route': opts.routeName,
				...opts.extraHeaders,
			},
		}),
	};
}
