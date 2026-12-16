import { normalizeApiError } from '@yoal/contracts';

/**
 * The REST API's error envelope and request ids (docs/API.md §Errors, D340), applied once for
 * every request in `hooks.server.ts`. Routes build errors with `#lib/server/api.js`; this is the
 * backstop that also covers answers made elsewhere (hooks, SvelteKit `error()`, a bare 405), so a
 * client can rely on `{ error, message, requestId }` from any `/api/v1` failure.
 */

const INCOMING_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/** A caller's own `x-request-id` when it is sane, otherwise a fresh `req_…` id. */
export function requestIdFor(request: Request): string {
	const incoming = request.headers.get('x-request-id')?.trim();
	if (incoming && INCOMING_ID.test(incoming)) return incoming;
	const bytes = crypto.getRandomValues(new Uint8Array(12));
	return `req_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** Paths whose error bodies follow the envelope. Other `/api/*` prefixes speak S3, OCI or OAuth. */
export function usesApiEnvelope(pathname: string): boolean {
	return pathname === '/api/v1' || pathname.startsWith('/api/v1/') || pathname === '/api/openapi.json';
}

function withHeader(response: Response, name: string, value: string): Response {
	try {
		response.headers.set(name, value);
		return response;
	} catch {
		// Immutable headers (a proxied fetch response): copy once so the header can be set.
		const copy = new Response(response.body, response);
		copy.headers.set(name, value);
		return copy;
	}
}

/**
 * Stamp `x-request-id` on every response, and on an envelope path bring a JSON or plain-text error
 * body into `{ error, message, …, requestId }`. Success bodies and streams are never read.
 */
export async function finalizeApiResponse(
	response: Response,
	options: { pathname: string; requestId: string; method?: string },
): Promise<Response> {
	const stamped = withHeader(response, 'x-request-id', options.requestId);
	if (stamped.status < 400 || !usesApiEnvelope(options.pathname) || options.method === 'HEAD') return stamped;
	const type = stamped.headers.get('content-type') ?? '';
	const isJson = /^application\/json\b/i.test(type);
	// No content type: an empty body (`new Response(null, { status: 404 })`) or bare text.
	const isText = /^text\/plain\b/i.test(type) || !type;
	if (!isJson && !isText) return stamped;

	let text: string;
	try {
		text = await stamped.text();
	} catch {
		return stamped;
	}
	let body: unknown = text;
	if (isJson) {
		try {
			body = text ? JSON.parse(text) : {};
		} catch {
			body = text;
		}
	}
	const headers = new Headers(stamped.headers);
	headers.set('content-type', 'application/json; charset=utf-8');
	headers.delete('content-length');
	return new Response(JSON.stringify(normalizeApiError(body, stamped.status, options.requestId)), {
		status: stamped.status,
		statusText: stamped.statusText,
		headers,
	});
}
