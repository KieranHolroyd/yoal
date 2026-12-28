import { promises as fs } from 'node:fs';

/**
 * Write a request body to a new 0600 file, chunk by chunk, and return its size.
 *
 * Never `Bun.write(path, new Response(stream))`: on Bun 1.4.0 it waits forever when any of the body
 * arrives after the call starts, whatever its size. A host keeps the Bun it was installed with
 * across updates, so the helper has to work on that version. A failed write leaves no file.
 */
export async function writeStreamToFile(path: string, body: ReadableStream<Uint8Array>): Promise<number> {
	// `wx` after the removal: a leftover is replaced, and a symlink in its place is never followed.
	await fs.rm(path, { force: true });
	const file = await fs.open(path, 'wx', 0o600);
	const reader = body.getReader();
	let sizeBytes = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			for (let offset = 0; offset < value.byteLength; ) {
				const { bytesWritten } = await file.write(value, offset, value.byteLength - offset);
				offset += bytesWritten;
			}
			sizeBytes += value.byteLength;
		}
	} catch (error) {
		await reader.cancel(error).catch(() => undefined);
		await fs.rm(path, { force: true }).catch(() => undefined);
		throw error;
	} finally {
		await file.close();
	}
	return sizeBytes;
}
