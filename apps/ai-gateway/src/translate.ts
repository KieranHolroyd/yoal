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
 * Joined `data:` field values of one SSE event block (any `event:`/`id:` lines are ignored), trimmed,
 * or null when the block carries no data field. Expects LF-normalised input.
 */
export function sseDataPayload(block: string): string | null {
	let data: string[] | null = null;
	for (const line of block.split('\n')) {
		if (!line.startsWith('data:')) continue;
		const value = line.slice(5);
		(data ??= []).push(value.startsWith(' ') ? value.slice(1) : value);
	}
	return data === null ? null : data.join('\n').trim();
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
				let value: Uint8Array | undefined;
				let done: boolean;
				try {
					({ value, done } = await reader.read());
				} catch (err) {
					// Upstream reset mid-stream: still settle the caller's reservation and in-flight counters.
					finish();
					controller.error(err);
					return;
				}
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
				// Normalise CRLF on the whole pending buffer so a CR split across chunks still pairs with its LF.
				buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
				let idx: number;
				let emitted = false;

				while ((idx = buffer.indexOf('\n\n')) !== -1) {
					const block = buffer.slice(0, idx);
					buffer = buffer.slice(idx + 2);

					const payload = sseDataPayload(block);
					if (payload !== null) {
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
	const groups = ipv6Groups(ip);
	// Fail closed on anything we cannot parse.
	if (!groups) return true;
	const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
	const v4Tail = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
	// ::/96 (incl. ::1 and ::), IPv4-mapped ::ffff:0:0/96 and deprecated IPv4-compatible ::a.b.c.d.
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0 || g5 === 0xffff)) {
		return isPrivateIpv4(v4Tail(g6, g7));
	}
	// NAT64 well-known prefix 64:ff9b::/96 can reach embedded IPv4 hosts.
	if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
		return isPrivateIpv4(v4Tail(g6, g7));
	}
	if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
	if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
	return false;
}

/** Expand an IPv6 literal (possibly `::`-compressed) into its eight 16-bit groups. */
function ipv6Groups(ip: string): number[] | null {
	let s = ip.toLowerCase();
	const dotted = /:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
	if (dotted) {
		const [a, b, c, d] = dotted[1]!.split('.').map(Number) as [number, number, number, number];
		s = `${s.slice(0, -dotted[1]!.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	}
	const halves = s.split('::');
	if (halves.length > 2) return null;
	const head = halves[0] ? halves[0].split(':') : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
	const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
	if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
	const parts = [...head, ...Array<string>(fill).fill('0'), ...tail];
	if (parts.length !== 8) return null;
	const groups = parts.map((p) => (/^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : NaN));
	return groups.every((g) => Number.isInteger(g)) ? groups : null;
}

/**
 * Read a response body chunk by chunk, cancelling the stream as soon as the running total
 * exceeds `maxBytes`. Chunked responses without Content-Length would otherwise be buffered whole.
 */
async function readBodyCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
	if (!res.body) return new Uint8Array(0);
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw new Error(`External media exceeds ${maxBytes} bytes.`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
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
		const arr = await readBodyCapped(res, maxBytes);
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
