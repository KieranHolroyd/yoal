import { describe, expect, test } from 'bun:test';
import { CacheObject } from './cache.js';

/**
 * Fake Durable Object storage: the subset the cache service uses (`get`, `put`, `delete` with one
 * key or an array, and `list({ prefix })` returning a Map in key order).
 */
class FakeStorage {
	readonly map = new Map<string, unknown>();

	async get(key: string): Promise<unknown> {
		const value = this.map.get(key);
		return value === undefined ? undefined : structuredClone(value);
	}

	async put(key: string, value: unknown): Promise<void> {
		// Real DO storage structured-clones values, so tests must not share mutable buffers.
		this.map.set(key, structuredClone(value));
	}

	async delete(key: string | string[]): Promise<void> {
		for (const entry of Array.isArray(key) ? key : [key]) this.map.delete(entry);
	}

	async list(options: { prefix?: string } = {}): Promise<Map<string, unknown>> {
		const prefix = options.prefix ?? '';
		const result = new Map<string, unknown>();
		for (const key of [...this.map.keys()].sort()) {
			if (!key.startsWith(prefix)) continue;
			result.set(key, structuredClone(this.map.get(key)));
		}
		return result;
	}
}

interface Harness {
	cache: CacheObject;
	storage: FakeStorage;
	setNow(value: number): void;
	advance(by: number): void;
}

function harness(start = 1_700_000_000_000): Harness {
	const storage = new FakeStorage();
	// The service stores `{ status, headers, body, size, expires }` per entry.
	const cache = new CacheObject({ storage }, {} as never);
	let now = start;
	cache.now = () => now;
	return {
		cache,
		storage,
		setNow(value) {
			now = value;
		},
		advance(by) {
			now += by;
		},
	};
}

/** Serialise a response exactly the way workerd's cache client sends it to the cache service. */
function serialize(
	status: number,
	headers: Record<string, string> = {},
	body: string | Uint8Array = '',
): Uint8Array {
	const bodyBytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
	let head = `HTTP/1.1 ${status} OK\r\n`;
	for (const [name, value] of Object.entries(headers)) head += `${name}: ${value}\r\n`;
	head += '\r\n';
	const headBytes = new TextEncoder().encode(head);
	const payload = new Uint8Array(headBytes.byteLength + bodyBytes.byteLength);
	payload.set(headBytes);
	payload.set(bodyBytes, headBytes.byteLength);
	return payload;
}

function put(cache: CacheObject, url: string, body: Uint8Array, headers: Record<string, string> = {}) {
	return cache.fetch(new Request(url, { method: 'PUT', body, headers }));
}

function get(cache: CacheObject, url: string, headers: Record<string, string> = {}) {
	return cache.fetch(new Request(url, { headers }));
}

const URL_ONE = 'https://app.example/assets/app.js';

describe('CacheObject store and match', () => {
	test('stores a serialised response and serves it back as a HIT', async () => {
		const { cache } = harness();
		const stored = await put(
			cache,
			URL_ONE,
			serialize(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=60' }, 'console.log(1)'),
		);
		expect(stored.status).toBe(204);
		expect(stored.headers.get('Content-Length')).toBeNull();

		const hit = await get(cache, URL_ONE);
		expect(hit.status).toBe(200);
		expect(hit.headers.get('CF-Cache-Status')).toBe('HIT');
		expect(hit.headers.get('Content-Type')).toBe('text/javascript');
		expect(hit.headers.get('Content-Length')).toBe('14');
		expect(await hit.text()).toBe('console.log(1)');
	});
});

describe('CacheObject range handling', () => {
	test('an unsatisfiable Range gets a 416 with Content-Range and no stored Content-Length', async () => {
		const { cache } = harness();
		await put(
			cache,
			URL_ONE,
			serialize(200, { 'Cache-Control': 'max-age=60', 'Content-Length': '6' }, 'abcdef'),
		);

		const response = await get(cache, URL_ONE, { Range: 'bytes=100-200' });
		expect(response.status).toBe(416);
		expect(response.headers.get('Content-Range')).toBe('bytes */6');
		expect(response.headers.get('Content-Length')).toBeNull();
		expect(response.headers.get('CF-Cache-Status')).toBe('HIT');
		expect(await response.text()).toBe('');
	});
});

describe('CacheObject cacheability', () => {
	test('refuses no-store, private, no-cache and Set-Cookie responses with 413', async () => {
		const { cache, storage } = harness();
		const cases: [string, Record<string, string>][] = [
			['no-store', { 'Cache-Control': 'no-store' }],
			['private', { 'Cache-Control': 'private, max-age=60' }],
			['no-cache', { 'Cache-Control': 'no-cache' }],
			['set-cookie', { 'Cache-Control': 'max-age=60', 'Set-Cookie': 'session=abc' }],
		];
		for (const [url, headers] of cases) {
			const response = await put(cache, `https://app.example/${url}`, serialize(200, headers, 'body'));
			expect(response.status).toBe(413);
			expect(await get(cache, `https://app.example/${url}`)).toMatchObject({ status: 504 });
		}
		expect([...storage.map.keys()]).toEqual([]);
	});
});

describe('CacheObject cf.cacheKey namespacing', () => {
	/** A request carrying `cf.cacheKey`, as workerd sets it (the Request constructor does not). */
	function withCacheKey(url: string, cacheKey: string, init: RequestInit = {}): Request {
		return Object.assign(new Request(url, init), { cf: { cacheKey } });
	}

	test('a default-cache override cannot read a named cache entry for the same URL', async () => {
		const { cache } = harness();
		const body = serialize(200, { 'Cache-Control': 'max-age=60' }, 'default-only');
		const stored = await cache.fetch(
			withCacheKey(URL_ONE, 'named:app:' + URL_ONE, { method: 'PUT', body }),
		);
		expect(stored.status).toBe(204);

		const named = await cache.fetch(
			new Request(URL_ONE, { headers: { 'cf-cache-namespace': 'app' } }),
		);
		expect(named.headers.get('CF-Cache-Status')).toBe('MISS');
		expect(named.status).toBe(504);

		const overrideHit = await cache.fetch(withCacheKey(URL_ONE, 'named:app:' + URL_ONE));
		expect(overrideHit.headers.get('CF-Cache-Status')).toBe('HIT');
		expect(await overrideHit.text()).toBe('default-only');
	});
});

describe('CacheObject conditional requests', () => {
	test('If-None-Match matches an ETag that contains a comma', async () => {
		const { cache } = harness();
		await put(
			cache,
			URL_ONE,
			serialize(200, { ETag: '"a,b"', 'Cache-Control': 'public, max-age=60' }, 'body'),
		);

		const revalidated = await get(cache, URL_ONE, { 'If-None-Match': '"a,b"' });
		expect(revalidated.status).toBe(304);

		const listed = await get(cache, URL_ONE, { 'If-None-Match': '"x", "a,b", "y"' });
		expect(listed.status).toBe(304);

		const other = await get(cache, URL_ONE, { 'If-None-Match': '"a"' });
		expect(other.status).toBe(200);
	});
});
