import type { Principal } from '@yoal/contracts';
import * as z from 'zod';

/**
 * The dashboard hop of the AI playground's streaming chat (D464): browser → here → the AI gateway.
 *
 * The dashboard session authenticates the person and `ai:invoke` on the organisation authorises
 * the call, the same permission an AI key carries. The gateway only takes AI keys and workload
 * JWTs, so this hop mints a five-minute `aud: ai` JWT for the organisation and adds it on the
 * upstream request; it never reaches the browser or a log line. The answer is the gateway's SSE
 * body, forwarded untouched, so usage, limits, policies and logs work exactly as for an app.
 */

export interface AiPlaygroundDeps {
	enabled(): boolean;
	canInvoke(principal: Principal): boolean;
	/** The gateway's OpenAI base URL, ending in `/v1`. */
	gatewayUrl(): string;
	/** A short-lived bearer the gateway accepts for this organisation. */
	mintToken(principal: Principal): Promise<string>;
	fetch?: typeof fetch;
}

/** What the browser sends. Text only: images and files stay on the snippets path for now. */
export const playgroundChatSchema = z.object({
	model: z.string().trim().min(1).max(200),
	messages: z
		.array(
			z.object({
				role: z.enum(['system', 'user', 'assistant']),
				content: z.string().max(100_000)
			})
		)
		.min(1)
		.max(64),
	temperature: z.number().min(0).max(2).optional(),
	max_tokens: z.number().int().min(1).max(32_768).optional()
});
export type PlaygroundChatInput = z.infer<typeof playgroundChatSchema>;

/** Request bodies past this are refused before parsing (chat JSON). */
export const PLAYGROUND_MAX_BODY_BYTES = 512 * 1024;
/** Request bodies past this are refused before parsing (media uploads: images, PDFs, audio). */
export const PLAYGROUND_MAX_MEDIA_BYTES = 15 * 1024 * 1024;

export const PLAYGROUND_INVOKE_TASKS = [
	'moderate',
	'detect',
	'read',
	'speak',
	'transcribe',
	'embed',
	'rerank'
] as const;
export type PlaygroundInvokeTask = (typeof PLAYGROUND_INVOKE_TASKS)[number];

const INVOKE_TASK_PATHS: Record<PlaygroundInvokeTask, string> = {
	moderate: '/moderations',
	detect: '/images/detect',
	read: '/read',
	speak: '/audio/speech',
	transcribe: '/audio/transcriptions',
	embed: '/embeddings',
	rerank: '/rerank'
};

export const playgroundInvokeJsonSchema = z.discriminatedUnion('task', [
	z.object({
		task: z.literal('moderate'),
		model: z.string().trim().min(1).max(200),
		url: z.string().trim().min(1).max(4096),
		threshold: z.number().min(0).max(1).optional()
	}),
	z.object({
		task: z.literal('detect'),
		model: z.string().trim().min(1).max(200),
		url: z.string().trim().min(1).max(4096),
		threshold: z.number().min(0).max(1).optional(),
		labels: z.array(z.string().trim().min(1).max(80)).max(50).optional()
	}),
	z.object({
		task: z.literal('read'),
		model: z.string().trim().min(1).max(200),
		url: z.string().trim().min(1).max(4096),
		max_pages: z.number().int().min(1).max(50).optional()
	}),
	z.object({
		task: z.literal('speak'),
		model: z.string().trim().min(1).max(200),
		input: z.string().trim().min(1).max(20_000),
		voice: z.string().trim().min(1).max(80).optional(),
		speed: z.number().min(0.25).max(4).optional(),
		lang: z.string().trim().min(1).max(32).optional()
	}),
	z.object({
		task: z.literal('embed'),
		model: z.string().trim().min(1).max(200),
		input: z.array(z.string().min(1).max(32_000)).min(1).max(64)
	}),
	z.object({
		task: z.literal('rerank'),
		model: z.string().trim().min(1).max(200),
		query: z.string().trim().min(1).max(8_000),
		documents: z.array(z.string().min(1).max(32_000)).min(1).max(64),
		top_n: z.number().int().min(1).max(64).optional()
	})
]);
export type PlaygroundInvokeJsonInput = z.infer<typeof playgroundInvokeJsonSchema>;

