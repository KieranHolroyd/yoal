/**
 * Stream a fetched response body to a file with bounded memory and single-pass hashing.
 *
 * Deliberately not `Bun.write(path, response)`: on Bun 1.4.x a response whose body is a
 * `ReadableStream` (every real `fetch` response above a few kilobytes) never resolves and never
 * creates the file. A release or source download would then hang silently after the
 * "Downloading …" line until systemd killed the unit. The agent hit the same bug and keeps the
 * same workaround in `apps/agent/src/releases.ts`.
 *
 * Uses Bun's native SIMD-accelerated `CryptoHasher` while streaming to disk in 4 MiB flush
 * batches, so verifying even a 240 MiB download never re-reads the archive or spikes RAM.
 */
import { rmSync } from 'node:fs';

export type HashAlgorithm = 'sha256' | 'sha512';

export interface DownloadOptions {
	/** Refuse and remove the partial file if the stream exceeds this byte count. */
	maxBytes?: number;
	/** Hash algorithm computed in the same pass (default `sha256`). */
	algorithm?: HashAlgorithm;
	/** File mode for the output file. */
	mode?: number;
}

export interface DownloadStats {
	bytes: number;
	/** Hex digest for `sha256` (always populated when algorithm is `sha256`, which is the default). */
	sha256: string;
	/** Hex digest for whichever `algorithm` was requested. */
	digest: string;
}

const FLUSH_BYTES = 4 * 1024 * 1024;

export async function writeResponseBody(
	response: Response,
	path: string,
	options: DownloadOptions = {},
): Promise<DownloadStats> {
	if (!response.body) throw new Error(`${path} was requested but the response has no body`);
	const algorithm = options.algorithm ?? 'sha256';
	const maxBytes = options.maxBytes;
	const sink = Bun.file(path).writer({ highWaterMark: FLUSH_BYTES });
	const hash = new Bun.CryptoHasher(algorithm);
	let written = 0;
	let unflushed = 0;
	let failed = false;
	try {
		for await (const chunk of response.body) {
			written += chunk.byteLength;
			if (maxBytes !== undefined && written > maxBytes) {
				throw new Error(`${path} exceeded its ${maxBytes}-byte limit`);
			}
			hash.update(chunk);
			sink.write(chunk);
			unflushed += chunk.byteLength;
			// Drain in 4 MiB batches: bounded memory without an await per network chunk.
			if (unflushed >= FLUSH_BYTES) {
				await sink.flush();
				unflushed = 0;
			}
		}
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		await sink.end();
		if (failed) rmSync(path, { force: true });
	}
	const digest = hash.digest('hex');
	return { bytes: written, sha256: algorithm === 'sha256' ? digest : '', digest };
}
