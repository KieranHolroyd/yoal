/**
 * Yoal user-pool `env.AUTH` service Worker (IAM.md I28, §11.2).
 *
 * The agent renders one of these next to a function that has a pool attachment. The pool's
 * public JWKS and issuer arrive as text bindings at deploy time, so `verify(request)` is local:
 * no network call, no control-plane round trip, and no secret in the Worker.
 *
 *   const user = await env.AUTH.verify(request);   // user or null
 *   if (!user) return new Response('Sign in', { status: 401 });
 *
 * It deliberately accepts only an access token (`typ: "access"`), not an id_token, and returns
 * null for anything malformed, expired, wrong-issuer or signed by a key that is not in the
 * attached pool's current key set.
 */

import { WorkerEntrypoint } from 'cloudflare:workers';

function decodeBase64Url(value) {
	const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
	const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

function decodeJson(value) {
	return JSON.parse(new TextDecoder().decode(decodeBase64Url(value)));
}

function bearerToken(request) {
	if (typeof request === 'string') {
		const token = request.replace(/^Bearer\s+/i, '').trim();
		return token || null;
	}
	const headers = request && request.headers ? request.headers : request;
	if (!headers || typeof headers.get !== 'function') return null;
	const authorization = headers.get('authorization');
	if (!authorization || !/^Bearer\s+/i.test(authorization)) return null;
	return authorization.replace(/^Bearer\s+/i, '').trim() || null;
}

/**
 * Parsed JWKS and imported CryptoKeys, keyed by the AUTH_JWKS text. The text only changes when the
 * pool's key set is rotated, so a new text starts a new entry and the old one is dropped. Bounded
 * to a few entries so an isolate that sees several pools cannot grow this without limit.
 */
const MAX_JWKS_ENTRIES = 8;
const jwksCache = new Map();

function jwksEntry(text) {
	let entry = jwksCache.get(text);
	if (entry) return entry;
	entry = { keys: JSON.parse(text || '[]'), imported: new Map() };
	if (jwksCache.size >= MAX_JWKS_ENTRIES) jwksCache.clear();
	jwksCache.set(text, entry);
	return entry;
}

function importKeyFor(entry, jwk) {
	let pending = entry.imported.get(jwk);
	if (!pending) {
		pending = crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
		// A rejected import is not cached, so a later request retries it and gets the same null.
		pending.catch(() => entry.imported.delete(jwk));
		entry.imported.set(jwk, pending);
	}
	return pending;
}

async function verifySignature(token, entry) {
	const parts = token.split('.');
	if (parts.length !== 3) return null;
	const [encodedHeader, encodedPayload, encodedSignature] = parts;
	const header = decodeJson(encodedHeader);
	if (header.alg !== 'ES256') return null;
	const keys = Array.isArray(entry.keys) ? entry.keys : [];
	const jwk = keys.find((key) => key && key.kid === header.kid) ?? keys[0];
	if (!jwk) return null;
	const key = await importKeyFor(entry, jwk);
	const valid = await crypto.subtle.verify(
		{ name: 'ECDSA', hash: 'SHA-256' },
		key,
		decodeBase64Url(encodedSignature),
		new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`)
	);
	return valid ? decodeJson(encodedPayload) : null;
}

export class Auth extends WorkerEntrypoint {
	async verify(request) {
		try {
			const token = bearerToken(request);
			if (!token) return null;
			const entry = jwksEntry(this.env.AUTH_JWKS);
			const claims = await verifySignature(token, entry);
			if (!claims) return null;
			if (claims.iss !== this.env.AUTH_ISSUER) return null;
			if (claims.typ !== 'access') return null;
			if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) return null;
			return {
				id: String(claims.sub),
				sub: String(claims.sub),
				email: typeof claims.email === 'string' ? claims.email : null,
				emailVerified: claims.email_verified === true,
				name: typeof claims.name === 'string' ? claims.name : null,
				claims
			};
		} catch {
			return null;
		}
	}
}

export default {
	async fetch() {
		return new Response('This binding is used through env.AUTH.verify(request).', {
			status: 200,
			headers: { 'content-type': 'text/plain; charset=utf-8' }
		});
	}
};