const NO_STORE = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } as const;

/** Errors use the OpenAI shape the gateway also answers with, so the browser parses one kind. */
export function playgroundError(status: number, message: string, code = 'playground_error'): Response {
	return Response.json({ error: { message, code } }, { status, headers: NO_STORE });
}

/** The body the gateway gets: always streamed, always with the usage chunk at the end. */
export function gatewayChatBody(input: PlaygroundChatInput): Record<string, unknown> {
	return {
		model: input.model,
		messages: input.messages,
		stream: true,
		stream_options: { include_usage: true },
		...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
		...(input.max_tokens !== undefined ? { max_tokens: input.max_tokens } : {})
	};
}

export async function handlePlaygroundStream(
	deps: AiPlaygroundDeps,
	call: { principal: Principal | undefined; request: Request }
): Promise<Response> {
	const { principal, request } = call;
	if (!principal) return playgroundError(401, 'Sign in to use the playground.', 'unauthorized');
	if (!deps.enabled()) return playgroundError(404, 'AI is turned off on this install.', 'not_found');
	if (!deps.canInvoke(principal))
		return playgroundError(
			403,
			'You need permission to call AI models (ai:invoke) in this organisation.',
			'forbidden'
		);

	const length = Number(request.headers.get('content-length') ?? '0');
	if (length > PLAYGROUND_MAX_BODY_BYTES)
		return playgroundError(413, 'The prompt is too long for the playground.', 'too_large');
	let raw: string;
	try {
		raw = await request.text();
	} catch {
		return playgroundError(400, 'Could not read the request.', 'bad_request');
	}
	if (raw.length > PLAYGROUND_MAX_BODY_BYTES)
		return playgroundError(413, 'The prompt is too long for the playground.', 'too_large');
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		return playgroundError(400, 'The request body must be JSON.', 'bad_request');
	}
	const parsed = playgroundChatSchema.safeParse(json);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		const where = issue?.path.join('.') || 'body';
		return playgroundError(400, `${where}: ${issue?.message ?? 'invalid'}`, 'bad_request');
	}

	let token: string;
	try {
		token = await deps.mintToken(principal);
	} catch {
		return playgroundError(503, 'Could not sign a gateway token. Try again shortly.', 'token_failed');
	}

	const base = deps.gatewayUrl().replace(/\/+$/, '');
	const fetchFn = deps.fetch ?? fetch;
	let upstream: Response;
	try {
		upstream = await fetchFn(`${base}/chat/completions`, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${token}`,
				'content-type': 'application/json',
				accept: 'text/event-stream'
			},
			body: JSON.stringify(gatewayChatBody(parsed.data)),
			// Stop in the browser aborts this request, and the gateway stops the model.
			signal: request.signal
		});
	} catch (error) {
		if (request.signal.aborted) return playgroundError(499, 'Stopped.', 'aborted');
		const reason = error instanceof Error ? error.message : String(error);
		return playgroundError(502, `Could not reach the AI gateway at ${base}: ${reason}`, 'gateway_unreachable');
	}

	if (!upstream.ok || !upstream.body) {
		return relayGatewayError(upstream);
	}

	return new Response(upstream.body, {
		status: 200,
		headers: {
			...NO_STORE,
			'content-type': 'text/event-stream; charset=utf-8',
			'x-accel-buffering': 'no'
		}
	});
}

async function relayGatewayError(upstream: Response): Promise<Response> {
	const text = (await upstream.text().catch(() => '')).slice(0, 4000);
	let message = text || upstream.statusText || 'The gateway refused the request.';
	let code = 'gateway_error';
	try {
		const body = JSON.parse(text) as { error?: { message?: unknown; code?: unknown } | string };
		if (typeof body.error === 'string') message = body.error;
		else if (body.error && typeof body.error.message === 'string') {
			message = body.error.message;
			if (typeof body.error.code === 'string') code = body.error.code;
		}
	} catch {
		// Not JSON: keep the text.
	}
	return playgroundError(upstream.ok ? 502 : upstream.status, message, code);
}

/** Builds the gateway JSON payload for a validated non-chat playground request. */
export function gatewayInvokeBody(input: PlaygroundInvokeJsonInput): Record<string, unknown> {
	switch (input.task) {
		case 'moderate':
			return {
				model: input.model,
				input: [{ type: 'image_url', image_url: { url: input.url } }],
				...(input.threshold !== undefined ? { threshold: input.threshold } : {})
			};
		case 'detect':
			return {
				model: input.model,
				input: { url: input.url },
				...(input.threshold !== undefined ? { threshold: input.threshold } : {}),
				...(input.labels && input.labels.length > 0 ? { labels: input.labels } : {})
			};
		case 'read':
			return {
				model: input.model,
				input: { url: input.url },
				...(input.max_pages !== undefined ? { max_pages: input.max_pages } : {})
			};
		case 'speak':
			return {
				model: input.model,
				input: input.input,
				...(input.voice ? { voice: input.voice } : {}),
				...(input.speed !== undefined ? { speed: input.speed } : {}),
				...(input.lang ? { lang: input.lang } : {})
			};
		case 'embed':
			return { model: input.model, input: input.input };
		case 'rerank':
			return {
				model: input.model,
				query: input.query,
				documents: input.documents,
				...(input.top_n !== undefined ? { top_n: input.top_n } : {})
			};
	}
}

function isInvokeTask(value: string): value is PlaygroundInvokeTask {
	return (PLAYGROUND_INVOKE_TASKS as readonly string[]).includes(value);
}

const MULTIPART_TASKS = new Set<PlaygroundInvokeTask>(['moderate', 'detect', 'read', 'transcribe']);

/**
 * Runs one non-chat AI service request from the dashboard playground (moderation, image detection,
 * OCR/read, TTS, transcription, embeddings, rerank) via the AI gateway using a short-lived
 * workload JWT. Supports both `multipart/form-data` file uploads and JSON payloads.
 */
export async function handlePlaygroundInvoke(
	deps: AiPlaygroundDeps,
	call: { principal: Principal | undefined; request: Request }
): Promise<Response> {
	const { principal, request } = call;
	if (!principal) return playgroundError(401, 'Sign in to use the playground.', 'unauthorized');
	if (!deps.enabled()) return playgroundError(404, 'AI is turned off on this install.', 'not_found');
	if (!deps.canInvoke(principal))
		return playgroundError(
			403,
			'You need permission to call AI models (ai:invoke) in this organisation.',
			'forbidden'
		);

	const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
	const isMultipart = contentType.includes('multipart/form-data');
	const limit = isMultipart ? PLAYGROUND_MAX_MEDIA_BYTES : PLAYGROUND_MAX_BODY_BYTES;
	const length = Number(request.headers.get('content-length') ?? '0');
	if (length > limit) {
		return playgroundError(
			413,
			isMultipart ? 'File is too large for the playground (max 15 MiB).' : 'Request is too large for the playground.',
			'too_large'
		);
	}

	let targetPath: string;
	let upstreamInit: RequestInit;
	let task: PlaygroundInvokeTask;

	if (isMultipart) {
		let rawBytes: Uint8Array;
		try {
			rawBytes = new Uint8Array(await request.arrayBuffer());
		} catch {
			return playgroundError(400, 'Could not read the uploaded file.', 'bad_request');
		}
		if (rawBytes.byteLength > limit) {
			return playgroundError(413, 'File is too large for the playground (max 15 MiB).', 'too_large');
		}
		let form: Awaited<ReturnType<Response['formData']>>;
		try {
			form = await new Response(rawBytes, {
				headers: { 'content-type': request.headers.get('content-type') ?? 'multipart/form-data' }
			}).formData();
		} catch {
			return playgroundError(400, 'Request body must be valid multipart/form-data.', 'bad_request');
		}
		const rawTask = String(form.get('task') ?? '').trim();
		if (!isInvokeTask(rawTask) || !MULTIPART_TASKS.has(rawTask)) {
			return playgroundError(400, 'task: must be moderate, detect, read or transcribe for file uploads.', 'bad_request');
		}
		task = rawTask;
		const model = String(form.get('model') ?? '').trim();
		if (!model || model.length > 200) {
			return playgroundError(400, 'model: required.', 'bad_request');
		}
		const file = form.get('file');
		if (!(file instanceof Blob) || file.size === 0) {
			return playgroundError(400, 'file: attach a non-empty file.', 'bad_request');
		}
		const forward = new FormData();
		forward.set('model', model);
		const fileName = 'name' in file && typeof file.name === 'string' && file.name ? file.name : 'upload';
		forward.set('file', file, fileName);
		for (const opt of ['threshold', 'max_pages', 'labels'] as const) {
			const val = form.get(opt);
			if (typeof val === 'string' && val.trim()) forward.set(opt, val.trim());
		}
		targetPath = INVOKE_TASK_PATHS[task];
		upstreamInit = { method: 'POST', body: forward };
	} else {
		let raw: string;
		try {
			raw = await request.text();
		} catch {
			return playgroundError(400, 'Could not read the request.', 'bad_request');
		}
		if (raw.length > limit) {
			return playgroundError(413, 'Request is too large for the playground.', 'too_large');
		}
		let json: unknown;
		try {
			json = JSON.parse(raw);
		} catch {
			return playgroundError(400, 'The request body must be JSON.', 'bad_request');
		}
		const parsed = playgroundInvokeJsonSchema.safeParse(json);
		if (!parsed.success) {
			const issue = parsed.error.issues[0];
			const where = issue?.path.join('.') || 'body';
			return playgroundError(400, `${where}: ${issue?.message ?? 'invalid'}`, 'bad_request');
		}
		task = parsed.data.task;
		targetPath = INVOKE_TASK_PATHS[task];
		upstreamInit = {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(gatewayInvokeBody(parsed.data))
		};
	}

	let token: string;
	try {
		token = await deps.mintToken(principal);
	} catch {
		return playgroundError(503, 'Could not sign a gateway token. Try again shortly.', 'token_failed');
	}

	const base = deps.gatewayUrl().replace(/\/+$/, '');
	const fetchFn = deps.fetch ?? fetch;
	const headers = new Headers(upstreamInit.headers);
	headers.set('authorization', `Bearer ${token}`);

	let upstream: Response;
	try {
		upstream = await fetchFn(`${base}${targetPath}`, {
			...upstreamInit,
			headers,
			signal: request.signal
		});
	} catch (error) {
		if (request.signal.aborted) return playgroundError(499, 'Stopped.', 'aborted');
		const reason = error instanceof Error ? error.message : String(error);
		return playgroundError(502, `Could not reach the AI gateway at ${base}: ${reason}`, 'gateway_unreachable');
	}

	if (!upstream.ok) {
		return relayGatewayError(upstream);
	}

	const outHeaders = new Headers(NO_STORE);
	const outCt = upstream.headers.get('content-type') ?? (task === 'speak' ? 'audio/wav' : 'application/json');
	outHeaders.set('content-type', outCt);
	for (const pass of ['x-yoal-request-id', 'x-yoal-audio-seconds', 'x-yoal-route', 'x-yoal-copy'] as const) {
		const v = upstream.headers.get(pass);
		if (v) outHeaders.set(pass, v);
	}

	if (task === 'speak' || outCt.startsWith('audio/')) {
		const bytes = new Uint8Array(await upstream.arrayBuffer());
		return new Response(bytes, { status: 200, headers: outHeaders });
	}
	const bodyText = await upstream.text();
	return new Response(bodyText, { status: 200, headers: outHeaders });
}
