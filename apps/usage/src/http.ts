import { timingSafeEqual } from 'node:crypto';
import { USAGE_ANALYTICS_INGEST_PATH, USAGE_ANALYTICS_MAX_BODY_BYTES } from '@yoal/contracts';
import { readPing } from './ingest.ts';
import type { UsageStats, UsageStore } from './store.ts';

/**
 * The collector's HTTP surface (docs/USAGE-ANALYTICS.md).
 *
 * `POST /api/v1/ping` is the only public write. It reads the body by shape (`ingest.ts`, D526):
 * any well-formed group of counters is kept, whatever its names, and anything else is dropped and
 * noted by field name. Only a malformed identity field refuses the ping. The sender's strict
 * schema in `@yoal/contracts` is what keeps an install from sending a field by accident. There
 * is no CORS header: no browser is supposed to post here, and a page that finds the endpoint
 * cannot make a visitor's browser look like an install.
 *
 * `GET /api/v1/stats` is the operator view and answers 404 unless `YOAL_USAGE_ADMIN_TOKEN` is set
 * and presented as a bearer token. `GET /healthz` and `GET /` are unauthenticated and contain no
 * stored data.
 */

export interface UsageHttpOptions {
	store: UsageStore;
	/** The collector's own version, for `/healthz`. */
	version?: string;
	adminToken?: string | null;
	/** Behind Caddy, read the client address from `X-Forwarded-For`. */
	trustProxy?: boolean;
	now?: () => number;
	/** Injectable so tests can prove the limit without sleeping. */
	limiter?: RateLimiter;
	log?: (message: string) => void;
	/**
	 * A signed-in dashboard operator with a second factor may read `/api/v1/stats` too. With this
	 * set, the route exists even without `adminToken`.
	 */
	sessionAllowed?: (request: Request) => Promise<boolean>;
}

const JSON_HEADERS = {
	'content-type': 'application/json; charset=utf-8',
	'cache-control': 'no-store'
} as const;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}

/** Fixed-window limiter: cheap, and enough to stop a runaway sender or a script. */
export class RateLimiter {
	readonly #limit: number;
	readonly #windowMs: number;
	readonly #buckets = new Map<string, { count: number; resetAt: number }>();
	#nextSweepAt = 0;

	constructor(limit = 60, windowMs = 60_000) {
		this.#limit = limit;
		this.#windowMs = windowMs;
	}

	/** True when the request may proceed. */
	take(key: string, now: number): boolean {
		// Expired buckets are reset on access anyway, so the sweep only bounds memory. Running it at
		// most once per window keeps a flood of distinct keys from scanning the map on every request.
		if (this.#buckets.size > 10_000 && now >= this.#nextSweepAt) {
			this.#nextSweepAt = now + this.#windowMs;
			for (const [bucketKey, bucket] of this.#buckets) {
				if (bucket.resetAt <= now) this.#buckets.delete(bucketKey);
			}
		}
		const bucket = this.#buckets.get(key);
		if (!bucket || bucket.resetAt <= now) {
			this.#buckets.set(key, { count: 1, resetAt: now + this.#windowMs });
			return true;
		}
		if (bucket.count >= this.#limit) return false;
		bucket.count += 1;
		return true;
	}
}

/** One limiter per process, so a caller that does not pass one still gets the protection. */
const defaultLimiter = new RateLimiter();

/** The address a rate-limit bucket is keyed by. Never stored. */
export function clientAddress(request: Request, trustProxy: boolean): string {
	if (trustProxy) {
		const forwarded = request.headers.get('x-forwarded-for');
		const first = forwarded?.split(',')[0]?.trim();
		if (first) return first;
	}
	return request.headers.get('x-real-ip') ?? 'unknown';
}

function safeTokenEqual(given: string, expected: string): boolean {
	const left = Buffer.from(given);
	const right = Buffer.from(expected);
	return left.length === right.length && timingSafeEqual(left, right);
}

function authorized(request: Request, token: string | null | undefined): boolean {
	if (!token) return false;
	const header = request.headers.get('authorization') ?? '';
	const prefix = 'Bearer ';
	if (!header.startsWith(prefix)) return false;
	return safeTokenEqual(header.slice(prefix.length).trim(), token);
}

/**
 * Read at most `limit` bytes, before any JSON parsing. The reader stops as soon as the running total
 * passes the limit, so chunked bodies without Content-Length are never buffered whole.
 */
async function readCappedBytes(request: Request, limit: number): Promise<Uint8Array | null> {
	if (!request.body) return new Uint8Array(0);
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > limit) {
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

/** Read at most `limit` bytes, before any JSON parsing. */
async function readBody(request: Request, limit: number): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
	const declared = Number(request.headers.get('content-length') ?? '');
	if (Number.isFinite(declared) && declared > limit)
		return { ok: false, response: json({ error: 'body_too_large' }, 413) };
	const buffer = await readCappedBytes(request, limit);
	if (buffer === null) return { ok: false, response: json({ error: 'body_too_large' }, 413) };
	try {
		return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(buffer) };
	} catch {
		return { ok: false, response: json({ error: 'invalid_encoding' }, 400) };
	}
}

