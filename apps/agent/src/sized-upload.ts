import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * PUT a stream of unknown length to a presigned object-store URL.
 *
 * S3 and R2 refuse a presigned PUT without `Content-Length` (R2: `411 MissingContentLength`), and a
 * piped stream goes out chunked. The bytes are spooled to a 0600 file in a private directory under
 * `spoolDir` (hashed on the way), sent with their length, and removed whatever happens. Memory stays
 * flat for a dump or snapshot of any size; the cost is one temporary copy on the node's disk.
 */
export async function putWithLength(input: {
	url: string;
	body: ReadableStream<Uint8Array>;
	contentType: string;
	/** Parent of the private spool directory; the node's data dir, never a shared /tmp. */
	spoolDir?: string;
	fetch?: typeof fetch;
	signal?: AbortSignal;
}): Promise<{ sizeBytes: number; sha256: string }> {
	const parent = input.spoolDir ?? tmpdir();
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	const dir = mkdtempSync(join(parent, 'upload-'));
	const path = join(dir, 'body');
	try {
		const hash = createHash('sha256');
		let sizeBytes = 0;
		const file = await open(path, 'wx', 0o600);
		try {
			const reader = input.body.getReader();
			try {
				for (;;) {
					input.signal?.throwIfAborted();
					const { done, value } = await reader.read();
					if (done) break;
					hash.update(value);
					sizeBytes += value.byteLength;
					await file.write(value);
				}
			} catch (error) {
				// Release the producer (pg_dump, snapshot helper) instead of leaving its pipe blocked.
				await reader.cancel(error).catch(() => {});
				throw error;
			}
		} finally {
			await file.close();
		}
		const upload = await (input.fetch ?? fetch)(input.url, {
			method: 'PUT',
			headers: { 'content-type': input.contentType, 'content-length': String(sizeBytes) },
			body: Bun.file(path),
			signal: input.signal,
		});
		if (!upload.ok) {
			const detail = await upload.text().catch(() => '');
			throw new Error(`object upload -> ${upload.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
		}
		return { sizeBytes, sha256: hash.digest('hex') };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
