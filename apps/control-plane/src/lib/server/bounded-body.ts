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
	const chunks: Uint8Array[] = [];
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
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

/**
 * Upper bound for git forge webhook bodies (GitHub, GitLab, Gitea and Forgejo all cap their
 * payloads near 25 MB). Anything larger cannot be a genuine push or pull-request event.
 */
export const GIT_WEBHOOK_MAX_BYTES = 25 * 1024 * 1024;
