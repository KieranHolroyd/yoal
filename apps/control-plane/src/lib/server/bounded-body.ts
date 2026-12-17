/**
 * Read a request body as text, but never more than `limit` bytes. The cap is enforced while the
 * stream is read, so a chunked request with no `Content-Length` (or one that lies about it) cannot
 * make the control plane buffer more than `limit` bytes. Returns null when the body crosses the
 * limit; the stream is cancelled in that case.
 */
export async function readBoundedText(request: Request, limit: number): Promise<string | null> {
	const stream = request.body;
	if (!stream) return '';
	const reader = stream.getReader();
	// A declared Content-Length within the limit sizes the buffer up front, so the body is copied
	// once into its final bytes instead of being held as chunks and then concatenated. A wrong
	// length only costs a growth copy; the running total still enforces `limit`.
	const declared = Number(request.headers.get('content-length'));
	let buffer = new Uint8Array(Number.isSafeInteger(declared) && declared > 0 && declared <= limit ? declared : 0);
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		total += value.byteLength;
		if (total > limit) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		if (total > buffer.byteLength) {
			const grown = new Uint8Array(Math.min(limit, Math.max(total, buffer.byteLength * 2)));
			grown.set(buffer.subarray(0, total - value.byteLength));
			buffer = grown;
		}
		buffer.set(value, total - value.byteLength);
	}
	return new TextDecoder().decode(buffer.subarray(0, total));
}

/**
 * Upper bound for git forge webhook bodies (GitHub, GitLab, Gitea and Forgejo all cap their
 * payloads near 25 MB). Anything larger cannot be a genuine push or pull-request event.
 */
export const GIT_WEBHOOK_MAX_BYTES = 25 * 1024 * 1024;