export async function handleUsageRequest(
	request: Request,
	options: UsageHttpOptions
): Promise<Response> {
	const now = options.now ?? Date.now;
	const url = new URL(request.url);
	const path = url.pathname;

	if (path === '/healthz') {
		if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET' });
		return json({ ok: true, version: options.version ?? null });
	}

	// The front page is the dashboard; the same description stays at `/api/v1` for scripts.
	if (path === '/' || path === '' || path === '/api/v1') {
		if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET' });
		return json({
			name: 'Yoal usage analytics',
			description:
				'Anonymous, opt-in usage pings from self-hosted Yoal installs. The collector and the protocol are open source in the Yoal repository.',
			ingest: USAGE_ANALYTICS_INGEST_PATH,
			docs: 'https://github.com/KieranHolroyd/yoal/blob/main/docs/USAGE-ANALYTICS.md'
		});
	}

	if (path === '/api/v1/stats') {
		if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET' });
		// Without a token or a dashboard the operator view does not exist at all.
		if (!options.adminToken && !options.sessionAllowed) return json({ error: 'not_found' }, 404);
		const allowed =
			authorized(request, options.adminToken) || (options.sessionAllowed ? await options.sessionAllowed(request) : false);
		if (!allowed) return json({ error: 'unauthorized' }, 401);
		const days = Number(url.searchParams.get('days') ?? '30');
		const window = Number.isInteger(days) && days >= 1 && days <= 400 ? days : 30;
		const stats: UsageStats = options.store.stats(now(), window);
		return json(stats);
	}

	if (path !== USAGE_ANALYTICS_INGEST_PATH) return json({ error: 'not_found' }, 404);
	if (request.method !== 'POST')
		return json({ error: 'method_not_allowed' }, 405, { allow: 'POST' });

	const contentType = request.headers.get('content-type') ?? '';
	if (!contentType.toLowerCase().startsWith('application/json'))
		return json({ error: 'unsupported_media_type' }, 415);

	const limiter = options.limiter ?? defaultLimiter;
	if (!limiter.take(clientAddress(request, options.trustProxy ?? true), now()))
		return json({ error: 'rate_limited' }, 429, { 'retry-after': '60' });

	const body = await readBody(request, USAGE_ANALYTICS_MAX_BODY_BYTES);
	if (!body.ok) return body.response;

	let raw: unknown;
	try {
		raw = JSON.parse(body.text);
	} catch {
		return json({ error: 'invalid_json' }, 400);
	}
	const parsed = readPing(raw);
	if (!parsed.ok) {
		// Never echo the payload back: it is not ours to repeat, and it might be personal data.
		options.log?.(`refused a ping: ${parsed.field}`);
		return json({ error: 'invalid_ping', field: parsed.field }, 400);
	}

	const { ping } = parsed;
	const { stored, dropped } = options.store.record(ping, now());
	const left = [...parsed.dropped, ...dropped];
	if (stored) {
		const groups = Object.keys(ping.groups).length;
		options.log?.(
			`stored a ping from ${installHint(ping.installId)} (${ping.version}, ${groups} ${groups === 1 ? 'group' : 'groups'})` +
				(left.length > 0 ? `; left out ${left.join(', ')}` : '')
		);
	}
	return json({ ok: true, duplicate: !stored, ...(stored && left.length > 0 ? { dropped: left.length } : {}) }, 202);
}

/** A short, non-reversible hint for logs; the full id is never logged. */
function installHint(installId: string): string {
	return `${installId.slice(0, 6)}…`;
}
