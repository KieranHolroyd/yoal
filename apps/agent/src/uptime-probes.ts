import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { judgeUptimeResponse, uptimeLimits, type AgentUptimeCheck, type AgentUptimeResults } from '@yoal/contracts';

/**
 * Uptime probes from this node (docs/ALERTS.md §9, D424).
 *
 * The control plane places uptime checks on chosen nodes. This loop fetches the checks for this
 * node (`GET /api/agent/uptime`) once a minute, runs each on its interval and posts the results in
 * batches (`POST /api/agent/uptime`); the control plane's alert loop turns them into series. Like
 * the control plane's own probes, a destination that resolves to a private address is refused, so
 * a check cannot be used to reach the node's private network.
 */

type Log = (level: 'info' | 'warn' | 'error', message: string) => void;
type Fetch = (input: string, init: RequestInit & { tls?: { serverName?: string } }) => Promise<Response>;

export interface UptimeProbeRunnerOptions {
	controlUrl: string;
	nodeToken: string;
	fetch?: Fetch;
	resolveHost?: (hostname: string) => Promise<string[]>;
	now?: () => number;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	log?: Log;
}

const TICK_MS = 5_000;
const REFRESH_MS = 60_000;
/** An older control plane has no uptime route; ask again rarely. */
const UNSUPPORTED_RETRY_MS = 10 * 60_000;
const MAX_CONCURRENT = 10;
const MAX_PENDING = 500;

export type UptimeResult = AgentUptimeResults['results'][number];

/** Loopback, private, link-local, CGNAT, multicast and reserved ranges (as the control plane's check). */
export function isPrivateAddress(address: string): boolean {
	const version = isIP(address);
	if (version === 4) {
		const [a = 0, b = 0, c = 0] = address.split('.').map(Number);
		return (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			(a === 100 && b >= 64 && b <= 127) ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 192 && b === 0 && c === 0) ||
			(a === 198 && (b === 18 || b === 19)) ||
			a >= 224
		);
	}
	if (version === 6) {
		const lower = address.toLowerCase();
		if (lower === '::' || lower === '::1') return true;
		const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
		if (mapped) return isPrivateAddress(mapped[1]!);
		if (lower.startsWith('::ffff:') || lower.startsWith('64:ff9b:')) return true;
		const first = Number.parseInt(lower.split(':')[0] || '0', 16);
		return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
	}
	return true;
}

class RefusedError extends Error {}

