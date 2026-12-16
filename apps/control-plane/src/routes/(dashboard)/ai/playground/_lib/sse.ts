/**
 * Server-sent events from an OpenAI-shaped streaming chat completion (D464), parsed as bytes
 * arrive. Chunks split lines anywhere, so the parser keeps the unfinished tail until its newline.
 * Pure: the playground feeds it decoded text; `bun test` feeds it strings.
 */

export interface StreamUsage {
	promptTokens: number;
	completionTokens: number;
}

export type ChatStreamEvent =
	| { type: 'delta'; text: string }
	/** `reasoning_content` from thinking models (llama.cpp with Qwen3), shown apart from the answer. */
	| { type: 'reasoning'; text: string }
	| { type: 'usage'; usage: StreamUsage }
	| { type: 'finish'; reason: string }
	| { type: 'error'; message: string }
	| { type: 'done' };

/** Events from one `data:` payload of a chat completion chunk. */
export function chatEventsFromData(data: string): ChatStreamEvent[] {
	const raw = data.trim();
	if (!raw) return [];
	if (raw === '[DONE]') return [{ type: 'done' }];
	let chunk: unknown;
	try {
		chunk = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!chunk || typeof chunk !== 'object') return [];
	const out: ChatStreamEvent[] = [];
	const body = chunk as {
		error?: { message?: unknown } | string;
		choices?: Array<{
			delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
			finish_reason?: unknown;
		}>;
		usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } | null;
	};
	if (body.error) {
		const message =
			typeof body.error === 'string'
				? body.error
				: typeof body.error.message === 'string'
					? body.error.message
					: 'The model stopped with an error.';
		out.push({ type: 'error', message });
		return out;
	}
	for (const choice of body.choices ?? []) {
		const delta = choice?.delta;
		const reasoning = delta?.reasoning_content ?? delta?.reasoning;
		if (typeof reasoning === 'string' && reasoning) out.push({ type: 'reasoning', text: reasoning });
		if (typeof delta?.content === 'string' && delta.content)
			out.push({ type: 'delta', text: delta.content });
		if (typeof choice?.finish_reason === 'string' && choice.finish_reason)
			out.push({ type: 'finish', reason: choice.finish_reason });
	}
	const usage = body.usage;
	if (usage && typeof usage === 'object') {
		const promptTokens = Number(usage.prompt_tokens);
		const completionTokens = Number(usage.completion_tokens);
		if (Number.isFinite(promptTokens) && Number.isFinite(completionTokens))
			out.push({ type: 'usage', usage: { promptTokens, completionTokens } });
	}
	return out;
}

/** An incremental SSE parser: `push` decoded text, `end` when the stream closes. */
export function createChatStreamParser() {
	let buffer = '';
	let data: string[] = [];

	const flushEvent = (): ChatStreamEvent[] => {
		if (data.length === 0) return [];
		const payload = data.join('\n');
		data = [];
		return chatEventsFromData(payload);
	};

	const line = (text: string): ChatStreamEvent[] => {
		if (text === '') return flushEvent();
		if (text.startsWith(':')) return [];
		const colon = text.indexOf(':');
		const field = colon === -1 ? text : text.slice(0, colon);
		let value = colon === -1 ? '' : text.slice(colon + 1);
		if (value.startsWith(' ')) value = value.slice(1);
		if (field === 'data') data.push(value);
		return [];
	};

	return {
		push(chunk: string): ChatStreamEvent[] {
			buffer += chunk;
			const out: ChatStreamEvent[] = [];
			let index: number;
			while ((index = buffer.search(/\r\n|\r|\n/)) !== -1) {
				const text = buffer.slice(0, index);
				const width = buffer.startsWith('\r\n', index) ? 2 : 1;
				// A lone `\r` at the very end may be half of `\r\n`: wait for the next chunk.
				if (width === 1 && buffer[index] === '\r' && index === buffer.length - 1) break;
				buffer = buffer.slice(index + width);
				out.push(...line(text));
			}
			return out;
		},
		end(): ChatStreamEvent[] {
			const out: ChatStreamEvent[] = [];
			if (buffer) {
				out.push(...line(buffer.replace(/\r$/, '')));
				buffer = '';
			}
			out.push(...flushEvent());
			return out;
		}
	};
}
