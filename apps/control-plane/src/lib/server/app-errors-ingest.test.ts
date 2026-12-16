import { describe, expect, test } from 'bun:test';
import type { AppErrorIngestInput, AppErrorIngestOutcome } from '@yoal/core';
import { handleAppErrorIngest, type AppErrorIngest } from './app-errors-ingest';

const URL_BASE = 'https://control.test/ingest/api/7/envelope/';

function request(
	init: RequestInit & { body?: BodyInit | null; headers?: Record<string, string> } = {},
): Request {
	return new Request(URL_BASE, { method: 'POST', ...init });
}

function fake(outcome: AppErrorIngestOutcome = { status: 200, eventId: 'a'.repeat(32), ignored: 0 }) {
	const seen: AppErrorIngestInput[] = [];
	const ingest: AppErrorIngest = (input) => {
		seen.push(input);
		return outcome;
	};
	return { seen, ingest };
}

describe('app error ingest edge', () => {
	test('a declared body over the limit is 413 without reading it', async () => {
		const { seen, ingest } = fake();
		const response = await handleAppErrorIngest(
			request({ body: 'x', headers: { 'content-length': String(6 * 1024 * 1024) } }),
			'7',
			'envelope',
			ingest,
		);
		expect(response.status).toBe(413);
		expect(seen).toHaveLength(0);
	});

	test('a decompressed envelope over 1 MB is 413', async () => {
		const { seen, ingest } = fake();
		const response = await handleAppErrorIngest(
			request({ body: Bun.gzipSync(Buffer.alloc(1024 * 1024 + 1, 0x61)), headers: { 'content-encoding': 'gzip' } }),
			'7',
			'envelope',
			ingest,
		);
		expect(response.status).toBe(413);
		expect(seen).toHaveLength(0);
	});

	test('a chunked body over the limit is 413 and the reader is cancelled, not buffered', async () => {
		const { seen, ingest } = fake();
		let cancelled = false;
		const chunk = new Uint8Array(64 * 1024);
		// An endless chunked body with no Content-Length: buffering it would never finish.
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(chunk);
			},
			cancel() {
				cancelled = true;
			},
		});
		const response = await handleAppErrorIngest(
			new Request(URL_BASE, { method: 'POST', body: endless, duplex: 'half' } as RequestInit),
			'7',
			'envelope',
			ingest,
		);
		expect(response.status).toBe(413);
		expect(cancelled).toBe(true);
		expect(seen).toHaveLength(0);
	});

	test('the auth key comes from the header or the query string', async () => {
		const { seen, ingest } = fake();
		await handleAppErrorIngest(
			request({
				body: 'x',
				headers: { 'x-sentry-auth': 'Sentry sentry_version=7, sentry_key=abc123, sentry_client=test' },
			}),
			'7',
			'envelope',
			ingest,
		);
		await handleAppErrorIngest(
			new Request(`${URL_BASE}?sentry_key=query123`, { method: 'POST', body: 'x' }),
			'7',
			'store',
			ingest,
		);
		expect(seen[0]).toMatchObject({ dsnProjectId: '7', endpoint: 'envelope', headerKey: 'abc123', queryKey: null });
		expect(seen[1]).toMatchObject({ dsnProjectId: '7', endpoint: 'store', headerKey: null, queryKey: 'query123' });
	});

	test('a bad key and a malformed payload map to 401 and 400', async () => {
		const unauthorized = await handleAppErrorIngest(
			request({ body: 'x' }),
			'7',
			'envelope',
			fake({ status: 401, error: 'invalid_auth' }).ingest,
		);
		expect(unauthorized.status).toBe(401);
		const malformed = await handleAppErrorIngest(
			request({ body: 'x' }),
			'7',
			'envelope',
			fake({ status: 400, error: 'malformed_payload' }).ingest,
		);
		expect(malformed.status).toBe(400);
		expect(malformed.headers.get('access-control-allow-origin')).toBe('*');
	});
});
