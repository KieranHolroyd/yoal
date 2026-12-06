import { isIP } from 'node:net';

/**
 * Pure-HTTP protocol translators & SSRF-safe external media fetcher for `yoal-ai-gateway`
 * (docs/AI.md §7.3, §9.1–9.3). Zero PDF/image decoding runs in this process (Q5).
 */

export interface StreamMeterResult {
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	ttftMs: number;
}

/**
 * Wrap an upstream OpenAI SSE stream to extract `usage` and strip the synthetic usage-only chunk
 * injected by the gateway when the caller did not set `stream_options.include_usage=true`.
 */
export function meterOpenAiSseStream(
	upstreamBody: ReadableStream<Uint8Array>,
	opts: {
		clientAskedUsage: boolean;
		startedAtMs: number;
		onComplete: (result: StreamMeterResult) => void;
	},
): ReadableStream<Uint8Array> {
	const reader = upstreamBody.getReader();
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let buffer = '';
	let inputTokens = 0;
	let outputTokens = 0;
	let cachedTokens = 0;
	let ttftMs = 0;
	let finished = false;

	const finish = () => {
		if (finished) return;
		finished = true;
		opts.onComplete({ inputTokens, outputTokens, cachedTokens, ttftMs });
	};

	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			while (true) {
				const { value, done } = await reader.read();
				if (done) {
					if (buffer.length > 0) {
						controller.enqueue(encoder.encode(buffer));
						buffer = '';
					}
					finish();
					controller.close();
					return;
				}
				if (ttftMs === 0 && value && value.byteLength > 0) {
					ttftMs = performance.now() - opts.startedAtMs;
				}
				buffer += decoder.decode(value, { stream: true });
				let idx: number;
				let emitted = false;

				while ((idx = buffer.indexOf('\n\n')) !== -1) {
					const block = buffer.slice(0, idx);
					buffer = buffer.slice(idx + 2);

					if (block.startsWith('data: ')) {
						const payload = block.slice(6).trim();
						if (payload !== '[DONE]' && payload.includes('"usage"')) {
							try {
								const parsed = JSON.parse(payload) as {
									choices?: unknown[];
									usage?: {
										prompt_tokens?: number;
										completion_tokens?: number;
										prompt_tokens_details?: { cached_tokens?: number };
									};
								};
								if (parsed.usage) {
									inputTokens = parsed.usage.prompt_tokens ?? inputTokens;
									outputTokens = parsed.usage.completion_tokens ?? outputTokens;
									cachedTokens = parsed.usage.prompt_tokens_details?.cached_tokens ?? cachedTokens;
									if (!opts.clientAskedUsage && (!parsed.choices || parsed.choices.length === 0)) {
										continue;
									}
								}
							} catch {}
						}
					}

					controller.enqueue(encoder.encode(`${block}\n\n`));
					emitted = true;
				}
				if (emitted) return;
			}
		},
		cancel() {
			reader.cancel().catch(() => {});
			finish();
		},
	});
}

/** Reject loopback, RFC1918, link-local, ULA and non-HTTP(S) URLs before the gateway fetches media (§11.5). */
export function assertSafeExternalUrl(rawUrl: string): URL {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new Error('Invalid external URL.');
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		throw new Error('External media URLs must use http or https.');
	}
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
	if (
		host === 'localhost' ||
		host.endsWith('.local') ||
		host.endsWith('.internal') ||
		host === 'metadata.google.internal'
	) {
		throw new Error('Private/local hostnames are blocked by the gateway egress guard.');
	}
	const ipKind = isIP(host);
	if (ipKind === 4 && isPrivateIpv4(host)) {
		throw new Error('Private IPv4 addresses are blocked by the gateway egress guard.');
	}
	if (ipKind === 6 && isPrivateIpv6(host)) {
		throw new Error('Private IPv6 addresses are blocked by the gateway egress guard.');
	}
	return url;
}

function isPrivateIpv4(ip: string): boolean {
	const [a, b] = ip.split('.').map(Number);
	if (a === 10 || a === 127 || a === 0) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b! >= 16 && b! <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b! >= 64 && b! <= 127) return true;
	return false;
}

function isPrivateIpv6(ip: string): boolean {
	const low = ip.toLowerCase();
	return low === '::1' || low === '::' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80');
}

/** Decode a `data:<mime>;base64,...` URI or fetch an egress-guarded external URL into raw bytes. */
export async function resolveMediaBytes(
	input: { url?: string; data?: string; mime?: string },
	maxBytes: number,
	fetchFn: typeof fetch = fetch,
): Promise<{ bytes: Uint8Array; mime: string }> {
	if (input.data) {
		const buf = Buffer.from(input.data, 'base64');
		if (buf.byteLength > maxBytes) throw new Error(`Media payload exceeds ${maxBytes} bytes.`);
		return { bytes: new Uint8Array(buf), mime: input.mime ?? 'application/octet-stream' };
	}
	if (input.url) {
		if (input.url.startsWith('data:')) {
			const match = /^data:([^;,]+)?;base64,(.+)$/i.exec(input.url);
			if (!match) throw new Error('Only base64 data: URIs are supported.');
			const buf = Buffer.from(match[2]!, 'base64');
			if (buf.byteLength > maxBytes) throw new Error(`Media payload exceeds ${maxBytes} bytes.`);
			return { bytes: new Uint8Array(buf), mime: match[1] ?? 'application/octet-stream' };
		}
		const safeUrl = assertSafeExternalUrl(input.url);
		const res = await fetchFn(safeUrl.toString(), {
			signal: AbortSignal.timeout(15_000),
			redirect: 'error',
		});
		if (!res.ok) throw new Error(`External media fetch failed with HTTP ${res.status}.`);
		const contentLen = Number(res.headers.get('content-length') ?? '0');
		if (contentLen > maxBytes) throw new Error(`External media exceeds ${maxBytes} bytes.`);
		const arr = new Uint8Array(await res.arrayBuffer());
		if (arr.byteLength > maxBytes) throw new Error(`External media exceeds ${maxBytes} bytes.`);
		return {
			bytes: arr,
			mime: input.mime ?? res.headers.get('content-type')?.split(';')[0]?.trim() ?? 'application/octet-stream',
		};
	}
	throw new Error('Expected input.data (base64) or input.url.');
}

/** Rough token estimate for pre-request TPM bucket reservation (settled from real usage after). */
export function estimateRequestTokens(body: Record<string, unknown>): number {
	const rawLen = JSON.stringify(body).length;
	const inputEst = Math.ceil(rawLen / 4);
	const maxTokens =
		typeof body.max_completion_tokens === 'number'
			? body.max_completion_tokens
			: typeof body.max_tokens === 'number'
				? body.max_tokens
				: 256;
	return inputEst + Math.min(32_768, Math.max(0, Math.floor(maxTokens)));
}
