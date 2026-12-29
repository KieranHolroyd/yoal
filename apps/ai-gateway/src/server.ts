import { randomUUID } from 'node:crypto';
import type {
	AiAliasFallbackReason,
	AiGatewayAlias,
	AiGatewayCopy,
	AiGatewayDesired,
	AiGatewayDirectRoute,
	AiGatewayProvider,
	AiGatewayRoute,
	AiTask,
	AiUsageRecord,
	NodeLogBatch,
} from '@yoal/contracts';
import { GatewayAuthIndex, isModelAllowed, type AuthenticatedCaller } from './auth.ts';
import {
	buildExactMatchCacheKey,
	evaluateCacheEligibility,
	GatewayResponseCache,
	isTargetDeterministic,
	responseHasToolCalls,
	type CacheTargetDescriptor,
} from './cache.ts';
import { LimitWindowSync } from './limit-sync.ts';
import { GatewayLimiter } from './limits.ts';
import {
	classifyStatusFallbackReason,
	invokeAnthropic,
	invokeOpenAiCompatible,
} from './providers.ts';
import { estimateRequestTokens, meterOpenAiSseStream, resolveMediaBytes } from './translate.ts';
import { GatewayUsageTracker } from './usage.ts';
import { clipAttribute, GatewayLogPostError, GatewayRequestLog, severityForStatus } from './request-log.ts';

/**
 * What one request touched, filled in as it goes (docs/AI.md §7.8): the request line written when
 * it finishes needs the caller, the route and server it reached and any upstream error, which are
 * known in different handlers.
 */
interface RequestNote {
	requestId: string;
	method: string;
	path: string;
	startedAt: number;
	caller?: AuthenticatedCaller;
	model?: string;
	task?: AiTask;
	route?: string;
	serverId?: string;
	provider?: string;
	copyId?: string;
	direct?: boolean;
	cache?: 'hit' | 'miss';
	/** What may be sent ahead of a slow answer; absent when nothing may. */
	keepAlive?: KeepAliveKind;
	upstreamError?: string;
	/** Targets that failed before a fallback answered (`route:status`). */
	attempts: string[];
	/** Only kept when the caller's policy is `logging: full`. */
	body?: Record<string, unknown>;
}

type ResolvedTarget =
	| { kind: 'local'; route: AiGatewayRoute; routeName: string }
	| { kind: 'provider'; provider: AiGatewayProvider; providerModel: string; routeName: string };

interface ExecutionPlan {
	targets: ResolvedTarget[];
	fallbackOn: Set<AiAliasFallbackReason>;
	timeoutMs: number | null;
	aliasName: string | null;
	alias: AiGatewayAlias | null;
}

export interface AiGatewayLogEntry {
	requestId: string;
	orgId: string;
	projectId: string | null;
	keyId: string | null;
	route: string;
	path: string;
	status: number;
	latencyMs: number;
	loggingMode: 'metadata' | 'full';
	/** Only populated when `caller.policy.logging === 'full'` (opt-in, AI17). */
	requestBody?: unknown;
}

export interface AiGatewayRuntimeOptions {
	/** Optional override for calling upstream engines and external media URLs (used in tests). */
	fetchFn?: typeof fetch;
	/** Optional callback invoked when a request hits a `stopped` server (`idle.mode: stop`). */
	onWake?: (serverId: string) => Promise<void>;
	/** Optional callback invoked when usage batches flush. */
	onFlushUsage?: (records: AiUsageRecord[]) => Promise<void>;
	/** Optional callback for opted-in `metadata` / `full` AI request logs (AI17, N5). */
	onLogEntry?: (entry: AiGatewayLogEntry) => void;
	/** Request lines and operator journal (docs/AI.md §7.8); defaults to posting to the control plane. */
	requestLog?: GatewayRequestLog;
	/** Node bearer token used when calling control-plane `/api/agent/ai/{wake,usage}`. */
	nodeToken?: string;
	/** Poll interval when waiting for a waking server to pass readiness (default 250 ms). */
	wakePollIntervalMs?: number;
	/** When a slow answer behind Cloudflare starts early, and how often it says so (tests). */
	keepAliveAfterMs?: number;
	keepAliveEveryMs?: number;
	/** Optional exact-match response cache instance (defaults to bounded in-memory LRU). */
	cache?: GatewayResponseCache;
	/** Optional byte cap for the default in-memory exact-match response cache. */
	cacheMaxBytes?: number;
	/** Optional clock override (used in tests). */
	now?: () => number;
	/** How long a shared-window sync stays trusted before limits fall back to per-gateway shares (D460). */
	limitSyncStaleAfterMs?: number;
}

/**
 * `code` and `message` of an error answer, for the request line: the gateway's own
 * `{error: {code, message}}`, an engine's `{error: "…"}`/`{detail: "…"}`/`{message: "…"}`, or the
 * first 500 characters of anything else. Reads a clone, never the body the client gets, and gives
 * up after 5 s so a stalled upstream cannot hold a line forever.
 */
async function readErrorBody(response: Response): Promise<{ code: string | null; message: string | null }> {
	let text: string;
	try {
		const clone = response.clone();
		text = await Promise.race([
			clone.text(),
			new Promise<string>((resolve) => setTimeout(() => resolve(''), 5_000)),
		]);
	} catch {
		return { code: null, message: null };
	}
	text = text.trim();
	if (!text) return { code: null, message: null };
	try {
		const parsed = JSON.parse(text) as Record<string, unknown>;
		const error = parsed.error;
		if (error && typeof error === 'object') {
			const e = error as Record<string, unknown>;
			return {
				code: typeof e.code === 'string' ? e.code : typeof e.type === 'string' ? e.type : null,
				message: typeof e.message === 'string' ? e.message.slice(0, 2_000) : null,
			};
		}
		for (const key of ['error', 'detail', 'message'] as const) {
			const value = parsed[key];
			if (typeof value === 'string') return { code: null, message: value.slice(0, 2_000) };
		}
	} catch {}
	return { code: null, message: text.slice(0, 500) };
}

function errorJson(
	status: number,
	code: string,
	message: string,
	requestId: string,
	extraHeaders: Record<string, string> = {},
): Response {
	return new Response(
		JSON.stringify({
			error: {
				message,
				type: status >= 500 ? 'server_error' : status === 429 ? 'rate_limit_error' : 'invalid_request_error',
				code,
			},
		}),
		{
			status,
			headers: {
				'content-type': 'application/json',
				'x-yoal-request-id': requestId,
				...extraHeaders,
			},
		},
	);
}

/** Largest usage POST the control plane accepts (`aiUsageBatchSchema`); bigger backlogs go in chunks. */
const USAGE_POST_MAX_RECORDS = 2000;

/** Gateway paths that accept image/PDF payloads via JSON, `multipart/form-data`, or raw binary bytes. */
const MEDIA_UPLOAD_PATHS = new Set(['/v1/moderations', '/v1/read', '/v1/images/detect', '/v1/images/redact']);

/** Client-supplied media input failed validation or SSRF egress check; never ejects a healthy model copy. */
class MediaInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'MediaInputError';
	}
}

/** The model takes no input of this kind. Another model of the same alias may. */
class UnsupportedInputError extends MediaInputError {}

async function resolveMediaInput(
	input: { url?: string; data?: string; mime?: string },
	maxBytes: number,
	fetchFn: typeof fetch,
): Promise<{ bytes: Uint8Array; mime: string }> {
	try {
		return await resolveMediaBytes(input, maxBytes, fetchFn);
	} catch (error) {
		throw new MediaInputError(error instanceof Error ? error.message : String(error));
	}
}

/** The texts and pictures of a chat (`messages`), completion (`prompt`) or response (`input`) request. */
function moderatedContent(body: Record<string, unknown>): { texts: string[]; images: string[] } {
	const texts: string[] = [];
	const images: string[] = [];
	const visit = (value: unknown): void => {
		if (typeof value === 'string') texts.push(value);
		else if (Array.isArray(value)) value.forEach(visit);
		else if (typeof value === 'object' && value !== null) {
			const part = value as { text?: unknown; content?: unknown; image_url?: unknown };
			if (typeof part.text === 'string') texts.push(part.text);
			const image =
				typeof part.image_url === 'object' && part.image_url !== null
					? (part.image_url as { url?: unknown }).url
					: part.image_url;
			if (typeof image === 'string' && image) images.push(image);
			visit(part.content);
		}
	};
	visit(body.messages);
	visit(body.prompt);
	visit(body.input);
	visit(body.instructions);
	return { texts, images };
}

/**
 * An engine's own error, in the gateway's words. Engines answer `{"error": "..."}` or an OpenAI-style
 * `{"error": {"message": ...}}`, which used to reach the caller as JSON inside a message. A 4xx is the
 * caller's request (a text that is too long, a voice that does not exist), not a server that is down.
 */
function engineError(
	status: number,
	text: string,
	requestId: string,
	headers: Record<string, string>,
): Response {
	let message = text.trim();
	try {
		const parsed = JSON.parse(text) as { error?: string | { message?: string }; message?: string };
		message = (typeof parsed.error === 'string' ? parsed.error : parsed.error?.message) ?? parsed.message ?? message;
	} catch {}
	const code = status === 429 ? 'model_busy' : status < 500 ? 'invalid_request' : 'model_unavailable';
	return errorJson(status, code, message.slice(0, 1000) || `The model server answered HTTP ${status}.`, requestId, headers);
}

/** The base64 form of a vector (little-endian float32) that OpenAI's SDKs ask for by default. */
function embeddingBase64(vector: readonly number[]): string {
	const bytes = Buffer.alloc(vector.length * 4);
	vector.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
	return bytes.toString('base64');
}

/**
 * Cloudflare drops a request that has been silent for 100 seconds, and a small CPU can need longer
 * to read a long prompt or finish one answer. Shortly before that the reply starts with a 200 and
 * something every reader skips: a space in front of JSON, a comment line in an event stream. The
 * price is that a failure after this point is an error body with status 200, where the caller would
 * otherwise have got Cloudflare's 524 page.
 */
const KEEPALIVE_AFTER_MS = 80_000;
const KEEPALIVE_EVERY_MS = 20_000;

type KeepAliveKind = 'json' | 'sse';

function startEarly(pending: Promise<Response>, kind: KeepAliveKind, requestId: string, everyMs: number): Response {
	const encoder = new TextEncoder();
	const filler = encoder.encode(kind === 'sse' ? ': waiting for the model\n\n' : ' ');
	let beat: ReturnType<typeof setInterval> | undefined;
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			controller.enqueue(filler);
			beat = setInterval(() => controller.enqueue(filler), everyMs);
			try {
				const response = await pending;
				if (kind === 'sse' && !response.ok) {
					clearInterval(beat);
					const error = JSON.stringify(await response.json());
					controller.enqueue(encoder.encode(`data: ${error}\n\ndata: [DONE]\n\n`));
				} else if (response.body) {
					reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
					for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
						clearInterval(beat);
						controller.enqueue(chunk.value);
					}
				}
				controller.close();
			} catch (error) {
				// Ends the connection without a clean finish, so the caller sees a cut-off answer.
				try {
					controller.error(error);
				} catch {}
			} finally {
				clearInterval(beat);
			}
		},
		async cancel(reason) {
			clearInterval(beat);
			await reader?.cancel(reason);
		},
	});
	return new Response(body, {
		status: 200,
		headers: {
			'content-type': kind === 'sse' ? 'text/event-stream; charset=utf-8' : 'application/json',
			'cache-control': 'no-cache',
			'x-yoal-request-id': requestId,
		},
	});
}

/**
 * Read a request body chunk by chunk and stop as soon as the running total passes `maxBytes`, so
 * chunked uploads without Content-Length are not buffered whole before the size check. Returns
 * `null` when the body is over the limit.
 */