/** Read at most `limit` bytes of a response body and cancel the rest, so a huge body never sits in memory. */
async function readBodyPrefix(response: Response, limit: number): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return '';
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (total < limit) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
			total += value.byteLength;
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	const bytes = new Uint8Array(Math.min(total, limit));
	let offset = 0;
	for (const chunk of chunks) {
		if (offset >= bytes.byteLength) break;
		const part = chunk.subarray(0, bytes.byteLength - offset);
		bytes.set(part, offset);
		offset += part.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

export class UptimeProbeRunner {
	private readonly controlUrl: string;
	private readonly doFetch: Fetch;
	private readonly resolveHost: (hostname: string) => Promise<string[]>;
	private readonly now: () => number;
	private readonly doSleep: (ms: number, signal: AbortSignal) => Promise<void>;
	private readonly log: Log;
	private checks: AgentUptimeCheck[] = [];
	private readonly lastRun = new Map<string, number>();
	private readonly running = new Set<string>();
	private pending: UptimeResult[] = [];
	private nextRefresh = 0;

	constructor(private readonly options: UptimeProbeRunnerOptions) {
		this.controlUrl = options.controlUrl.replace(/\/$/, '');
		this.doFetch = options.fetch ?? ((input, init) => fetch(input, init as RequestInit));
		this.resolveHost = options.resolveHost ?? (async (hostname) => (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address));
		this.now = options.now ?? Date.now;
		this.doSleep =
			options.sleep ??
			((ms, signal) =>
				new Promise((resolve) => {
					const timer = setTimeout(resolve, ms);
					signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
				}));
		this.log = options.log ?? (() => undefined);
	}

	/** Refresh, start due probes and flush results until shutdown. Never throws. */
	async run(signal: AbortSignal): Promise<void> {
		while (!signal.aborted) {
			try {
				await this.tick(signal);
			} catch (error) {
				this.log('warn', `Uptime probes failed: ${(error as Error)?.message ?? String(error)}`);
			}
			await this.doSleep(TICK_MS, signal);
		}
	}

	/** One round; exposed for tests. Returns the probes started. */
	async tick(signal: AbortSignal): Promise<number> {
		const now = this.now();
		if (now >= this.nextRefresh) await this.refresh(signal);
		let started = 0;
		for (const check of this.checks) {
			if (this.running.size >= MAX_CONCURRENT) break;
			if (this.running.has(check.ruleId)) continue;
			const last = this.lastRun.get(check.ruleId) ?? 0;
			if (now - last < check.intervalSeconds * 1000) continue;
			this.lastRun.set(check.ruleId, now);
			this.running.add(check.ruleId);
			started++;
			void this.probe(check)
				.then((result) => {
					this.pending.push(result);
					if (this.pending.length > MAX_PENDING) this.pending = this.pending.slice(-MAX_PENDING);
				})
				.finally(() => this.running.delete(check.ruleId));
		}
		await this.flush(signal);
		return started;
	}

	/** Wait for running probes (tests). */
	async settled(): Promise<void> {
		while (this.running.size > 0) await new Promise((resolve) => setTimeout(resolve, 5));
	}

	private headers(): Record<string, string> {
		return { authorization: `Bearer ${this.options.nodeToken}`, accept: 'application/json' };
	}

	private async refresh(signal: AbortSignal): Promise<void> {
		const response = await this.doFetch(`${this.controlUrl}/api/agent/uptime`, { headers: this.headers(), signal });
		if (response.status === 404) {
			this.checks = [];
			this.nextRefresh = this.now() + UNSUPPORTED_RETRY_MS;
			return;
		}
		if (!response.ok) throw new Error(`the control plane returned ${response.status} for uptime checks`);
		const body = (await response.json()) as { checks?: AgentUptimeCheck[] };
		this.checks = Array.isArray(body.checks) ? body.checks : [];
		const live = new Set(this.checks.map((check) => check.ruleId));
		for (const id of [...this.lastRun.keys()]) if (!live.has(id)) this.lastRun.delete(id);
		this.nextRefresh = this.now() + REFRESH_MS;
	}

	private async flush(signal: AbortSignal): Promise<void> {
		if (this.pending.length === 0) return;
		const batch = this.pending;
		this.pending = [];
		try {
			const response = await this.doFetch(`${this.controlUrl}/api/agent/uptime`, {
				method: 'POST',
				headers: { ...this.headers(), 'content-type': 'application/json' },
				body: JSON.stringify({ results: batch }),
				signal,
			});
			if (!response.ok) throw new Error(`the control plane returned ${response.status}`);
		} catch (error) {
			// Keep them for the next round; old ones fall off the end.
			this.pending = [...batch, ...this.pending].slice(-MAX_PENDING);
			throw error;
		}
	}

	/** Probe once. Never throws. */
	async probe(check: AgentUptimeCheck): Promise<UptimeResult> {
		const at = this.now();
		try {
			const url = new URL(check.url);
			if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new RefusedError('Only http:// and https:// URLs can be checked.');
			if (url.username || url.password) throw new RefusedError('Credentials in the URL are not allowed.');
			const host = url.hostname.replace(/^\[|\]$/g, '');
			if (/^localhost$|\.localhost$|\.local$|\.internal$|\.lan$|\.home\.arpa$/i.test(host)) throw new RefusedError(`${host} is a private name.`);
			const addresses = isIP(host) !== 0 ? [host] : await this.resolveHost(host);
			if (addresses.length === 0) throw new Error(`${host} did not resolve.`);
			const blocked = addresses.find(isPrivateAddress);
			if (blocked) throw new RefusedError(`${host} resolves to a private address (${blocked}).`);
			const target = new URL(url.toString());
			const address = addresses[0]!;
			if (isIP(host) === 0) target.hostname = isIP(address) === 6 ? `[${address}]` : address;
			const response = await this.doFetch(target.toString(), {
				method: check.method,
				redirect: 'manual',
				headers: { 'user-agent': 'Yoal-Uptime/1 (+https://yoal.dev)', accept: '*/*', host: url.host },
				...(check.method === 'POST' ? { body: '' } : {}),
				...(url.protocol === 'https:' && isIP(host) === 0 ? { tls: { serverName: host } } : {}),
				signal: AbortSignal.timeout(check.timeoutSeconds * 1000),
			});
			let body: string | null = null;
			if (check.bodyContains && check.method !== 'HEAD') body = await readBodyPrefix(response, uptimeLimits.bodyBytes);
			else await response.body?.cancel().catch(() => undefined);
			const latencyMs = Math.max(0, this.now() - at);
			const problem = judgeUptimeResponse(check, response.status, body);
			return { ruleId: check.ruleId, at, ok: problem === null, status: response.status, latencyMs, error: problem };
		} catch (error) {
			const err = error as Error;
			const reason =
				error instanceof RefusedError
					? err.message
					: err?.name === 'TimeoutError' || err?.name === 'AbortError'
						? `Timed out after ${check.timeoutSeconds} s`
						: `Could not connect: ${(err?.message ?? String(error)).slice(0, 200)}`;
			return { ruleId: check.ruleId, at, ok: false, status: null, latencyMs: null, error: reason.slice(0, 500) };
		}
	}
}
