/**
 * Minimal Caddy admin API client. The admin endpoint is a unix socket only (D7); Bun's fetch
 * supports `unix`, which keeps this dependency-free.
 */

export class CaddyError extends Error {
	readonly status: number | undefined;

	constructor(message: string, status?: number) {
		super(message);
		this.name = 'CaddyError';
		this.status = status;
	}
}

/** Conservative timeouts: a wedged Caddy must not stall the reconcile loop forever. */
const HEALTH_TIMEOUT_MS = 5_000;
const LOAD_TIMEOUT_MS = 30_000;

export class CaddyAdmin {
	readonly socketPath: string;

	constructor(socketPath: string) {
		this.socketPath = socketPath;
	}

	private async request(
		method: string,
		path: string,
		body?: unknown,
		signal?: AbortSignal,
		timeoutMs = LOAD_TIMEOUT_MS,
	): Promise<Response> {
		const timeout = AbortSignal.timeout(timeoutMs);
		const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
		let response: Response;
		try {
			response = await fetch(`http://caddy${path}`, {
				method,
				unix: this.socketPath,
				signal: combined,
				headers: body === undefined ? undefined : { 'content-type': 'application/json' },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
		} catch (error) {
			throw new CaddyError(
				`Caddy admin ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new CaddyError(
				`Caddy admin ${method} ${path} -> ${response.status}${text ? `: ${text}` : ''}`,
				response.status,
			);
		}
		return response;
	}

	/**
	 * Requests Caddy is proxying right now, per upstream address (`GET /reverse_proxy/upstreams`).
	 * A WebSocket counts for as long as it is open, so the idle sweep can tell a quiet app from one
	 * holding live connections (D476).
	 */
	async upstreamRequests(signal?: AbortSignal): Promise<Map<string, number>> {
		const response = await this.request('GET', '/reverse_proxy/upstreams', undefined, signal, HEALTH_TIMEOUT_MS);
		return parseUpstreamRequests(await response.json().catch(() => null));
	}

	/**
	 * Liveness probe against Caddy's admin API (docs/IDLE-COST.md H6). Probes `/id/catch-all`
	 * instead of `GET /config/` so Caddy never serialises its entire route table just to say it is
	 * alive: both 200 (Yoal config loaded) and 404 (bootstrap config) prove the admin socket works;
	 * only a socket error or 5xx fails.
	 */
	async health(signal?: AbortSignal): Promise<void> {
		await this.hasId('catch-all', signal);
	}

	/**
	 * Replace the entire config. Caddy reloads the whole config on every admin call, so the agent
	 * deliberately makes exactly one of these per reconcile (SPIKES §4).
	 */
	async applyFullConfig(config: unknown, signal?: AbortSignal): Promise<void> {
		const response = await this.request('POST', '/load', config, signal, LOAD_TIMEOUT_MS);
		await response.body?.cancel().catch(() => undefined);
	}

	/** Whether the running config contains an object with this `@id` (Caddy answers 404 if not). */
	async hasId(id: string, signal?: AbortSignal): Promise<boolean> {
		try {
			const response = await this.request(
				'GET',
				`/id/${encodeURIComponent(id)}`,
				undefined,
				signal,
				HEALTH_TIMEOUT_MS,
			);
			await response.body?.cancel().catch(() => undefined);
			return true;
		} catch (error) {
			if (error instanceof CaddyError && error.status === 404) return false;
			throw error;
		}
	}

	/** Current config as JSON, useful for diagnostics. */
	async load(signal?: AbortSignal): Promise<unknown> {
		const response = await this.request('GET', '/config/', undefined, signal, HEALTH_TIMEOUT_MS);
		return response.json();
	}
}

/** `[{ address, num_requests }]` → address → in-flight requests; anything malformed is skipped. */
export function parseUpstreamRequests(body: unknown): Map<string, number> {
	const out = new Map<string, number>();
	if (!Array.isArray(body)) return out;
	for (const row of body) {
		if (typeof row !== 'object' || row === null) continue;
		const { address, num_requests: count } = row as { address?: unknown; num_requests?: unknown };
		if (typeof address !== 'string' || typeof count !== 'number' || !Number.isFinite(count)) continue;
		out.set(address, (out.get(address) ?? 0) + Math.max(0, count));
	}
	return out;
}
