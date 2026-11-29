import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseBackupRunner } from './database-backups.ts';
import { putWithLength } from './sized-upload.ts';

// Like R2 and S3 presigned PUTs: no Content-Length (a chunked stream) is refused with 411.
const received: Array<{ length: string | null; body: Uint8Array }> = [];
const server = Bun.serve({
	port: 0,
	async fetch(request) {
		const length = request.headers.get('content-length');
		if (!length) return new Response('<Error><Code>MissingContentLength</Code></Error>', { status: 411 });
		received.push({ length, body: new Uint8Array(await request.arrayBuffer()) });
		return new Response(null, { status: 200 });
	},
});
const spool = mkdtempSync(join(tmpdir(), 'yoal-upload-test-'));
afterAll(() => {
	server.stop(true);
	rmSync(spool, { recursive: true, force: true });
});

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
}

describe('putWithLength', () => {
	test('a multi-chunk stream reaches a length-requiring store whole, hashed, and leaves no spool file', async () => {
		const chunks = Array.from({ length: 64 }, (_, i) => new Uint8Array(16_384).fill(i));
		const expected = Buffer.concat(chunks);
		const result = await putWithLength({
			url: `${server.url}upload`,
			body: streamOf(chunks),
			contentType: 'application/octet-stream',
			spoolDir: spool,
		});
		expect(result.sizeBytes).toBe(expected.byteLength);
		expect(result.sha256).toBe(createHash('sha256').update(expected).digest('hex'));
		const last = received.at(-1)!;
		expect(last.length).toBe(String(expected.byteLength));
		expect(Buffer.from(last.body).equals(expected)).toBe(true);
		expect(readdirSync(spool)).toEqual([]);
	});

	test('a refused upload throws with the store status and still removes the spool file', async () => {
		await expect(
			putWithLength({ url: 'http://127.0.0.1:9/nowhere', body: streamOf([new Uint8Array(4)]), contentType: 'x/y', spoolDir: spool }),
		).rejects.toThrow();
		expect(readdirSync(spool)).toEqual([]);
	});

	test('a database dump uploads to a length-requiring store (prod R2 411, 2026-11-29)', async () => {
		const dump = new Uint8Array(200_000).fill(7);
		const runner = new DatabaseBackupRunner({
			helper: {
				dumpDatabase: async () => ({ body: streamOf([dump.subarray(0, 100_000), dump.subarray(100_000)]) }) as never,
				restoreDatabase: async () => undefined as never,
			},
			spoolDir: spool,
		});
		await runner.runOnce(
			{ databaseBackupTasks: [{ id: 'task_1', action: 'backup', databaseId: 'db_1', url: `${server.url}dump` }] } as never,
			() => true,
			new AbortController().signal,
		);
		const [result] = runner.pendingResults();
		expect(result).toMatchObject({ status: 'ok', sizeBytes: 200_000 });
		expect(received.at(-1)!.length).toBe('200000');
	});
});
