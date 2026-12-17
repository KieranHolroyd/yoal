/**
 * Client helper for non-chat AI playground runs (moderate, detect, read, speak, transcribe,
 * embed, rerank) via `POST /(dashboard)/ai/playground/invoke`.
 */

export type InvokeTask = 'moderate' | 'detect' | 'read' | 'speak' | 'transcribe' | 'embed' | 'rerank';

export interface InvokeRequest {
	task: InvokeTask;
	model: string;
	file?: File | null;
	url?: string;
	text?: string;
	documents?: string[];
	threshold?: number;
	maxPages?: number;
	labels?: string[];
	voice?: string;
	speed?: number;
}

export type InvokeResult =
	| {
			aborted: true;
	  }
	| {
			aborted: false;
			kind: 'json';
			data: Record<string, unknown>;
			elapsedMs: number;
			requestId: string | null;
	  }
	| {
			aborted: false;
			kind: 'audio';
			blob: Blob;
			contentType: string;
			audioSeconds: number | null;
			elapsedMs: number;
			requestId: string | null;
	  };

export const PLAYGROUND_INVOKE_PATH = '/ai/playground/invoke';

export async function invokeTask(options: {
	input: InvokeRequest;
	signal: AbortSignal;
	url?: string;
	fetch?: typeof fetch;
}): Promise<InvokeResult> {
	const fetchFn = options.fetch ?? fetch;
	const { input } = options;
	const startedAt = performance.now();

	let init: RequestInit;
	if (input.file) {
		const form = new FormData();
		form.set('task', input.task);
		form.set('model', input.model);
		form.set('file', input.file, input.file.name || 'upload');
		if (input.threshold !== undefined) form.set('threshold', String(input.threshold));
		if (input.maxPages !== undefined) form.set('max_pages', String(input.maxPages));
		if (input.labels && input.labels.length > 0) form.set('labels', input.labels.join(','));
		init = { method: 'POST', body: form, signal: options.signal };
	} else {
		const body = buildJsonPayload(input);
		init = {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
			signal: options.signal
		};
	}

	let response: Response;
	try {
		response = await fetchFn(options.url ?? PLAYGROUND_INVOKE_PATH, init);
	} catch (error) {
		if (options.signal.aborted) return { aborted: true };
		throw new Error(error instanceof Error ? error.message : 'Network error', { cause: error });
	}

	const elapsedMs = Math.round(performance.now() - startedAt);
	if (!response.ok) {
		throw new Error(await extractError(response));
	}

	const requestId = response.headers.get('x-yoal-request-id');
	const contentType = response.headers.get('content-type') ?? 'application/json';
	if (input.task === 'speak' || contentType.startsWith('audio/')) {
		const blob = await response.blob();
		const secsRaw = response.headers.get('x-yoal-audio-seconds');
		const secs = secsRaw ? Number(secsRaw) : NaN;
		return {
			aborted: false,
			kind: 'audio',
			blob,
			contentType,
			audioSeconds: Number.isFinite(secs) && secs > 0 ? secs : null,
			elapsedMs,
			requestId
		};
	}

	const data = (await response.json()) as Record<string, unknown>;
	return { aborted: false, kind: 'json', data, elapsedMs, requestId };
}

function buildJsonPayload(input: InvokeRequest): Record<string, unknown> {
	switch (input.task) {
		case 'moderate':
			return {
				task: 'moderate',
				model: input.model,
				url: input.url ?? '',
				...(input.threshold !== undefined ? { threshold: input.threshold } : {})
			};
		case 'detect':
			return {
				task: 'detect',
				model: input.model,
				url: input.url ?? '',
				...(input.threshold !== undefined ? { threshold: input.threshold } : {}),
				...(input.labels && input.labels.length > 0 ? { labels: input.labels } : {})
			};
		case 'read':
			return {
				task: 'read',
				model: input.model,
				url: input.url ?? '',
				...(input.maxPages !== undefined ? { max_pages: input.maxPages } : {})
			};
		case 'speak':
			return {
				task: 'speak',
				model: input.model,
				input: input.text ?? '',
				...(input.voice ? { voice: input.voice } : {}),
				...(input.speed !== undefined ? { speed: input.speed } : {})
			};
		case 'embed': {
			const lines = (input.text ?? '')
				.split('\n')
				.map((line) => line.trim())
				.filter(Boolean);
			return {
				task: 'embed',
				model: input.model,
				input: lines.length > 0 ? lines : ['']
			};
		}
		case 'rerank':
			return {
				task: 'rerank',
				model: input.model,
				query: input.text ?? '',
				documents: input.documents ?? []
			};
		case 'transcribe':
			return { task: 'transcribe', model: input.model };
	}
}

async function extractError(response: Response): Promise<string> {
	const text = await response.text().catch(() => '');
	try {
		const body = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
		if (typeof body.error === 'string') return body.error;
		if (body.error && typeof body.error.message === 'string') return body.error.message;
		if (typeof body.message === 'string') return body.message;
	} catch {
		// Fall through to raw text.
	}
	return text.slice(0, 300) || `The request failed (${response.status}).`;
}
