import { afterEach, describe, expect, test } from 'bun:test';
import { KVNamespaceObject } from './kv.js';

const BASE = 'https://kv.internal';
const ORIGINAL_NOW = Date.now;

/** Minimal Durable Object storage: one Map, list with prefix/limit/startAfter, sorted like workerd. */
class FakeStorage {
	map = new Map();

	async get(key) {
		return this.map.get(key);
	}

	async put(key, value) {
		this.map.set(key, value);
	}

	async delete(key) {
		this.map.delete(key);
	}

	async list(options = {}) {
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

function url(path, params = {}) {
	const search = new URLSearchParams();
	for (const [name, value] of Object.entries(params)) search.set(name, String(value));
	const query = search.toString();
	return `${BASE}${path}${query ? `?${query}` : ''}`;
}

function putRequest(key, body = '', options = {}) {
	const params = { urlencoded: 'true' };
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

function fakeNow(milliseconds) {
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
