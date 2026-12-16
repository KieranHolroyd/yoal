import { createChatStreamParser, type ChatStreamEvent } from './sse.js';

/**
 * Reads one streamed chat completion from the dashboard's playground endpoint (D464) and hands
 * each event to `onEvent` as it arrives. Throws with the gateway's message when the request is
 * refused; an abort (Stop) resolves quietly with `aborted: true`.
 */

export interface PlaygroundChatRequest {
	model: string;
	messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
	temperature?: number;
	max_tokens?: number;
}

export interface StreamOutcome {
	aborted: boolean;
}

export const PLAYGROUND_STREAM_PATH = '/ai/playground/stream';

export async function streamChat(options: {
	body: PlaygroundChatRequest;
	signal: AbortSignal;
	onEvent: (event: ChatStreamEvent) => void;
	url?: string;
	fetch?: typeof fetch;
}): Promise<StreamOutcome> {
	const fetchFn = options.fetch ?? fetch;
	let response: Response;
	try {
		response = await fetchFn(options.url ?? PLAYGROUND_STREAM_PATH, {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
			body: JSON.stringify(options.body),
			signal: options.signal
		});
	} catch (error) {
		if (options.signal.aborted) return { aborted: true };
		throw new Error(error instanceof Error ? error.message : 'Network error', { cause: error });
	}

	if (!response.ok || !response.body) {
		throw new Error(await errorMessage(response));
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const parser = createChatStreamParser();
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			for (const event of parser.push(decoder.decode(value, { stream: true }))) options.onEvent(event);
		}
		for (const event of parser.push(decoder.decode())) options.onEvent(event);
		for (const event of parser.end()) options.onEvent(event);
	} catch (error) {
		if (options.signal.aborted) return { aborted: true };
		throw new Error(error instanceof Error ? error.message : 'The stream broke off.', { cause: error });
	} finally {
		reader.releaseLock();
	}
	return { aborted: false };
}

async function errorMessage(response: Response): Promise<string> {
	const text = await response.text().catch(() => '');
	try {
		const body = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
		if (typeof body.error === 'string') return body.error;
		if (body.error && typeof body.error.message === 'string') return body.error.message;
		if (typeof body.message === 'string') return body.message;
	} catch {
		// Fall through to the raw text.
	}
	return text.slice(0, 300) || `The request failed (${response.status}).`;
}
