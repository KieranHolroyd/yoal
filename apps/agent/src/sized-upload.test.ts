import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { putWithLength } from './sized-upload.ts';

describe('putWithLength', () => {
	test('cancels the source stream when the abort signal fires mid-spool', async () => {
		const spoolDir = mkdtempSync(join(tmpdir(), 'sized-upload-test-'));
		try {
			let cancelledWith: unknown;
			let fetched = false;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(new Uint8Array([1, 2, 3]));
				},
				cancel(reason) {
					cancelledWith = reason;
				},
			});
			const controller = new AbortController();
			controller.abort(new Error('stop'));
			await expect(
				putWithLength({
					url: 'https://example.invalid/object',
					body,
					contentType: 'application/octet-stream',
					spoolDir,
					signal: controller.signal,
					fetch: (async () => {
						fetched = true;
						return new Response(null, { status: 200 });
					}) as unknown as typeof fetch,
				}),
			).rejects.toThrow('stop');
			// The producer must be released, not left blocked on its pipe.
			expect(cancelledWith).toBeInstanceOf(Error);
			expect(fetched).toBe(false);
			// The spool directory is still removed on failure.
			expect(readdirSync(spoolDir)).toEqual([]);
		} finally {
			rmSync(spoolDir, { recursive: true, force: true });
		}
	});
});
