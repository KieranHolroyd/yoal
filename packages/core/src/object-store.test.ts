import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	LocalObjectStore,
	S3ObjectStore,
} from './object-store.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-objects-'));
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

async function* bytes(...chunks: Uint8Array[]): AsyncIterable<Uint8Array> {
	yield* chunks;
}

interface S3Call {
	method: string;
	url: string;
	headers: Headers;
	body: Uint8Array | null;
}

function fakeS3(options: { bucket?: string; headStatus?: number } = {}) {
	const bucket = options.bucket ?? 'yoal';
	const objects = new Map<string, Uint8Array>();
	const calls: S3Call[] = [];

	const keyFor = (url: URL): string => {
		const path = decodeURIComponent(url.pathname);
		if (path === `/${bucket}` || path === `/${bucket}/` || path === '' || path === '/') return '';
		if (path.startsWith(`/${bucket}/`)) return path.slice(bucket.length + 2);
		return path.replace(/^\/+/, '');
	};

	const fetchImpl = (async (input: Request | string | URL) => {
		const request = input instanceof Request ? input : new Request(String(input));
		const url = new URL(request.url);
		const key = keyFor(url);
		const body = request.method === 'PUT' ? new Uint8Array(await request.arrayBuffer()) : null;
		calls.push({ method: request.method, url: request.url, headers: new Headers(request.headers), body });

		if (request.method === 'HEAD') {
			if (options.headStatus && !key) return new Response(null, { status: options.headStatus });
			if (!key) return new Response(null, { status: 200 });
			const data = objects.get(key);
			return data
				? new Response(null, { status: 200, headers: { 'content-length': String(data.byteLength) } })
				: new Response(null, { status: 404 });
		}

		if (request.method === 'PUT') {
			const data = body ?? new Uint8Array();
			const existing = objects.get(key);
			const ifMatch = request.headers.get('if-match');
			const ifNoneMatch = request.headers.get('if-none-match');
			if (ifNoneMatch === '*' && existing) return new Response(null, { status: 412 });
			if (ifMatch !== null && (!existing || ifMatch !== etagOf(existing))) return new Response(null, { status: 412 });
			objects.set(key, data);
			return new Response(null, { status: 200, headers: { etag: etagOf(data), date: new Date().toUTCString() } });
		}

		if (request.method === 'DELETE') {
			objects.delete(key);
			return new Response(null, { status: 204 });
		}

		if (request.method === 'GET') {
			if (url.searchParams.has('list-type')) {
				const prefix = url.searchParams.get('prefix') ?? '';
				const contents = [...objects.entries()]
					.filter(([name]) => name.startsWith(prefix))
					.sort(([a], [b]) => a.localeCompare(b))
					.map(
						([name, data]) =>
							`<Contents><Key>${escapeXml(name)}</Key><LastModified>2026-01-02T03:04:05.000Z</LastModified><Size>${data.byteLength}</Size></Contents>`,
					)
					.join('');
				return new Response(
					`<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
					{ headers: { 'content-type': 'application/xml' } },
				);
			}
			const data = objects.get(key);
			if (!data) return new Response('missing', { status: 404 });
			return new Response(data, {
				headers: { 'content-length': String(data.byteLength), etag: etagOf(data), date: new Date().toUTCString() },
			});
		}

		return new Response(null, { status: 405 });
	}) as typeof fetch;

	return { fetchImpl, calls, objects };
}

function etagOf(data: Uint8Array): string {
	return `"${createHash('sha256').update(data).digest('hex').slice(0, 32)}"`;
}

function escapeXml(value: string): string {
	return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function s3(fake: ReturnType<typeof fakeS3>, overrides: Partial<ConstructorParameters<typeof S3ObjectStore>[0]> = {}) {
	return new S3ObjectStore({
		endpoint: 'http://minio.test:9000',
		bucket: 'yoal',
		region: 'us-east-1',
		forcePathStyle: true,
		accessKeyId: 'AKIAEXAMPLE',
		secretAccessKey: 'not-a-real-secret',
		fetch: fake.fetchImpl,
		...overrides,
	});
}

describe('LocalObjectStore', () => {
	test('rejects traversal keys and reports missing objects', async () => {
		await expect(store.put('../escape.bin', new Uint8Array([1]))).rejects.toThrow(/Invalid object key/);
		await expect(store.putStream('../escape.bin', bytes(new Uint8Array([1])))).rejects.toThrow(/Invalid object key/);
		await expect(store.getStream('../escape.bin')).rejects.toThrow(/Invalid object key/);

		await expect(store.get('missing.bin')).rejects.toMatchObject({ code: 'ENOENT' });
		await expect(store.getStream('missing.bin')).rejects.toMatchObject({ code: 'ENOENT' });
	});
});

describe('S3ObjectStore', () => {
	test('presigns short-lived GET/PUT URLs without leaking the secret', async () => {
		const client = s3(fakeS3());
		const url = new URL(await client.presignGet('releases/x.zip', 60));
		expect(url.searchParams.get('X-Amz-Expires')).toBe('60');
		expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy();
		expect(url.toString()).not.toContain('not-a-real-secret');
	});
});