async function readRequestBytesCapped(req: Request, maxBytes: number): Promise<Uint8Array | null> {
	if (!req.body) return new Uint8Array(0);
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function isRawMediaContentType(contentType: string): boolean {
	const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
	return mime.startsWith('image/') || mime === 'application/pdf' || mime === 'application/octet-stream';
}

function parseOptionalNumber(raw: unknown): number | undefined {
	if (typeof raw !== 'string' || !raw.trim()) return undefined;
	const n = Number(raw);
	return Number.isFinite(n) ? n : undefined;
}

/**
 * Normalise `multipart/form-data` or raw binary uploads (`image/*`, `application/pdf`,
 * `application/octet-stream`) on media routes into the standard JSON body shape so auth,
 * routing, rate limits, policies, aliases and usage metering run identically.
 */
async function parseMediaUploadBody(
	req: Request,
	url: URL,
	path: string,
	rawBytes: Uint8Array,
	contentType: string,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; code: string; message: string }> {
	const lowerCt = contentType.toLowerCase();
	if (lowerCt.includes('multipart/form-data')) {
		let form: Awaited<ReturnType<Response['formData']>>;
		try {
			form = await new Response(rawBytes, { headers: { 'content-type': contentType } }).formData();
		} catch {
			return { ok: false, code: 'invalid_multipart', message: 'Request body must be valid multipart/form-data.' };
		}
		const modelField = form.get('model');
		const model =
			(typeof modelField === 'string' && modelField.trim()) ||
			url.searchParams.get('model')?.trim() ||
			req.headers.get('x-yoal-model')?.trim() ||
			'';
		const mediaItems: Array<{ data: string; mime: string }> = [];
		for (const fieldName of ['file', 'image', 'input'] as const) {
			for (const entry of form.getAll(fieldName)) {
				if (entry instanceof Blob) {
					const bytes = new Uint8Array(await entry.arrayBuffer());
					if (bytes.byteLength === 0) continue;
					mediaItems.push({
						data: Buffer.from(bytes).toString('base64'),
						mime: entry.type || 'application/octet-stream',
					});
				}
			}
		}
		if (mediaItems.length === 0) {
			return {
				ok: false,
				code: 'invalid_input',
				message: 'Multipart upload must include a non-empty "file" or "image" part.',
			};
		}
		const out: Record<string, unknown> = {
			model,
			input: path === '/v1/moderations' ? mediaItems : mediaItems[0]!,
		};
		const threshold = parseOptionalNumber(form.get('threshold') ?? url.searchParams.get('threshold'));
		if (threshold !== undefined) out.threshold = threshold;
		const maxPages = parseOptionalNumber(form.get('max_pages') ?? url.searchParams.get('max_pages'));
		if (maxPages !== undefined) out.max_pages = maxPages;
		const mode = form.get('mode') ?? url.searchParams.get('mode');
		if (typeof mode === 'string' && mode.trim()) out.mode = mode.trim();
		const radius = parseOptionalNumber(form.get('radius') ?? url.searchParams.get('radius'));
		if (radius !== undefined) out.radius = radius;
		const format = form.get('format') ?? url.searchParams.get('format');
		if (typeof format === 'string' && format.trim()) out.format = format.trim();
		const labels = form.getAll('labels').filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
		if (labels.length > 0) out.labels = labels.flatMap((l) => l.split(',').map((s) => s.trim()).filter(Boolean));
		const boxesRaw = form.get('boxes');
		if (typeof boxesRaw === 'string' && boxesRaw.trim()) {
			try {
				const parsed = JSON.parse(boxesRaw);
				if (Array.isArray(parsed)) out.boxes = parsed;
			} catch {
				return { ok: false, code: 'invalid_input', message: 'Form field "boxes" must be valid JSON.' };
			}
		}
		return { ok: true, body: out };
	}

	if (isRawMediaContentType(contentType)) {
		if (rawBytes.byteLength === 0) {
			return { ok: false, code: 'invalid_input', message: 'Request body must not be empty.' };
		}
		const model = url.searchParams.get('model')?.trim() || req.headers.get('x-yoal-model')?.trim() || '';
		const mime = contentType.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
		const item = { data: Buffer.from(rawBytes).toString('base64'), mime };
		const out: Record<string, unknown> = {
			model,
			input: path === '/v1/moderations' ? [item] : item,
		};
		const threshold = parseOptionalNumber(url.searchParams.get('threshold'));
		if (threshold !== undefined) out.threshold = threshold;
		const maxPages = parseOptionalNumber(url.searchParams.get('max_pages'));
		if (maxPages !== undefined) out.max_pages = maxPages;
		const mode = url.searchParams.get('mode');
		if (mode?.trim()) out.mode = mode.trim();
		const radius = parseOptionalNumber(url.searchParams.get('radius'));
		if (radius !== undefined) out.radius = radius;
		const format = url.searchParams.get('format');
		if (format?.trim()) out.format = format.trim();
		return { ok: true, body: out };
	}

	return { ok: false, code: 'invalid_json', message: 'Request body must be valid JSON.' };
}

/**
 * Pure-HTTP OpenAI-compatible AI inference gateway (docs/AI.md §7, N2).
 *
 * Stateful config is replaced atomically on `reload(nextState)`. If the control plane is
 * unreachable, the gateway keeps serving its last good snapshot.
 */
export class AiGatewayApp {
	private state: AiGatewayDesired;
	private auth: GatewayAuthIndex;
	/** Updated in place on reload so windows, budgets and in-flight counts survive (D460). */
	readonly limiter: GatewayLimiter;
	private readonly limitSync: LimitWindowSync;
	readonly usage = new GatewayUsageTracker();
	readonly cache: GatewayResponseCache;
	readonly recentLogs: AiGatewayLogEntry[] = [];
	private readonly fetchFn: typeof fetch;
	private readonly onWake?: (serverId: string) => Promise<void>;
	private readonly onFlushUsage?: (records: AiUsageRecord[]) => Promise<void>;
	private readonly onLogEntry?: (entry: AiGatewayLogEntry) => void;
	private readonly nodeToken?: string;
	private readonly wakePollIntervalMs: number;
	private readonly keepAliveAfterMs: number;
	private readonly keepAliveEveryMs: number;
	private readonly now: () => number;
	private readonly copyInFlight = new Map<string, number>();
	private readonly ejectedUntil = new Map<string, number>();
	private readonly wakeInFlight = new Map<string, Promise<boolean>>();
	/** Request lines for orgs and the operator journal (docs/AI.md §7.8). */
	readonly logs: GatewayRequestLog;
	private readonly notes = new Map<string, RequestNote>();
	/** Request lines still reading an error body; `flushLogs` waits for them. */
	private readonly finishing = new Set<Promise<void>>();

	constructor(initialState: AiGatewayDesired, options: AiGatewayRuntimeOptions = {}) {
		this.state = initialState;
		this.auth = new GatewayAuthIndex(initialState);
		this.limiter = new GatewayLimiter(initialState.gatewayCount, {
			...(options.limitSyncStaleAfterMs !== undefined ? { syncStaleAfterMs: options.limitSyncStaleAfterMs } : {}),
		});
		this.now = options.now ?? Date.now;
		this.limiter.reconcileSpend(initialState.keys, this.now());
		this.fetchFn = options.fetchFn ?? fetch;
		this.onWake = options.onWake;
		this.onFlushUsage = options.onFlushUsage;
		this.onLogEntry = options.onLogEntry;
		this.nodeToken = options.nodeToken;
		this.wakePollIntervalMs = options.wakePollIntervalMs ?? 250;
		this.keepAliveAfterMs = options.keepAliveAfterMs ?? KEEPALIVE_AFTER_MS;
		this.keepAliveEveryMs = options.keepAliveEveryMs ?? KEEPALIVE_EVERY_MS;
		this.cache =
			options.cache ??
			new GatewayResponseCache({
				...(options.cacheMaxBytes !== undefined ? { maxBytes: options.cacheMaxBytes } : {}),
				now: this.now,
			});
		this.logs = options.requestLog ?? new GatewayRequestLog({ post: (batch) => this.postLogBatch(batch) });
		this.limitSync = new LimitWindowSync({
			limiter: this.limiter,
			target: () => ({ controlOrigin: this.state.controlOrigin, gatewayCount: this.state.gatewayCount }),
			nodeToken: this.nodeToken,
			fetchFn: this.fetchFn,
		});
	}

	/**
	 * Share this gateway's RPM/TPM window counts with the other gateways (D460). `false` when there
	 * is nothing to share; throws when the control plane could not be reached.
	 */
	syncLimitWindows(): Promise<boolean> {
		return this.limitSync.sync();
	}

	/** Ship buffered request lines to the control plane (`POST /api/agent/log-records`). */
	async flushLogs(): Promise<number> {
		await Promise.all([...this.finishing]);
		return this.logs.flush();
	}

	private async postLogBatch(batch: NodeLogBatch): Promise<void> {
		// Without a control plane (local development) there is nowhere to send them.
		if (!this.state.controlOrigin || !this.nodeToken) return;
		let res: Response;
		try {
			res = await this.fetchFn(`${this.state.controlOrigin}/api/agent/log-records`, {
				method: 'POST',
				headers: { authorization: `Bearer ${this.nodeToken}`, 'content-type': 'application/json' },
				body: JSON.stringify(batch),
				signal: AbortSignal.timeout(10_000),
			});
		} catch (error) {
			throw new GatewayLogPostError(error instanceof Error ? error.message : String(error), null);
		}
		if (!res.ok) {
			const text = await res.text().catch(() => '');
			throw new GatewayLogPostError(`log-records POST -> ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`, res.status);
		}
	}

	private note(requestId: string, patch: Partial<Omit<RequestNote, 'requestId' | 'attempts'>>): void {
		const note = this.notes.get(requestId);
		if (note) Object.assign(note, patch);
	}

	/** An upstream (engine or provider) call threw: note it for the request line and tell the operator. */
	private noteUpstreamError(requestId: string, error: unknown, where: Record<string, unknown>): string {
		const message = error instanceof Error ? error.message : String(error);
		this.note(requestId, { upstreamError: message });
		const note = this.notes.get(requestId);
		this.logs.journal('warn', 'upstream_failed', {
			requestId,
			org: note?.caller?.orgId,
			route: note?.route,
			...where,
			error: message,
		});
		return message;
	}

	/** Digest of the state being served. */
	get digest(): string {
		return this.state.digest;
	}

	get routeCount(): number {
		return this.state.routes.length;
	}

	reload(nextState: AiGatewayDesired): void {
		if (nextState.digest === this.state.digest) return;
		const prevAliases = this.state.aliases ?? [];
		const nextAliasesById = new Map((nextState.aliases ?? []).map((a) => [a.id, a]));
		for (const prev of prevAliases) {
			const next = nextAliasesById.get(prev.id);
			const prevTargets = prev.targets.map((t) => t.route).join('\u0000');
			const nextTargets = next ? next.targets.map((t) => t.route).join('\u0000') : '';
			const changed =
				!next ||
				Boolean(prev.cache?.enabled) !== Boolean(next.cache?.enabled) ||
				(prev.cache?.ttlSeconds ?? 0) !== (next.cache?.ttlSeconds ?? 0) ||
				prevTargets !== nextTargets;
			if (changed && prev.cache?.enabled) {
				void this.cache.invalidateAlias(prev.orgId, prev.id);
			}
		}
		this.state = nextState;
		this.auth = new GatewayAuthIndex(nextState);
		// In place, so a gateway joining or leaving keeps every window and in-flight count.
		this.limiter.setGatewayCount(nextState.gatewayCount);
		this.limiter.reconcileSpend(nextState.keys, this.now());
	}

	async flushUsage(): Promise<number> {
		// What this batch holds of the local budget counters moves to "flushed, not yet
		// reconciled" only once it lands, so a reload with fresh spend never counts it twice.
		const mark = this.limiter.markFlush();
		const records = this.usage.drain();
		if (records.length === 0) return 0;
		// Whatever did not land goes back into the buffer so the next flush retries it.
		let landed = 0;
		try {
			if (this.onFlushUsage) {
				await this.onFlushUsage(records);
				landed = records.length;
			} else {
				if (!this.state.controlOrigin || !this.nodeToken) return records.length;
				for (let i = 0; i < records.length; i += USAGE_POST_MAX_RECORDS) {
					const batch = records.slice(i, i + USAGE_POST_MAX_RECORDS);
					const res = await this.fetchFn(`${this.state.controlOrigin}/api/agent/ai/usage`, {
						method: 'POST',
						headers: {
							authorization: `Bearer ${this.nodeToken}`,
							'content-type': 'application/json',
						},
						body: JSON.stringify({ records: batch }),
						signal: AbortSignal.timeout(10_000),
					});
					if (!res.ok) throw new Error(`Usage flush failed (${res.status})`);
					landed += batch.length;
				}
			}
		} catch (error) {
			this.usage.restore(records.slice(landed));
			throw error;
		}
		this.limiter.commitFlush(mark);
		return records.length;
	}

	async handle(req: Request, clientIp: string | null = null): Promise<Response> {
		const requestId = `req_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
		const url = new URL(req.url);
		const path = url.pathname;

		if (req.method === 'GET' && (path === '/healthz' || path === '/health')) {
			return Response.json({
				ok: true,
				host: this.state.host,
				routes: this.state.routes.length,
				digest: this.state.digest,
			});
		}

		const note: RequestNote = { requestId, method: req.method, path, startedAt: performance.now(), attempts: [] };
		this.notes.set(requestId, note);
		const answer = this.answer(req, url, clientIp, note);
		// Only behind Cloudflare: everybody else keeps exact status codes.
		if (!req.headers.has('cf-ray')) return answer;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const slow = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), this.keepAliveAfterMs);
		});
		const first = await Promise.race([answer, slow]).finally(() => clearTimeout(timer));
		if (first || !note.keepAlive) return first ?? answer;
		return startEarly(answer, note.keepAlive, requestId, this.keepAliveEveryMs);
	}

	private async answer(req: Request, url: URL, clientIp: string | null, note: RequestNote): Promise<Response> {
		const { requestId, path } = note;
		let response: Response;
		try {
			response = await this.handleRequest(req, url, clientIp, requestId);
		} catch (error) {
			this.logs.journal('error', 'request_crashed', {
				requestId,
				org: note.caller?.orgId,
				path,
				route: note.route,
				error: error instanceof Error ? (error.stack ?? error.message) : String(error),
			});
			response = errorJson(500, 'internal_error', 'The AI gateway failed to handle this request.', requestId);
		} finally {
			this.notes.delete(requestId);
		}
		this.finishRequest(note, response);
		return response;
	}

	/**
	 * The request line (docs/AI.md §7.8). Failures always reach the org (metadata only); successes
	 * only under a `metadata`/`full` policy, and the request body only under `full`. 5xx answers and
	 * upstream errors also go to the operator journal, without bodies.
	 */
	private finishRequest(note: RequestNote, response: Response): void {
		const status = response.status;
		const latencyMs = Math.round(performance.now() - note.startedAt);
		const caller = note.caller;
		const mode = caller?.policy?.logging ?? 'off';
		if (caller && mode !== 'off') {
			const entry: AiGatewayLogEntry = {
				requestId: note.requestId,
				orgId: caller.orgId,
				projectId: caller.projectId,
				keyId: caller.keyId,
				route: note.route ?? note.model ?? '',
				path: note.path,
				status,
				latencyMs,
				loggingMode: mode,
				...(mode === 'full' && note.body ? { requestBody: note.body } : {}),
			};
			this.recentLogs.push(entry);
			if (this.recentLogs.length > 200) this.recentLogs.shift();
			this.onLogEntry?.(entry);
		}
		const failed = status >= 400;
		const forOperator = status >= 500;
		if (!failed && mode === 'off') return;
		if (!caller && !forOperator) return;

		const done = (async () => {
			const error = failed ? await readErrorBody(response) : { code: null, message: null };
			if (forOperator)
				this.logs.journal('error', 'request_failed', {
					requestId: note.requestId,
					org: caller?.orgId,
					method: note.method,
					path: note.path,
					model: note.model,
					route: note.route,
					server: note.serverId,
					provider: note.provider,
					copy: note.copyId,
					status,
					code: error.code,
					message: error.message,
					upstreamError: note.upstreamError,
					fallbacks: note.attempts.length > 0 ? note.attempts.join(',') : undefined,
					latencyMs,
				});
			if (!caller) return;
			const attributes: Record<string, string> = {
				'http.method': note.method,
				'http.route': note.path,
				'http.status': String(status),
				duration_ms: String(latencyMs),
				'ai.logging': mode,
			};
			const put = (key: string, value: string | null | undefined) => {
				if (value) attributes[key] = clipAttribute(value);
			};
			put('ai.model', note.model);
			put('ai.route', note.route);
			put('ai.task', note.task);
			put('ai.server', note.serverId);
			put('ai.provider', note.provider);
			put('ai.copy', note.copyId);
			put('ai.key', caller.keyId);
			put('ai.project', caller.projectId);
			put('ai.cache', note.cache);
			if (note.direct) attributes['ai.direct'] = 'true';
			put('error.code', error.code);
			put('error.message', error.message);
			put('ai.upstream_error', note.upstreamError);
			if (note.attempts.length > 0) put('ai.fallbacks', note.attempts.join(','));
			if (mode === 'full' && note.body) {
				try {
					put('ai.request', JSON.stringify(note.body));
				} catch {}
			}
			const target = note.route ?? note.model;
			const summary = [
				`${note.method} ${note.path} ${status}`,
				error.code,
				`${latencyMs}ms`,
				target ? `model=${target}` : null,
			]
				.filter(Boolean)
				.join(' ');
			const detail = error.message ?? note.upstreamError;
			this.logs.record(
				{ kind: 'ai', orgId: caller.orgId, ...(note.serverId ? { serverId: note.serverId } : {}) },
				{
					ts: Date.now(),
					source: 'access',
					severityNumber: severityForStatus(status),
					body: detail ? `${summary}: ${detail}`.slice(0, 16_000) : summary,
					attributes,
					resource: {},
					requestId: note.requestId,
				},
			);
		})().catch(() => undefined);
		this.finishing.add(done);
		void done.finally(() => this.finishing.delete(done));
	}

	private async handleRequest(req: Request, url: URL, clientIp: string | null, requestId: string): Promise<Response> {
		const path = url.pathname;

		// Authenticate caller (`yoal_ai_` key or workload identity JWT `aud: 'ai'`).
		const forwardedIp =
			clientIp ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? req.headers.get('x-real-ip');
		const authRes = await this.auth.authenticate(req, forwardedIp);
		if (!authRes.ok) {
			return errorJson(authRes.status, authRes.code, authRes.message, requestId);
		}
		const caller = authRes.caller;
		this.note(requestId, { caller });

		// Public direct access on `ais-<id>.<contentDomain>` (AI19–AI20, Phase N5).
		const reqHost = (req.headers.get('host') ?? url.hostname).split(':')[0]!.toLowerCase();
		const directRoute = (this.state.directRoutes ?? []).find((d) => d.host.toLowerCase() === reqHost);
		if (directRoute) {
			this.note(requestId, { direct: true, route: directRoute.routeName, serverId: directRoute.serverId });
			return this.handleDirectAccess(req, url, directRoute, caller, requestId);
		}

		if (req.method === 'GET' && path === '/v1/models') {
			return this.handleListModels(caller, requestId);
		}

		if (req.method !== 'POST') {
			return errorJson(405, 'method_not_allowed', `Method ${req.method} is not allowed on ${path}.`, requestId);
		}

		// Request body byte limit guard (§7.6).
		const contentLen = Number(req.headers.get('content-length') ?? '0');
		if (contentLen > caller.limits.maxRequestBytes) {
			return errorJson(
				413,
				'request_too_large',
				`Request body exceeds ${caller.limits.maxRequestBytes} byte limit.`,
				requestId,
			);
		}

		if (path === '/v1/audio/transcriptions' || path === '/v1/audio/translations') {
			return this.handleAudioTranscribe(req, path, caller, requestId);
		}

		let body: Record<string, unknown>;
		const rawBytes = await readRequestBytesCapped(req, caller.limits.maxRequestBytes);
		if (rawBytes === null) {
			return errorJson(
				413,
				'request_too_large',
				`Request body exceeds ${caller.limits.maxRequestBytes} byte limit.`,
				requestId,
			);
		}
		const contentType = req.headers.get('content-type') ?? '';
		if (
			MEDIA_UPLOAD_PATHS.has(path) &&
			(contentType.toLowerCase().includes('multipart/form-data') || isRawMediaContentType(contentType))
		) {
			const parsed = await parseMediaUploadBody(req, url, path, rawBytes, contentType);
			if (!parsed.ok) return errorJson(400, parsed.code, parsed.message, requestId);
			body = parsed.body;
		} else {
			try {
				body = JSON.parse(new TextDecoder().decode(rawBytes)) as Record<string, unknown>;
			} catch {
				return errorJson(400, 'invalid_json', 'Request body must be valid JSON.', requestId);
			}
		}

		const requestedModel =
			(typeof body.model === 'string' ? body.model.trim() : '') ||
			(MEDIA_UPLOAD_PATHS.has(path)
				? url.searchParams.get('model')?.trim() || req.headers.get('x-yoal-model')?.trim() || ''
				: '');
		this.note(requestId, {
			...(requestedModel ? { model: requestedModel } : {}),
			...(caller.policy?.logging === 'full' ? { body } : {}),
		});
		if (!requestedModel) {
			return errorJson(
				400,
				'missing_model',
				MEDIA_UPLOAD_PATHS.has(path)
					? 'Specify "model" in the JSON body, multipart form, ?model= query parameter, or X-Yoal-Model header.'
					: 'Request body must include a "model" string.',
				requestId,
			);
		}

		const task = this.taskForPath(path);
		if (task)
			this.note(requestId, {
				task,
				// Speech and redacted images are binary: nothing can be put in front of them.
				...(path === '/v1/audio/speech' || path === '/v1/images/redact'
					? {}
					: { keepAlive: body.stream === true ? ('sse' as const) : ('json' as const) }),
			});
		if (!task) {
			return errorJson(404, 'not_found', `Unknown gateway route ${path}.`, requestId);
		}

		const planRes = this.resolveExecutionPlan(caller, requestedModel, task);
		if (!planRes.ok) {
			return errorJson(planRes.status, planRes.code, planRes.message, requestId);
		}
		const plan = planRes.plan;

		// Input moderation policy guard (AI17, N4): applies uniformly to local AND BYOK routes.
		let moderationHeaders: Record<string, string> = {};
		if (
			(path === '/v1/chat/completions' || path === '/v1/completions' || path === '/v1/responses') &&
			caller.policy &&
			caller.policy.moderation.input !== 'off'
		) {
			let modCheck: { flagged: boolean; categories: string[] } = { flagged: false, categories: [] };
			try {
				modCheck = await this.evaluateInputModeration(body, caller);
			} catch (error) {
				// `block` promises that nothing unchecked gets through; `flag` only adds a header.
				if (caller.policy.moderation.input === 'block') {
					const badInput = error instanceof MediaInputError;
					return errorJson(
						badInput ? 400 : 503,
						badInput ? 'invalid_media' : 'moderation_unavailable',
						badInput
							? error.message
							: `The moderation policy could not check this request, so it was not sent on: ${error instanceof Error ? error.message : 'unknown error'}`,
						requestId,
						badInput ? {} : { 'retry-after': '5' },
					);
				}
			}
			if (modCheck.flagged) {
				if (caller.policy.moderation.input === 'block') {
					return new Response(
						JSON.stringify({
							error: {
								message: `Request blocked by moderation policy (${modCheck.categories.join(', ') || 'flagged'}).`,
								type: 'invalid_request_error',
								code: 'moderation_blocked',
								categories: modCheck.categories,
							},
						}),
						{
							status: 400,
							headers: {
								'content-type': 'application/json',
								'x-yoal-request-id': requestId,
								'x-yoal-moderation-flagged': 'true',
								'x-yoal-moderation-categories': modCheck.categories.join(','),
							},
						},
					);
				}
				moderationHeaders = {
					'x-yoal-moderation-flagged': 'true',
					'x-yoal-moderation-categories': modCheck.categories.join(','),
				};
			}
		}

		// Opt-in per-alias exact-match response cache (docs/AI.md §7.4.2, D506).
		// Auth, key model allowlist, request size guard and input moderation have already run above.
		const cacheDescriptors = plan.targets.map((t) => this.describeCacheTarget(t));
		const cacheCheck = evaluateCacheEligibility({
			path,
			task,
			body,
			alias: plan.alias,
			targets: cacheDescriptors,
		});
		const cacheKey =
			cacheCheck.eligible && plan.alias
				? buildExactMatchCacheKey({
						orgId: caller.orgId,
						alias: plan.alias,
						targetRoutes: plan.targets.map((t) => t.routeName),
						path,
						body,
					})
				: null;

		if (cacheCheck.eligible && cacheKey) {
			const hit = await this.cache.get(caller.orgId, cacheKey);
			if (hit) {
				// Enforce rate limits and budgets just like upstream calls, with zero upstream token cost.
				const hitLimit = this.limiter.acquire({
					caller,
					estimatedTokens: 0,
					sharedServerId: null,
					sharedPerOrgLimit: 0,
					now: this.now(),
				});
				if (!hitLimit.ok) {
					return errorJson(hitLimit.status, hitLimit.code, hitLimit.message, requestId, {
						...hitLimit.headers,
						...moderationHeaders,
						'x-yoal-route': hit.routeName,
					});
				}
				hitLimit.reservation.release(0);
				const startedAt = this.notes.get(requestId)?.startedAt ?? performance.now();
				this.note(requestId, {
					route: hit.routeName,
					provider: hit.provider,
					serverId: undefined,
					copyId: undefined,
					cache: 'hit',
				});
				this.usage.record({
					orgId: caller.orgId,
					projectId: caller.projectId,
					keyId: caller.keyId,
					serverId: null,
					route: hit.routeName,
					task,
					cacheHit: true,
					inputTokens: 0,
					outputTokens: 0,
					cachedTokens: 0,
					latencyMs: performance.now() - startedAt,
					now: this.now(),
				});
				return new Response(new Uint8Array(hit.body), {
					status: hit.status,
					headers: {
						'content-type': hit.contentType,
						'x-yoal-request-id': requestId,
						'x-yoal-route': hit.routeName,
						'x-yoal-cache': 'hit',
						...hitLimit.reservation.headers,
						...moderationHeaders,
					},
				});
			}
		}

		let lastResponse: Response | null = null;
		let firstFailedRoute: string | null = null;

		for (let idx = 0; idx < plan.targets.length; idx++) {
			const target = plan.targets[idx]!;
			const hasNext = idx + 1 < plan.targets.length;
			const attempt = await this.executeTarget({
				target,
				path,
				task,
				body,
				caller,
				requestId,
				timeoutMs: plan.timeoutMs,
				fallbackFrom: firstFailedRoute,
				extraResponseHeaders: moderationHeaders,
			});

			if (!attempt.retryableReason || !hasNext || !plan.fallbackOn.has(attempt.retryableReason)) {
				if (cacheCheck.eligible && cacheKey && plan.alias) {
					this.note(requestId, { cache: 'miss' });
					const headers = new Headers(attempt.response.headers);
					headers.set('x-yoal-cache', 'miss');
					const targetDesc = this.describeCacheTarget(target);
					if (attempt.response.ok && isTargetDeterministic(path, task, body, targetDesc)) {
						const contentType = headers.get('content-type') ?? 'application/json';
						const bodyBytes = new Uint8Array(await attempt.response.arrayBuffer());
						if (!responseHasToolCalls(bodyBytes, contentType)) {
							const createdAt = this.now();
							await this.cache.set({
								orgId: caller.orgId,
								aliasId: plan.alias.id,
								hash: cacheKey,
								status: attempt.response.status,
								contentType,
								body: bodyBytes,
								routeName: target.routeName,
								...(target.kind === 'provider' ? { provider: target.provider.name } : {}),
								createdAt,
								expiresAt: createdAt + cacheCheck.ttlMs,
							});
						}
						return new Response(bodyBytes, {
							status: attempt.response.status,
							statusText: attempt.response.statusText,
							headers,
						});
					}
					return new Response(attempt.response.body, {
						status: attempt.response.status,
						statusText: attempt.response.statusText,
						headers,
					});
				}
				return attempt.response;
			}
			this.notes.get(requestId)?.attempts.push(`${target.routeName}:${attempt.response.status}`);
			if (!firstFailedRoute) firstFailedRoute = target.routeName;
			lastResponse = attempt.response;
		}

		return (
			lastResponse ??
			errorJson(503, 'model_unavailable', `All targets for "${requestedModel}" failed.`, requestId)
		);
	}

	private async executeTarget(opts: {
		target: ResolvedTarget;
		path: string;
		task: AiTask;
		body: Record<string, unknown>;
		caller: AuthenticatedCaller;
		requestId: string;
		timeoutMs: number | null;
		fallbackFrom: string | null;
		extraResponseHeaders?: Record<string, string>;
	}): Promise<{ response: Response; retryableReason?: AiAliasFallbackReason }> {
		const { target, path, task, body, caller, requestId, timeoutMs, fallbackFrom, extraResponseHeaders } = opts;
		const fallbackHeaders: Record<string, string> = {
			...(extraResponseHeaders ?? {}),
			...(fallbackFrom ? { 'x-yoal-fallback-from': fallbackFrom } : {}),
			'x-yoal-route': target.routeName,
		};

		if (target.kind === 'provider') {
			this.note(requestId, { route: target.routeName, provider: target.provider.name, serverId: undefined, copyId: undefined });
			return await this.executeProviderTarget({
				provider: target.provider,
				providerModel: target.providerModel,
				routeName: target.routeName,
				path,
				task,
				body,
				caller,
				requestId,
				timeoutMs,
				fallbackHeaders,
			});
		}

		const route = target.route;
		this.note(requestId, { route: route.routeName, serverId: route.serverId, provider: undefined, copyId: undefined });

		// `/v1/responses` is stateless pass-through only for engines that natively speak it (Q6).
		if (path === '/v1/responses' && !route.supportsResponses) {
			return {
				response: errorJson(
					400,
					'unsupported_endpoint',
					`Model "${route.routeName}" (${route.engine}) does not support /v1/responses; use /v1/chat/completions.`,
					requestId,
					fallbackHeaders,
				),
			};
		}

		const estTokens = task === 'chat' || task === 'embed' ? estimateRequestTokens(body) : 0;
		const limitDecision = this.limiter.acquire({
			caller,
			estimatedTokens: estTokens,
			sharedServerId: route.scope === 'shared' ? route.serverId : null,
			sharedPerOrgLimit: route.perOrgConcurrency,
		});
		if (!limitDecision.ok) {
			return {
				retryableReason: limitDecision.status === 429 ? 'rate_limited' : undefined,
				response: errorJson(
					limitDecision.status,
					limitDecision.code,
					limitDecision.message,
					requestId,
					{ ...limitDecision.headers, ...fallbackHeaders },
				),
			};
		}

		const reservation = limitDecision.reservation;
		const mergedHeaders = { ...reservation.headers, ...fallbackHeaders };
		const copyRes = await this.pickOrWakeCopy(route);
		if (!copyRes.ok) {
			reservation.release(0);
			return {
				retryableReason: copyRes.code === 'model_starting' ? 'timeout' : 'unavailable',
				response: errorJson(copyRes.status, copyRes.code, copyRes.message, requestId, {
					...mergedHeaders,
					...(copyRes.retryAfter ? { 'retry-after': String(copyRes.retryAfter) } : {}),
				}),
			};
		}

		const copy = copyRes.copy;
		this.note(requestId, { copyId: copy.copyId });
		const startedAt = performance.now();
		this.copyInFlight.set(copy.copyId, (this.copyInFlight.get(copy.copyId) ?? 0) + 1);
		const decCopy = () => {
			const c = this.copyInFlight.get(copy.copyId) ?? 1;
			if (c <= 1) this.copyInFlight.delete(copy.copyId);
			else this.copyInFlight.set(copy.copyId, c - 1);
		};
		const taggedReservation = {
			release: (actualTokens: number) => reservation.release(actualTokens),
			headers: mergedHeaders,
		};
		const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;

		try {
			let res: Response;
			if (path === '/v1/chat/completions' || path === '/v1/completions' || path === '/v1/responses') {
				res = await this.proxyOpenAiText(path, body, caller, route, copy, requestId, taggedReservation, startedAt, decCopy, signal);
			} else if (path === '/v1/embeddings') {
				res = await this.handleEmbeddings(body, caller, route, copy, requestId, taggedReservation, startedAt, decCopy, signal);
			} else if (path === '/v1/rerank') {
				res = await this.handleRerank(body, caller, route, copy, requestId, taggedReservation, startedAt, decCopy, signal);
			} else if (path === '/v1/moderations') {
				res = await this.handleModerations(body, caller, route, copy, requestId, taggedReservation, startedAt, decCopy, signal);
			} else if (path === '/v1/images/detect') {
				res = await this.handleImageDetect(body, caller, route, copy, requestId, taggedReservation, startedAt, decCopy, signal);
			} else if (path === '/v1/images/redact') {
				res = await this.handleImageRedact(body, caller, route, copy, requestId, taggedReservation, startedAt, decCopy, signal);
			} else if (path === '/v1/read') {
				res = await this.handleRead(body, caller, route, copy, requestId, taggedReservation, startedAt, decCopy, signal);
			} else if (path === '/v1/audio/speech') {
				res = await this.handleSpeak(body, caller, route, copy, requestId, taggedReservation, startedAt, decCopy, signal);
			} else {
				decCopy();
				reservation.release(0);
				return { response: errorJson(404, 'not_found', `Unknown path ${path}.`, requestId, fallbackHeaders) };
			}
			const retryableReason = !res.ok ? classifyStatusFallbackReason(res.status) : undefined;
			return { response: res, retryableReason };
		} catch (error) {
			decCopy();
			reservation.release(0);
			const isMediaInput = error instanceof MediaInputError;
			const unsupported = error instanceof UnsupportedInputError;
			if (!isMediaInput) {
				this.ejectedUntil.set(copy.copyId, Date.now() + 30_000);
			}
			this.usage.record({
				orgId: caller.orgId,
				projectId: caller.projectId,
				keyId: caller.keyId,
				serverId: route.serverId,
				route: route.routeName,
				task,
				error: true,
				latencyMs: performance.now() - startedAt,
			});
			const isTimeout =
				!isMediaInput && error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
			this.noteUpstreamError(requestId, error, {
				server: route.serverId,
				copy: copy.copyId,
				...(isMediaInput ? {} : { ejectedSeconds: 30 }),
			});
			return {
				retryableReason: unsupported ? 'error' : isMediaInput ? undefined : isTimeout ? 'timeout' : 'unavailable',
				response: errorJson(
					isMediaInput ? 400 : isTimeout ? 504 : 502,
					unsupported ? 'unsupported_input' : isMediaInput ? 'invalid_media' : isTimeout ? 'timeout' : 'model_unavailable',
					error instanceof Error ? error.message : 'Upstream model server error.',
					requestId,
					{ ...mergedHeaders, 'x-yoal-copy': copy.copyId },
				),
			};
		}
	}

	private async executeProviderTarget(opts: {
		provider: AiGatewayProvider;
		providerModel: string;
		routeName: string;
		path: string;
		task: AiTask;
		body: Record<string, unknown>;
		caller: AuthenticatedCaller;
		requestId: string;
		timeoutMs: number | null;
		fallbackHeaders: Record<string, string>;
	}): Promise<{ response: Response; retryableReason?: AiAliasFallbackReason }> {
		const { provider, providerModel, routeName, path, task, body, caller, requestId, timeoutMs, fallbackHeaders } = opts;

		if (path === '/v1/responses' && !provider.supportsResponses) {
			return {
				response: errorJson(
					400,
					'unsupported_endpoint',
					`Provider "${provider.name}" (${provider.kind}) does not support /v1/responses; use /v1/chat/completions.`,
					requestId,
					fallbackHeaders,
				),
			};
		}

		if (provider.kind === 'anthropic' && path !== '/v1/chat/completions') {
			return {
				response: errorJson(
					400,
					'unsupported_endpoint',
					`Anthropic provider "${provider.name}" supports /v1/chat/completions only.`,
					requestId,
					fallbackHeaders,
				),
			};
		}

		const estTokens = task === 'chat' || task === 'embed' ? estimateRequestTokens(body) : 0;
		const limitDecision = this.limiter.acquire({
			caller,
			estimatedTokens: estTokens,
			sharedServerId: null,
			sharedPerOrgLimit: 0,
		});
		if (!limitDecision.ok) {
			return {
				retryableReason: limitDecision.status === 429 ? 'rate_limited' : undefined,
				response: errorJson(
					limitDecision.status,
					limitDecision.code,
					limitDecision.message,
					requestId,
					{ ...limitDecision.headers, ...fallbackHeaders },
				),
			};
		}

		const reservation = limitDecision.reservation;
		const startedAt = performance.now();
		const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
		let settled = false;
		const settleUsage = (summary: {
			inputTokens: number;
			outputTokens: number;
			cachedTokens: number;
			ttftMs?: number;
			error?: boolean;
		}) => {
			if (settled) return;
			settled = true;
			reservation.release(summary.inputTokens + summary.outputTokens);
			this.usage.record({
				orgId: caller.orgId,
				projectId: caller.projectId,
				keyId: caller.keyId,
				serverId: null,
				route: routeName,
				task,
				error: summary.error,
				inputTokens: summary.inputTokens,
				outputTokens: summary.outputTokens,
				cachedTokens: summary.cachedTokens,
				latencyMs: performance.now() - startedAt,
				ttftMs: summary.ttftMs,
			});
		};

		try {
			const extraHeaders = { ...reservation.headers, ...fallbackHeaders };
			const result =
				provider.kind === 'anthropic'
					? await invokeAnthropic({
							provider,
							providerModel,
							routeName,
							body,
							requestId,
							extraHeaders,
							fetchFn: this.fetchFn,
							signal,
							startedAt,
							onUsage: settleUsage,
						})
					: await invokeOpenAiCompatible({
							provider,
							providerModel,
							routeName,
							path,
							body,
							requestId,
							extraHeaders,
							fetchFn: this.fetchFn,
							signal,
							startedAt,
							onUsage: settleUsage,
						});

			if (!result.response.ok) {
				settleUsage({ inputTokens: 0, outputTokens: 0, cachedTokens: 0, error: true });
			}
			return result;
		} catch (error) {
			settleUsage({ inputTokens: 0, outputTokens: 0, cachedTokens: 0, error: true });
			const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
			this.noteUpstreamError(requestId, error, { provider: provider.name, providerKind: provider.kind });
			return {
				retryableReason: isTimeout ? 'timeout' : 'unavailable',
				response: errorJson(
					isTimeout ? 504 : 502,
					isTimeout ? 'timeout' : 'model_unavailable',
					error instanceof Error ? error.message : 'External provider request failed.',
					requestId,
					{ ...reservation.headers, ...fallbackHeaders },
				),
			};
		}
	}

	// ---------------------------------------------------------------- route handlers

	private matchesPathPattern(path: string, pattern: string): boolean {
		if (pattern === path) return true;
		if (pattern.endsWith('/*')) {
			const prefix = pattern.slice(0, -1);
			return path.startsWith(prefix);
		}
		return false;
	}

	/**
	 * Public direct access proxy for dedicated servers (`ais-<id>.<contentDomain>`, AI19–AI20).
	 * Enforces org ownership, AI key model scope, and per-engine native path allowlist / admin blocklist.
	 */
	private async handleDirectAccess(
		req: Request,
		url: URL,
		direct: AiGatewayDirectRoute,
		caller: AuthenticatedCaller,
		requestId: string,
	): Promise<Response> {
		if (caller.orgId !== direct.orgId || !isModelAllowed(caller.models, direct.routeName, direct.shortName)) {
			return errorJson(
				403,
				'model_not_allowed',
				`Caller is not permitted to access dedicated server "${direct.routeName}".`,
				requestId,
			);
		}

		const path = url.pathname;
		const denied = direct.deniedAdminPaths.some((p) => this.matchesPathPattern(path, p));
		const allowed = !denied && direct.nativePaths.some((p) => this.matchesPathPattern(path, p));
		if (!allowed) {
			return errorJson(
				403,
				'forbidden_path',
				`Path "${path}" is not allowed on public direct access for engine "${direct.engine}" (AI20).`,
				requestId,
			);
		}

		const contentLen = Number(req.headers.get('content-length') ?? '0');
		if (contentLen > caller.limits.maxRequestBytes) {
			return errorJson(413, 'request_too_large', 'Request body exceeds limit.', requestId);
		}

		if (direct.status === 'stopped' || direct.status === 'starting') {
			const synthRoute = {
				routeName: direct.routeName,
				engine: direct.engine,
			} as AiGatewayRoute;
			const synthCopy: AiGatewayCopy = {
				copyId: direct.serverId,
				serverId: direct.serverId,
				upstreamUrl: direct.upstreamUrl,
				status: direct.status,
				idleMode: direct.idleMode,
				coldStartTimeoutSeconds: direct.coldStartTimeoutSeconds,
				maxConcurrency: 4,
			};
			const ready = await this.wakeAndWait(synthRoute, synthCopy);
			if (!ready) {
				return errorJson(503, 'model_starting', `Server "${direct.routeName}" is cold-starting.`, requestId, {
					'retry-after': '5',
				});
			}
			direct.status = 'ready';
		}

		const startedAt = performance.now();
		try {
			const headers = new Headers();
			const ct = req.headers.get('content-type');
			if (ct) headers.set('content-type', ct);
			const accept = req.headers.get('accept');
			if (accept) headers.set('accept', accept);

			// Buffered, not streamed: a streamed body goes upstream chunked (no Content-Length), which some
			// engines reject (O073 review).
			const rawBody = req.method === 'GET' || req.method === 'HEAD' ? undefined : new Uint8Array(await req.arrayBuffer());
			const upstream = await this.fetchFn(`${direct.upstreamUrl}${path}${url.search}`, {
				method: req.method,
				headers,
				body: rawBody,
			});

			const outHeaders = new Headers();
			const outCt = upstream.headers.get('content-type');
			if (outCt) outHeaders.set('content-type', outCt);
			outHeaders.set('x-yoal-request-id', requestId);
			outHeaders.set('x-yoal-direct', 'true');
			outHeaders.set('x-yoal-copy', direct.serverId);

			this.usage.record({
				orgId: caller.orgId,
				projectId: caller.projectId,
				keyId: caller.keyId,
				serverId: direct.serverId,
				route: direct.routeName,
				task: 'chat',
				error: !upstream.ok,
				latencyMs: performance.now() - startedAt,
			});

			return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
		} catch (error) {
			this.noteUpstreamError(requestId, error, { server: direct.serverId, direct: true });
			return errorJson(
				502,
				'model_unavailable',
				error instanceof Error ? error.message : 'Direct upstream server error.',
				requestId,
			);
		}
	}

	private handleListModels(caller: AuthenticatedCaller, requestId: string): Response {
		const visible = this.state.routes.filter((r) => this.callerCanUseRoute(caller, r));
		const data: Array<Record<string, unknown>> = visible.map((r) => ({
			id: r.routeName,
			object: 'model',
			created: 1765000000,
			owned_by: r.scope === 'shared' ? 'yoal' : r.orgId ?? 'org',
			yoal: {
				kind: 'server',
				short_name: r.shortName,
				engine: r.engine,
				tasks: r.tasks,
				scope: r.scope,
			},
		}));

		for (const alias of this.state.aliases ?? []) {
			if (alias.orgId !== caller.orgId) continue;
			if (!isModelAllowed(caller.models, alias.routeName, alias.name)) continue;
			data.push({
				id: alias.name,
				object: 'model',
				created: 1765000000,
				owned_by: alias.orgId,
				yoal: {
					kind: 'alias',
					route_name: alias.routeName,
					targets: alias.targets.map((t) => t.route),
				},
			});
		}

		for (const provider of this.state.providers ?? []) {
			if (provider.orgId !== caller.orgId) continue;
			for (const modelId of provider.models) {
				const routeName = `${provider.orgId}/${provider.name}/${modelId}`;
				const shortRoute = `${provider.name}/${modelId}`;
				if (!isModelAllowed(caller.models, routeName, shortRoute)) continue;
				data.push({
					id: routeName,
					object: 'model',
					created: 1765000000,
					owned_by: provider.orgId,
					yoal: {
						kind: 'provider',
						provider: provider.name,
						provider_kind: provider.kind,
						provider_model: modelId,
					},
				});
			}
		}

		return new Response(
			JSON.stringify({
				object: 'list',
				data,
			}),
			{
				status: 200,
				headers: { 'content-type': 'application/json', 'x-yoal-request-id': requestId },
			},
		);
	}

	private async proxyOpenAiText(
		path: string,
		body: Record<string, unknown>,
		caller: AuthenticatedCaller,
		route: AiGatewayRoute,
		copy: AiGatewayCopy,
		requestId: string,
		reservation: { release(actualTokens: number): void; headers: Record<string, string> },
		startedAt: number,
		decCopy: () => void,
		signal?: AbortSignal,
	): Promise<Response> {
		const isStream = body.stream === true;
		const clientAskedUsage =
			typeof body.stream_options === 'object' &&
			body.stream_options !== null &&
			(body.stream_options as Record<string, unknown>).include_usage === true;

		const upstreamBody: Record<string, unknown> = {
			...body,
			model: route.modelName,
		};
		if (isStream && !clientAskedUsage && path !== '/v1/responses') {
			upstreamBody.stream_options = {
				...(typeof body.stream_options === 'object' && body.stream_options !== null
					? (body.stream_options as Record<string, unknown>)
					: {}),
				include_usage: true,
			};
		}

		const upstreamRes = await this.fetchFn(`${copy.upstreamUrl}${path}`, {
			method: 'POST',
			signal,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(upstreamBody),
		});

		if (upstreamRes.status >= 500) {
			const text = await upstreamRes.text();
			// llama.cpp answers 500 when a text-only model gets a picture. That is the request's fault.
			const wrongInput = /(image|audio) input is not supported/i.exec(text)?.[1]?.toLowerCase();
			if (wrongInput)
				throw new UnsupportedInputError(
					`Model "${route.routeName}" does not take ${wrongInput === 'image' ? 'images' : 'audio'}.`,
				);
			this.ejectIfSpare(route, copy);
			decCopy();
			reservation.release(0);
			this.usage.record({
				orgId: caller.orgId,
				projectId: caller.projectId,
				keyId: caller.keyId,
				serverId: route.serverId,
				route: route.routeName,
				task: 'chat',
				error: true,
				latencyMs: performance.now() - startedAt,
			});
			return engineError(upstreamRes.status, text, requestId, { ...reservation.headers, 'x-yoal-copy': copy.copyId });
		}

		if (isStream && upstreamRes.ok && upstreamRes.body) {
			const metered = meterOpenAiSseStream(upstreamRes.body, {
				clientAskedUsage,
				startedAtMs: startedAt,
				onComplete: ({ inputTokens, outputTokens, cachedTokens, ttftMs }) => {
					decCopy();
					reservation.release(inputTokens + outputTokens);
					this.usage.record({
						orgId: caller.orgId,
						projectId: caller.projectId,
						keyId: caller.keyId,
						serverId: route.serverId,
						route: route.routeName,
						task: 'chat',
						inputTokens,
						outputTokens,
						cachedTokens,
						latencyMs: performance.now() - startedAt,
						ttftMs,
					});
				},
			});
			return new Response(metered, {
				status: upstreamRes.status,
				headers: {
					'content-type': 'text/event-stream; charset=utf-8',
					'cache-control': 'no-cache',
					'x-yoal-request-id': requestId,
					'x-yoal-copy': copy.copyId,
					...reservation.headers,
				},
			});
		}

		const text = await upstreamRes.text();
		decCopy();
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
		reservation.release(inputTokens + outputTokens);
		this.usage.record({
			orgId: caller.orgId,
			projectId: caller.projectId,
			keyId: caller.keyId,
			serverId: route.serverId,
			route: route.routeName,
			task: 'chat',
			error: !upstreamRes.ok,
			inputTokens,
			outputTokens,
			cachedTokens,
			latencyMs: performance.now() - startedAt,
		});

		return new Response(text, {
			status: upstreamRes.status,
			headers: {
				'content-type': upstreamRes.headers.get('content-type') ?? 'application/json',
				'x-yoal-request-id': requestId,
				'x-yoal-copy': copy.copyId,
				...reservation.headers,
			},
		});
	}

	private async handleEmbeddings(
		body: Record<string, unknown>,
		caller: AuthenticatedCaller,
		route: AiGatewayRoute,
		copy: AiGatewayCopy,
		requestId: string,
		reservation: { release(actualTokens: number): void; headers: Record<string, string> },
		startedAt: number,
		decCopy: () => void,
		signal?: AbortSignal,
	): Promise<Response> {
		if (route.protocol === 'tei') {
			const rawInput = body.input;
			const inputs = Array.isArray(rawInput) ? rawInput : [rawInput];
			const res = await this.fetchFn(`${copy.upstreamUrl}/embed`, {
				method: 'POST',
				signal,
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ inputs }),
			});
			decCopy();
			if (!res.ok) {
				reservation.release(0);
				return engineError(res.status, await res.text(), requestId, reservation.headers);
			}
			const vectors = (await res.json()) as number[][];
			const estToks = inputs.reduce<number>((sum, item) => sum + Math.ceil(String(item).length / 4), 0);
			reservation.release(estToks);
			this.usage.record({
				orgId: caller.orgId,
				projectId: caller.projectId,
				keyId: caller.keyId,
				serverId: route.serverId,
				route: route.routeName,
				task: 'embed',
				inputTokens: estToks,
				latencyMs: performance.now() - startedAt,
			});
			return new Response(
				JSON.stringify({
					object: 'list',
					model: route.routeName,
					data: vectors.map((embedding, index) => ({
						object: 'embedding',
						index,
						embedding: body.encoding_format === 'base64' ? embeddingBase64(embedding) : embedding,
					})),
					usage: { prompt_tokens: estToks, total_tokens: estToks },
				}),
				{
					status: 200,
					headers: {
						'content-type': 'application/json',
						'x-yoal-request-id': requestId,
						'x-yoal-copy': copy.copyId,
						...reservation.headers,
					},
				},
			);
		}

		// OpenAI-native embedding upstream (llama.cpp / vLLM)
		const res = await this.fetchFn(`${copy.upstreamUrl}/v1/embeddings`, {
			method: 'POST',
			signal,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...body, model: route.modelName }),
		});
		const text = await res.text();
		decCopy();
		let promptTokens = 0;
		try {
			promptTokens = (JSON.parse(text) as { usage?: { prompt_tokens?: number } }).usage?.prompt_tokens ?? 0;
		} catch {}
		reservation.release(promptTokens);
		this.usage.record({
			orgId: caller.orgId,
			projectId: caller.projectId,
			keyId: caller.keyId,
			serverId: route.serverId,
			route: route.routeName,
			task: 'embed',
			error: !res.ok,
			inputTokens: promptTokens,
			latencyMs: performance.now() - startedAt,
		});
		return new Response(text, {
			status: res.status,
			headers: {
				'content-type': 'application/json',
				'x-yoal-request-id': requestId,
				'x-yoal-copy': copy.copyId,
				...reservation.headers,
			},
		});
	}

	private async handleRerank(
		body: Record<string, unknown>,
		caller: AuthenticatedCaller,
		route: AiGatewayRoute,
		copy: AiGatewayCopy,
		requestId: string,
		reservation: { release(actualTokens: number): void; headers: Record<string, string> },
		startedAt: number,
		decCopy: () => void,
		signal?: AbortSignal,
	): Promise<Response> {
		const query = String(body.query ?? '');
		const docs = Array.isArray(body.documents) ? body.documents.map((d) => (typeof d === 'string' ? d : String((d as { text?: string })?.text ?? ''))) : [];
		const topN = typeof body.top_n === 'number' ? Math.max(1, body.top_n) : docs.length;

		const upstreamUrl = route.protocol === 'tei' ? `${copy.upstreamUrl}/rerank` : `${copy.upstreamUrl}/v1/rerank`;
		const upstreamBody =
			route.protocol === 'tei'
				? { query, texts: docs }
				: { model: route.modelName, query, documents: docs, top_n: topN };

		const res = await this.fetchFn(upstreamUrl, {
			method: 'POST',
			signal,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(upstreamBody),
		});
		decCopy();
		if (!res.ok) {
			reservation.release(0);
			return engineError(res.status, await res.text(), requestId, reservation.headers);
		}
		const raw = await res.json();
		const results =
			route.protocol === 'tei' && Array.isArray(raw)
				? (raw as Array<{ index: number; score: number }>)
						.slice(0, topN)
						.map((item) => ({
							index: item.index,
							relevance_score: item.score,
							document: { text: docs[item.index] ?? '' },
						}))
				: ((raw as { results?: Array<{ index: number; relevance_score: number }> }).results ?? [])
						// llama.cpp answers with the model's raw logit (-10 … 10). Everybody else, TEI included,
						// gives the 0 … 1 score that thresholds are written for.
						.map((item) => ({
							index: item.index,
							relevance_score:
								route.engine === 'llama.cpp' ? 1 / (1 + Math.exp(-item.relevance_score)) : item.relevance_score,
							document: { text: docs[item.index] ?? '' },
						}))
						.sort((a, b) => b.relevance_score - a.relevance_score)
						.slice(0, topN);

		reservation.release(0);
		this.usage.record({
			orgId: caller.orgId,
			projectId: caller.projectId,
			keyId: caller.keyId,
			serverId: route.serverId,
			route: route.routeName,
			task: 'rerank',
			latencyMs: performance.now() - startedAt,
		});
		return new Response(JSON.stringify({ model: route.routeName, results }), {
			status: 200,
			headers: {
				'content-type': 'application/json',
				'x-yoal-request-id': requestId,
				'x-yoal-copy': copy.copyId,
				...reservation.headers,
			},
		});
	}

	private async handleModerations(
		body: Record<string, unknown>,
		caller: AuthenticatedCaller,
		route: AiGatewayRoute,
		copy: AiGatewayCopy,
		requestId: string,
		reservation: { release(actualTokens: number): void; headers: Record<string, string> },
		startedAt: number,
		decCopy: () => void,
		signal?: AbortSignal,
	): Promise<Response> {
		// Supports OpenAI multimodal `{ input: [{ type: 'image_url', image_url: { url } }] }`,
		// Yoal `{ input: { data, mime } | { url } }`, top-level `{ image | image_url }`,
		// and normalised multipart/raw image uploads.
		const rawInputs =
			body.input !== undefined
				? Array.isArray(body.input)
					? body.input
					: [body.input]
				: typeof body.image === 'string' || typeof body.image_url === 'string'
					? [
							{
								...(typeof body.image_url === 'string' ? { url: body.image_url } : {}),
								...(typeof body.image === 'string'
									? body.image.startsWith('data:')
										? { url: body.image }
										: { data: body.image }
									: {}),
								...(typeof body.mime === 'string' ? { mime: body.mime } : {}),
							},
						]
					: [];
		const mediaInputs: Array<{ url?: string; data?: string; mime?: string }> = [];
		for (const item of rawInputs) {
			if (typeof item === 'object' && item !== null) {
				const rec = item as {
					type?: string;
					image_url?: { url?: string } | string;
					url?: string;
					data?: string;
					mime?: string;
				};
				if (rec.type === 'image_url') {
					const u = typeof rec.image_url === 'string' ? rec.image_url : rec.image_url?.url;
					if (u) mediaInputs.push({ url: u });
				} else if (typeof rec.data === 'string' || typeof rec.url === 'string') {
					mediaInputs.push({
						...(typeof rec.url === 'string' ? { url: rec.url } : {}),
						...(typeof rec.data === 'string' ? { data: rec.data } : {}),
						...(typeof rec.mime === 'string' ? { mime: rec.mime } : {}),
					});
				}
			}
		}
		if (mediaInputs.length === 0) {
			decCopy();
			reservation.release(0);
			return errorJson(
				400,
				'invalid_input',
				'Image moderation requires an image upload (multipart/form-data or image/*) or JSON `{ input: [{ type: "image_url", image_url: { url } }] }`.',
				requestId,
			);
		}
		const maxImages = caller.policy?.maxImages ?? 10;
		if (mediaInputs.length > maxImages) {
			decCopy();
			reservation.release(0);
			return errorJson(400, 'request_too_large', `At most ${maxImages} images per moderation request.`, requestId);
		}

		const threshold = typeof body.threshold === 'number' ? body.threshold : undefined;
		const results: Array<Record<string, unknown>> = [];
		for (const mediaInput of mediaInputs) {
			const media = await resolveMediaInput(mediaInput, caller.limits.maxRequestBytes, this.fetchFn);
			const useJson = threshold !== undefined;
			const res = await this.fetchFn(`${copy.upstreamUrl}/tasks/classify-image`, {
				method: 'POST',
				signal,
				headers: {
					'content-type': useJson
						? 'application/json'
						: media.mime === 'application/json'
							? 'application/octet-stream'
							: media.mime,
				},
				body: useJson
					? JSON.stringify({ data: Buffer.from(media.bytes).toString('base64'), threshold })
					: media.bytes,
			});
			if (!res.ok) {
				decCopy();
				reservation.release(0);
				return engineError(res.status, await res.text(), requestId, reservation.headers);
			}
			const raw = (await res.json()) as {
				scores: Record<string, number>;
				flagged: boolean;
				flagged_labels?: string[];
				threshold?: number;
			};
			const nsfwScore = raw.scores.nsfw ?? raw.scores.NSFW ?? 0;
			// §9.2–9.3: Report ONLY categories the classifier can judge (`sexual`). NEVER emit `sexual/minors`.
			results.push({
				flagged: Boolean(raw.flagged),
				categories: { sexual: Boolean(raw.flagged) },
				category_scores: { sexual: nsfwScore },
				yoal: {
					scores: raw.scores,
					flagged_labels: raw.flagged_labels ?? [],
					threshold: raw.threshold ?? 0.7,
				},
			});
		}

		decCopy();
		reservation.release(0);
		this.usage.record({
			orgId: caller.orgId,
			projectId: caller.projectId,
			keyId: caller.keyId,
			serverId: route.serverId,
			route: route.routeName,
			task: 'moderate',
			images: mediaInputs.length,
			latencyMs: performance.now() - startedAt,
		});

		return new Response(
			JSON.stringify({
				id: `modr_${requestId.slice(4)}`,
				model: route.routeName,
				results,
			}),
			{
				status: 200,
				headers: {
					'content-type': 'application/json',
					'x-yoal-categories': 'sexual',
					'x-yoal-request-id': requestId,
					'x-yoal-copy': copy.copyId,
					...reservation.headers,
				},
			},
		);
	}

	private async handleRead(
		body: Record<string, unknown>,
		caller: AuthenticatedCaller,
		route: AiGatewayRoute,
		copy: AiGatewayCopy,
		requestId: string,
		reservation: { release(actualTokens: number): void; headers: Record<string, string> },
		startedAt: number,
		decCopy: () => void,
		signal?: AbortSignal,
	): Promise<Response> {
		const input = (body.input ?? {
			url: typeof body.image_url === 'string' ? body.image_url : undefined,
			data: typeof body.image === 'string' ? body.image : undefined,
		}) as { url?: string; data?: string; mime?: string };
		const media = await resolveMediaInput(input, caller.limits.maxRequestBytes, this.fetchFn);
		const policyMaxPages = caller.policy?.maxPdfPages ?? 50;
		const maxPages = typeof body.max_pages === 'number' ? Math.min(policyMaxPages, Math.max(1, body.max_pages)) : policyMaxPages;

		const res = await this.fetchFn(`${copy.upstreamUrl}/tasks/ocr`, {
			method: 'POST',
			signal,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				data: Buffer.from(media.bytes).toString('base64'),
				mime: media.mime,
				max_pages: maxPages,
			}),
		});
		decCopy();
		if (!res.ok) {
			reservation.release(0);
			return engineError(res.status, await res.text(), requestId, reservation.headers);
		}
		const payload = (await res.json()) as { pages?: unknown[]; usage?: { pages?: number } };
		const pages = payload.usage?.pages ?? payload.pages?.length ?? 1;
		reservation.release(0);
		this.usage.record({
			orgId: caller.orgId,
			projectId: caller.projectId,
			keyId: caller.keyId,
			serverId: route.serverId,
			route: route.routeName,
			task: 'read',
			pages,
			latencyMs: performance.now() - startedAt,
		});
		return new Response(JSON.stringify({ ...payload, model: route.routeName }), {
			status: 200,
			headers: {
				'content-type': 'application/json',
				'x-yoal-request-id': requestId,
				'x-yoal-copy': copy.copyId,
				...reservation.headers,
			},
		});
	}

	private async handleImageDetect(
		body: Record<string, unknown>,
		caller: AuthenticatedCaller,
		route: AiGatewayRoute,
		copy: AiGatewayCopy,
		requestId: string,
		reservation: { release(actualTokens: number): void; headers: Record<string, string> },
		startedAt: number,
		decCopy: () => void,
		signal?: AbortSignal,
	): Promise<Response> {
		const rawInput = (body.input ?? {
			url: typeof body.image_url === 'string' ? body.image_url : undefined,
			data: typeof body.image === 'string' ? body.image : undefined,
		}) as { url?: string; data?: string; mime?: string };
		const media = await resolveMediaInput(rawInput, caller.limits.maxRequestBytes, this.fetchFn);
		const res = await this.fetchFn(`${copy.upstreamUrl}/tasks/detect-image`, {
			method: 'POST',
			signal,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				data: Buffer.from(media.bytes).toString('base64'),
				threshold: typeof body.threshold === 'number' ? body.threshold : undefined,
				labels: Array.isArray(body.labels) ? body.labels.map(String) : undefined,
			}),
		});
		decCopy();
		if (!res.ok) {
			reservation.release(0);
			return engineError(res.status, await res.text(), requestId, reservation.headers);
		}
		const payload = (await res.json()) as Record<string, unknown>;
		reservation.release(0);
		this.usage.record({
			orgId: caller.orgId,
			projectId: caller.projectId,
			keyId: caller.keyId,
			serverId: route.serverId,
			route: route.routeName,
			task: 'detect',
			images: 1,
			latencyMs: performance.now() - startedAt,
		});
		return new Response(JSON.stringify({ id: `det_${requestId.slice(4)}`, ...payload, model: route.routeName }), {
			status: 200,
			headers: {
				'content-type': 'application/json',
				'x-yoal-request-id': requestId,
				'x-yoal-copy': copy.copyId,
				...reservation.headers,
			},
		});
	}

	private async handleImageRedact(
		body: Record<string, unknown>,
		caller: AuthenticatedCaller,
		route: AiGatewayRoute,
		copy: AiGatewayCopy,
		requestId: string,
		reservation: { release(actualTokens: number): void; headers: Record<string, string> },
		startedAt: number,
		decCopy: () => void,
		signal?: AbortSignal,
	): Promise<Response> {
		const rawInput = (body.input ?? {
			url: typeof body.image_url === 'string' ? body.image_url : undefined,
			data: typeof body.image === 'string' ? body.image : undefined,
		}) as { url?: string; data?: string; mime?: string };
		const media = await resolveMediaInput(rawInput, caller.limits.maxRequestBytes, this.fetchFn);
		// Image redaction runs strictly inside the sandboxed `yoal-tasks` container, never in the gateway (Q5).
		const res = await this.fetchFn(`${copy.upstreamUrl}/tasks/redact-image`, {
			method: 'POST',
			signal,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				data: Buffer.from(media.bytes).toString('base64'),
				boxes: Array.isArray(body.boxes) ? body.boxes : undefined,
				labels: Array.isArray(body.labels) ? body.labels.map(String) : undefined,
				mode: typeof body.mode === 'string' ? body.mode : 'blur',
				radius: typeof body.radius === 'number' ? body.radius : 18,
				threshold: typeof body.threshold === 'number' ? body.threshold : undefined,
				format: typeof body.format === 'string' ? body.format : 'PNG',
			}),
		});
		decCopy();
		if (!res.ok) {
			reservation.release(0);
			return engineError(res.status, await res.text(), requestId, reservation.headers);
		}
		const redactedBytes = new Uint8Array(await res.arrayBuffer());
		reservation.release(0);
		this.usage.record({
			orgId: caller.orgId,
			projectId: caller.projectId,
			keyId: caller.keyId,
			serverId: route.serverId,
			route: route.routeName,
			task: 'detect',
			images: 1,
			latencyMs: performance.now() - startedAt,
		});
		return new Response(redactedBytes, {
			status: 200,
			headers: {
				'content-type': res.headers.get('content-type') ?? 'image/png',
				'x-yoal-redacted-count': res.headers.get('x-yoal-redacted-count') ?? '0',
				'x-yoal-request-id': requestId,
				'x-yoal-copy': copy.copyId,
				...reservation.headers,
			},
		});
	}

	/**
	 * Evaluate key/project/org input moderation policy (AI17, N4).
	 * Checks the pictures (and, with a provider's model, the text) of a chat, completion or response
	 * request with the configured moderation route. Throws when something could not be checked.
	 */
	private async evaluateInputModeration(
		body: Record<string, unknown>,
		caller: AuthenticatedCaller,
	): Promise<{ flagged: boolean; categories: string[] }> {
		const mod = caller.policy?.moderation;
		if (!mod || mod.input === 'off') return { flagged: false, categories: [] };

		const { texts: textSnippets, images: imageUrls } = moderatedContent(body);

		// Resolve configured moderation route (bypasses key model allowlist since this is a platform/org policy).
		const targetRes = this.resolveSingleTarget(caller, mod.model, 'moderate', false);
		if (!targetRes.ok) {
			if (imageUrls.length === 0 && textSnippets.length === 0) return { flagged: false, categories: [] };
			throw new Error(targetRes.message);
		}

		if (targetRes.target.kind === 'local') {
			if (imageUrls.length === 0) return { flagged: false, categories: [] };
			const maxImages = caller.policy?.maxImages ?? 10;
			if (imageUrls.length > maxImages) throw new MediaInputError(`At most ${maxImages} images per request.`);
			const copyRes = await this.pickOrWakeCopy(targetRes.target.route);
			if (!copyRes.ok) throw new Error(copyRes.message);
			const categories = new Set<string>();
			let flagged = false;
			for (const imgUrl of imageUrls) {
				const media = await resolveMediaInput({ url: imgUrl }, caller.limits.maxRequestBytes, this.fetchFn);
				const res = await this.fetchFn(`${copyRes.copy.upstreamUrl}/tasks/classify-image`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						data: Buffer.from(media.bytes).toString('base64'),
						threshold: mod.threshold,
					}),
				});
				if (res.status >= 400 && res.status < 500 && res.status !== 429)
					throw new MediaInputError('An image in this request could not be read.');
				if (!res.ok) throw new Error(`the moderation model answered HTTP ${res.status}`);
				const raw = (await res.json()) as { flagged?: boolean; scores?: Record<string, number> };
				const nsfwScore = raw.scores?.nsfw ?? raw.scores?.NSFW ?? 0;
				if (raw.flagged || nsfwScore >= mod.threshold) {
					flagged = true;
					categories.add('sexual');
				}
			}
			return { flagged, categories: [...categories] };
		}

		// Provider moderation (e.g. OpenAI `omni-moderation-latest`)
		if (targetRes.target.provider.kind === 'openai-compatible') {
			const inputItems: Array<Record<string, unknown>> = [
				...textSnippets.map((text) => ({ type: 'text', text })),
				...imageUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
			];
			if (inputItems.length === 0) return { flagged: false, categories: [] };
			const url = `${targetRes.target.provider.baseUrl.replace(/\/+$/, '')}/moderations`;
			const res = await this.fetchFn(url, {
				method: 'POST',
				headers: {
					...targetRes.target.provider.defaultHeaders,
					'content-type': 'application/json',
					authorization: `Bearer ${targetRes.target.provider.apiKey}`,
				},
				body: JSON.stringify({ model: targetRes.target.providerModel, input: inputItems }),
			});
			if (!res.ok) throw new Error(`the moderation provider answered HTTP ${res.status}`);
			const parsed = (await res.json()) as {
				results?: Array<{ flagged?: boolean; categories?: Record<string, boolean> }>;
			};
			const categories = new Set<string>();
			let flagged = false;
			for (const r of parsed.results ?? []) {
				if (r.flagged) flagged = true;
				for (const [k, v] of Object.entries(r.categories ?? {})) {
					if (v) categories.add(k);
				}
			}
			return { flagged, categories: [...categories] };
		}

		throw new Error(`"${mod.model}" is not a model that can check requests`);
	}

	private async handleSpeak(
		body: Record<string, unknown>,
		caller: AuthenticatedCaller,
		route: AiGatewayRoute,
		copy: AiGatewayCopy,
		requestId: string,
		reservation: { release(actualTokens: number): void; headers: Record<string, string> },
		startedAt: number,
		decCopy: () => void,
		signal?: AbortSignal,
	): Promise<Response> {
		const res = await this.fetchFn(`${copy.upstreamUrl}/tasks/speak`, {
			method: 'POST',
			signal,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				input: String(body.input ?? ''),
				voice: body.voice,
				speed: body.speed ?? 1.0,
				...(typeof body.lang === 'string' ? { lang: body.lang } : {}),
				...(typeof body.response_format === 'string' ? { response_format: body.response_format } : {}),
			}),
		});
		decCopy();
		if (!res.ok) {
			reservation.release(0);
			return engineError(res.status, await res.text(), requestId, reservation.headers);
		}
		const audioBytes = new Uint8Array(await res.arrayBuffer());
		const audioSeconds = Number(res.headers.get('x-yoal-audio-seconds') ?? '0') || 0;
		reservation.release(0);
		this.usage.record({
			orgId: caller.orgId,
			projectId: caller.projectId,
			keyId: caller.keyId,
			serverId: route.serverId,
			route: route.routeName,
			task: 'speak',
			audioSeconds,
			latencyMs: performance.now() - startedAt,
		});
		return new Response(audioBytes, {
			status: 200,
			headers: {
				'content-type': res.headers.get('content-type') ?? 'audio/wav',
				'x-yoal-request-id': requestId,
				'x-yoal-copy': copy.copyId,
				...reservation.headers,
			},
		});
	}

	private async handleAudioTranscribe(
		req: Request,
		path: string,
		caller: AuthenticatedCaller,
		requestId: string,
	): Promise<Response> {
		const rawBytes = await readRequestBytesCapped(req, caller.limits.maxRequestBytes);
		if (rawBytes === null) {
			return errorJson(413, 'request_too_large', 'Audio upload exceeds request byte limit.', requestId);
		}
		const contentType = req.headers.get('content-type') ?? 'application/octet-stream';
		let modelName = new URL(req.url).searchParams.get('model') ?? '';
		if (!modelName && contentType.includes('multipart/form-data')) {
			const parsed = await new Response(rawBytes, { headers: { 'content-type': contentType } }).formData();
			modelName = String(parsed.get('model') ?? '');
			const format = String(parsed.get('response_format') ?? '') || 'json';
			if (format === 'json' || format === 'verbose_json') this.note(requestId, { keepAlive: 'json' });
		}
		this.note(requestId, { task: 'transcribe', ...(modelName ? { model: modelName } : {}) });
		if (!modelName) {
			return errorJson(400, 'missing_model', 'Multipart form or query must specify "model".', requestId);
		}

		const resolved = this.resolveRoute(caller, modelName, 'transcribe');
		if (!resolved.ok) return errorJson(resolved.status, resolved.code, resolved.message, requestId);
		const route = resolved.route;
		this.note(requestId, { route: route.routeName, serverId: route.serverId });

		const limit = this.limiter.acquire({
			caller,
			estimatedTokens: 0,
			sharedServerId: route.scope === 'shared' ? route.serverId : null,
			sharedPerOrgLimit: route.perOrgConcurrency,
		});
		if (!limit.ok) return errorJson(limit.status, limit.code, limit.message, requestId, limit.headers);

		const copyRes = await this.pickOrWakeCopy(route);
		if (!copyRes.ok) {
			limit.reservation.release(0);
			return errorJson(copyRes.status, copyRes.code, copyRes.message, requestId, {
				...limit.reservation.headers,
				...(copyRes.retryAfter ? { 'retry-after': String(copyRes.retryAfter) } : {}),
			});
		}

		const startedAt = performance.now();
		try {
			const upstream = await this.fetchFn(`${copyRes.copy.upstreamUrl}${path}`, {
				method: 'POST',
				headers: { 'content-type': contentType },
				body: rawBytes,
			});
			const text = await upstream.text();
			let audioSeconds = Number(upstream.headers.get('x-yoal-audio-seconds') ?? '0') || 0;
			if (!audioSeconds) {
				try {
					audioSeconds = Number((JSON.parse(text) as { duration?: number }).duration ?? 0) || 0;
				} catch {}
			}
			limit.reservation.release(0);
			this.usage.record({
				orgId: caller.orgId,
				projectId: caller.projectId,
				keyId: caller.keyId,
				serverId: route.serverId,
				route: route.routeName,
				task: 'transcribe',
				error: !upstream.ok,
				audioSeconds,
				latencyMs: performance.now() - startedAt,
			});
			if (!upstream.ok)
				return engineError(upstream.status, text, requestId, {
					'x-yoal-copy': copyRes.copy.copyId,
					...limit.reservation.headers,
				});
			return new Response(text, {
				status: upstream.status,
				headers: {
					'content-type': upstream.headers.get('content-type') ?? 'application/json',
					'x-yoal-request-id': requestId,
					'x-yoal-copy': copyRes.copy.copyId,
					...limit.reservation.headers,
				},
			});
		} catch (error) {
			limit.reservation.release(0);
			this.noteUpstreamError(requestId, error, { server: route.serverId, copy: copyRes.copy.copyId });
			return errorJson(
				502,
				'model_unavailable',
				error instanceof Error ? error.message : 'Whisper upstream error.',
				requestId,
			);
		}
	}

	// ---------------------------------------------------------------- routing & wake-on-request

	private taskForPath(path: string): AiTask | null {
		switch (path) {
			case '/v1/chat/completions':
			case '/v1/completions':
			case '/v1/responses':
				return 'chat';
			case '/v1/embeddings':
				return 'embed';
			case '/v1/rerank':
				return 'rerank';
			case '/v1/moderations':
				return 'moderate';
			case '/v1/images/detect':
			case '/v1/images/redact':
				return 'detect';
			case '/v1/read':
				return 'read';
			case '/v1/audio/speech':
				return 'speak';
			case '/v1/audio/transcriptions':
			case '/v1/audio/translations':
				return 'transcribe';
			default:
				return null;
		}
	}

	private callerCanUseRoute(caller: AuthenticatedCaller, route: AiGatewayRoute): boolean {
		if (route.scope === 'dedicated' && route.orgId !== caller.orgId) return false;
		if (route.scope === 'shared' && route.disabledOrgIds.includes(caller.orgId)) return false;
		return isModelAllowed(caller.models, route.routeName, route.shortName);
	}

	private resolveProviderTarget(
		caller: AuthenticatedCaller,
		requested: string,
		checkKeyAllowlist: boolean,
	): { ok: true; target: ResolvedTarget } | { ok: false; status: number; code: string; message: string } | null {
		const providers = (this.state.providers ?? []).filter((p) => p.orgId === caller.orgId);
		if (providers.length === 0) return null;

		const parts = requested.split('/');
		let provider: AiGatewayProvider | undefined;
		let providerModel = '';

		// `<org>/<provider>/<provider-model...>` (model id itself may contain slashes, e.g. OpenRouter `anthropic/claude-3.5`)
		if (parts.length >= 3 && parts[0] === caller.orgId) {
			provider = providers.find((p) => p.name === parts[1]);
			if (provider) providerModel = parts.slice(2).join('/');
		} else if (parts.length >= 2) {
			// Shorthand `<provider>/<provider-model...>` scoped to caller's org
			provider = providers.find((p) => p.name === parts[0]);
			if (provider) providerModel = parts.slice(1).join('/');
		}

		if (!provider || !providerModel) return null;

		if (provider.models.length > 0 && !provider.models.includes(providerModel)) {
			return {
				ok: false,
				status: 403,
				code: 'model_not_allowed',
				message: `Model "${providerModel}" is not in provider "${provider.name}" allowlist.`,
			};
		}

		const routeName = `${provider.orgId}/${provider.name}/${providerModel}`;
		const shortRoute = `${provider.name}/${providerModel}`;
		if (checkKeyAllowlist && !isModelAllowed(caller.models, routeName, shortRoute)) {
			return {
				ok: false,
				status: 403,
				code: 'model_not_allowed',
				message: `Caller is not permitted to invoke model "${routeName}".`,
			};
		}

		return {
			ok: true,
			target: { kind: 'provider', provider, providerModel, routeName },
		};
	}

	private resolveSingleTarget(
		caller: AuthenticatedCaller,
		requested: string,
		task: AiTask,
		checkKeyAllowlist: boolean,
	): { ok: true; target: ResolvedTarget } | { ok: false; status: number; code: string; message: string } {
		// 1. Try local/shared model server routes
		let match = this.state.routes.find((r) => r.routeName === requested);
		if (!match) {
			match =
				this.state.routes.find(
					(r) => r.scope === 'dedicated' && r.orgId === caller.orgId && (r.shortName === requested || r.modelName === requested),
				) ??
				this.state.routes.find((r) => r.scope === 'shared' && (r.shortName === requested || r.modelName === requested));
		}
		if (match) {
			if (match.scope === 'dedicated' && match.orgId !== caller.orgId) {
				return { ok: false, status: 404, code: 'model_not_found', message: `Model "${requested}" was not found.` };
			}
			if (match.scope === 'shared' && match.disabledOrgIds.includes(caller.orgId)) {
				return {
					ok: false,
					status: 403,
					code: 'model_not_allowed',
					message: `Shared model "${match.routeName}" is disabled for this organisation.`,
				};
			}
			if (checkKeyAllowlist && !this.callerCanUseRoute(caller, match)) {
				return {
					ok: false,
					status: 403,
					code: 'model_not_allowed',
					message: `Caller is not permitted to invoke model "${match.routeName}".`,
				};
			}
			if (!match.tasks.includes(task)) {
				return {
					ok: false,
					status: 400,
					code: 'unsupported_task',
					message: `Model "${match.routeName}" does not serve task "${task}".`,
				};
			}
			return { ok: true, target: { kind: 'local', route: match, routeName: match.routeName } };
		}

		// 2. Try org BYOK provider connections (`<org>/<provider>/<model>` or `<provider>/<model>`)
		const provRes = this.resolveProviderTarget(caller, requested, checkKeyAllowlist);
		if (provRes) return provRes;

		return { ok: false, status: 404, code: 'model_not_found', message: `Model "${requested}" was not found.` };
	}

	private describeCacheTarget(target: ResolvedTarget): CacheTargetDescriptor {
		if (target.kind === 'provider') {
			return { kind: 'provider', providerKind: target.provider.kind, routeName: target.routeName };
		}
		return { kind: 'local', protocol: target.route.protocol, routeName: target.routeName };
	}

	private resolveExecutionPlan(
		caller: AuthenticatedCaller,
		requested: string,
		task: AiTask,
	): { ok: true; plan: ExecutionPlan } | { ok: false; status: number; code: string; message: string } {
		// 1. Check caller's org aliases first (`<org>/<alias>` or bare `<alias>`).
		const alias: AiGatewayAlias | undefined = (this.state.aliases ?? []).find(
			(a) => a.orgId === caller.orgId && (a.routeName === requested || a.name === requested),
		);
		if (alias) {
			if (!isModelAllowed(caller.models, alias.routeName, alias.name)) {
				return {
					ok: false,
					status: 403,
					code: 'model_not_allowed',
					message: `Caller is not permitted to invoke alias "${alias.name}".`,
				};
			}
			const resolvedTargets: ResolvedTarget[] = [];
			let firstErr: { status: number; code: string; message: string } | null = null;
			for (const entry of alias.targets) {
				// Key permission was verified against the alias itself; targets still check org/shared/provider rules.
				const t = this.resolveSingleTarget(caller, entry.route, task, false);
				if (t.ok) {
					resolvedTargets.push(t.target);
				} else if (!firstErr) {
					firstErr = t;
				}
			}
			if (resolvedTargets.length === 0) {
				return firstErr
					? { ok: false, ...firstErr }
					: { ok: false, status: 503, code: 'model_unavailable', message: `Alias "${alias.name}" has no available targets.` };
			}
			return {
				ok: true,
				plan: {
					targets: resolvedTargets,
					fallbackOn: new Set(alias.fallbackOn),
					timeoutMs: alias.timeoutMs,
					aliasName: alias.name,
					alias,
				},
			};
		}

		// 2. Single direct target (local server or BYOK provider).
		const single = this.resolveSingleTarget(caller, requested, task, true);
		if (!single.ok) return single;
		return {
			ok: true,
			plan: {
				targets: [single.target],
				fallbackOn: new Set(),
				timeoutMs: null,
				aliasName: null,
				alias: null,
			},
		};
	}

	private resolveRoute(
		caller: AuthenticatedCaller,
		requested: string,
		task: AiTask,
	): { ok: true; route: AiGatewayRoute } | { ok: false; status: number; code: string; message: string } {
		const single = this.resolveSingleTarget(caller, requested, task, true);
		if (!single.ok) return single;
		if (single.target.kind !== 'local') {
			return {
				ok: false,
				status: 400,
				code: 'unsupported_endpoint',
				message: `Audio transcription on "${single.target.routeName}" requires a local Whisper server.`,
			};
		}
		return { ok: true, route: single.target.route };
	}

	private async pickOrWakeCopy(
		route: AiGatewayRoute,
	): Promise<
		| { ok: true; copy: AiGatewayCopy }
		| { ok: false; status: number; code: string; message: string; retryAfter?: number }
	> {
		const now = Date.now();
		const ready = route.copies
			.filter((c) => {
				if (c.status !== 'ready') return false;
				const until = this.ejectedUntil.get(c.copyId);
				if (until === undefined) return true;
				// Drop the ejection once its deadline has passed so the map does not grow per copy id.
				if (until > now) return false;
				this.ejectedUntil.delete(c.copyId);
				return true;
			})
			.sort((a, b) => (this.copyInFlight.get(a.copyId) ?? 0) - (this.copyInFlight.get(b.copyId) ?? 0));
		if (ready.length > 0) return { ok: true, copy: ready[0]! };

		// Scale-to-zero (`idle.mode: stop`, AI10 / Q2): wake a stopped/starting copy and hold request.
		const wakeable = route.copies.find((c) => c.status === 'stopped' || c.status === 'starting');
		if (!wakeable) {
			return {
				ok: false,
				status: 503,
				code: 'model_unavailable',
				message: `No healthy copy is available for "${route.routeName}".`,
				retryAfter: 5,
			};
		}

		const readyAfterWake = await this.wakeAndWait(route, wakeable);
		if (!readyAfterWake) {
			return {
				ok: false,
				status: 503,
				code: 'model_starting',
				message: `Model "${route.routeName}" is cold-starting; retry shortly.`,
				retryAfter: 5,
			};
		}
		return { ok: true, copy: wakeable };
	}

	/**
	 * Rest a copy that answered with a 5xx, but only while another one can take over. An engine that
	 * answers is alive: resting the only copy would turn one failed request into 30 s without a model
	 * for everyone.
	 */
	private ejectIfSpare(route: AiGatewayRoute, copy: AiGatewayCopy): void {
		const now = Date.now();
		const spare = route.copies.some(
			(c) => c.copyId !== copy.copyId && c.status === 'ready' && (this.ejectedUntil.get(c.copyId) ?? 0) <= now,
		);
		if (spare) this.ejectedUntil.set(copy.copyId, now + 30_000);
	}

	private async wakeAndWait(route: AiGatewayRoute, copy: AiGatewayCopy): Promise<boolean> {
		const existing = this.wakeInFlight.get(copy.serverId);
		if (existing) return existing;

		const run = (async () => {
			if (this.onWake) {
				await this.onWake(copy.serverId);
			} else if (this.state.controlOrigin && this.nodeToken) {
				await this.fetchFn(`${this.state.controlOrigin}/api/agent/ai/wake`, {
					method: 'POST',
					headers: {
						authorization: `Bearer ${this.nodeToken}`,
						'content-type': 'application/json',
					},
					body: JSON.stringify({ serverId: copy.serverId }),
					signal: AbortSignal.timeout(5_000),
				})
					.then((res) => {
						if (!res.ok)
							this.logs.journal('warn', 'wake_request_failed', { server: copy.serverId, route: route.routeName, status: res.status });
					})
					.catch((error: unknown) => {
						this.logs.journal('warn', 'wake_request_failed', {
							server: copy.serverId,
							route: route.routeName,
							error: error instanceof Error ? error.message : String(error),
						});
					});
			}

			const healthPath =
				route.engine === 'yoal-tasks' || route.engine === 'yoal-tasks-docling' || route.engine === 'whisper'
					? '/healthz'
					: '/health';
			const deadline = Date.now() + copy.coldStartTimeoutSeconds * 1000;
			while (Date.now() < deadline) {
				// Pick up a fresh upstreamUrl if desired state reloaded while waking (e.g., new service endpoint).
				const latestUrl =
					this.state.routes
						.flatMap((r) => r.copies)
						.find((c) => c.serverId === copy.serverId)?.upstreamUrl ?? copy.upstreamUrl;
				if (latestUrl !== copy.upstreamUrl) copy.upstreamUrl = latestUrl;
				try {
					const probe = await this.fetchFn(`${copy.upstreamUrl}${healthPath}`, {
						method: 'GET',
						signal: AbortSignal.timeout(2_000),
					});
					if (probe.ok) {
						copy.status = 'ready';
						return true;
					}
				} catch {}
				await Bun.sleep(this.wakePollIntervalMs);
			}
			this.logs.journal('warn', 'wake_timeout', {
				server: copy.serverId,
				route: route.routeName,
				timeoutSeconds: copy.coldStartTimeoutSeconds,
			});
			return false;
		})().finally(() => {
			this.wakeInFlight.delete(copy.serverId);
		});

		this.wakeInFlight.set(copy.serverId, run);
		return run;
	}
}
