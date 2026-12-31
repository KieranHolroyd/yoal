/**
 * Bytes somebody else wrote (a received email, its attachments), sent so a browser only ever saves
 * them: an attachment disposition, no type sniffing, a sandboxed empty CSP and no caching.
 */
export function downloadResponse(
	content: Uint8Array,
	file: { filename: string; contentType: string }
): Response {
	const filename =
		// eslint-disable-next-line no-control-regex -- control characters must not reach the header
		file.filename.replace(/[\x00-\x1f\x7f/\\]/g, '_').slice(0, 200).toWellFormed() || 'download';
	const ascii = filename.replace(/[^\x20-\x7e]|"/g, '_');
	const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
	const contentType = /^[\w.+-]+\/[\w.+-]+$/.test(file.contentType)
		? file.contentType
		: 'application/octet-stream';
	return new Response(new Uint8Array(content), {
		headers: {
			'content-type': contentType,
			'content-length': String(content.byteLength),
			'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
			'content-security-policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
			'x-content-type-options': 'nosniff',
			'cache-control': 'private, no-store'
		}
	});
}
