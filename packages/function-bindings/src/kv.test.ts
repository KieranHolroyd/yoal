import { afterEach, describe, expect, test } from 'bun:test';
import { KVNamespaceObject } from './kv.js';

const BASE = 'https://kv.internal';
const ORIGINAL_NOW = Date.now;

/** Minimal Durable Object storage: one Map, list with prefix/limit/startAfter, sorted like workerd. */
class FakeStorage {
	map = new Map<string, unknown>();

	async get(key: string | string[]) {
		if (Array.isArray(key)) {
			return new Map(key.filter((name) => this.map.has(name)).map((name) => [name, this.map.get(name)]));
		}
		return this.map.get(key);
	}

	async put(key: string, value: unknown) {
		this.map.set(key, value);
	}

	async delete(key: string | string[]) {
		for (const name of Array.isArray(key) ? key : [key]) this.map.delete(name);
	}

	async list(options: { prefix?: string; startAfter?: string; limit?: number } = {}) {
		const prefix = options.prefix ?? '';
		const startAfter = options.startAfter ?? '';
		const limit = options.limit ?? 1000;
		const keys = [...this.map.keys()]
			.filter((key) => key.startsWith(prefix) && key > startAfter)
			.sort()
			.slice(0, limit);
		return new Map(keys.map((key) => [key, this.map.get(key)]));
	}
}

function makeObject() {
	const storage = new FakeStorage();
	const state = { storage };
	return { object: new KVNamespaceObject(state, {}), storage, state };
}

function url(path: string, params: Record<string, string | number> = {}) {
	const search = new URLSearchParams();
	for (const [name, value] of Object.entries(params)) search.set(name, String(value));
	const query = search.toString();
	return `${BASE}${path}${query ? `?${query}` : ''}`;
}

function putRequest(
	key: string,
	body: string | Uint8Array = '',
	options: { ttl?: number; expiration?: number; contentType?: string; metadata?: unknown } = {},
) {
	const params: Record<string, string | number> = { urlencoded: 'true' };
	if (options.ttl !== undefined) params.expiration_ttl = options.ttl;
	if (options.expiration !== undefined) params.expiration = options.expiration;
	const headers = new Headers();
	headers.set('Content-Type', options.contentType ?? 'text/plain');
	if (options.metadata !== undefined) {
		headers.set('CF-KV-Metadata', JSON.stringify(options.metadata));
	}
	return new Request(url(`/${encodeURIComponent(key)}`, params), {
		method: 'PUT',
		headers,
		body,
	});
}

function fakeNow(milliseconds: number) {
	Date.now = () => milliseconds;
}

afterEach(() => {
	Date.now = ORIGINAL_NOW;
});

describe('KVNamespaceObject GET/PUT/DELETE', () => {
	test('puts text and returns it with expiration and metadata headers', async () => {
		const { object } = makeObject();
		fakeNow(1_000_000_000_000);

		const put = await object.fetch(
			putRequest('greeting', 'hello', {
				ttl: 120,
				metadata: { owner: 'ada' },
			}),
		);
		expect(put.status).toBe(200);
		expect(await put.text()).toBe('');

		const get = await object.fetch(new Request(url('/greeting', { urlencoded: 'true' })));
		expect(get.status).toBe(200);
		expect(await get.text()).toBe('hello');
		expect(get.headers.get('CF-Expiration')).toBe('1000000120');
		expect(get.headers.get('CF-KV-Metadata')).toBe('{"owner":"ada"}');
	});
});

describe('KVNamespaceObject bulkGet', () => {
	async function bulk(object: KVNamespaceObject, body: unknown) {
		return object.fetch(
			new Request(url('/bulk/get'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			}),
		);
	}

	test('returns live values, nulls for missing keys, and drops expired keys', async () => {
		const { object, storage } = makeObject();
		fakeNow(1_000_000_000_000);
		await object.fetch(putRequest('a', 'alpha'));
		await object.fetch(putRequest('b', 'beta', { ttl: 10 }));
		await object.fetch(putRequest('c', 'gamma'));
		fakeNow(1_000_000_060_000);

		const response = await bulk(object, { keys: ['a', 'b', 'missing', 'c', 'a'] });
		expect(await response.json()).toEqual({ a: 'alpha', b: null, missing: null, c: 'gamma' });
		expect(storage.map.has('b')).toBe(false);
		expect(storage.map.has('a')).toBe(true);
	});

	test('raises an earlier non-json error before a later invalid key', async () => {
		const { object } = makeObject();
		await object.fetch(putRequest('text', 'not json'));
		const response = await bulk(object, { keys: ['text', ''], type: 'json' });
		expect(response.status).toBe(400);
		expect(await response.text()).toBe('At least one of the requested keys corresponds to a non-json value');
	});

	test('raises the invalid key error when no earlier key fails', async () => {
		const { object } = makeObject();
		const response = await bulk(object, { keys: ['ok', '..'] });
		expect(response.status).toBe(400);
		expect(await response.text()).toBe('Illegal key name "..". Please use a different name.');
	});

	test('rejects non-string keys in request order', async () => {
		const { object } = makeObject();
		const response = await bulk(object, { keys: ['ok', 7] });
		expect(response.status).toBe(400);
		expect(await response.text()).toBe('Keys must be strings');
	});
});
