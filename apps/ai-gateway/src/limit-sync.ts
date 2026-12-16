import type { AiLimitWindowCount, AiLimitWindowSyncResult } from '@yoal/contracts';
import type { GatewayLimiter } from './limits.ts';

/** Default interval between shared-window syncs (`YOAL_AI_GATEWAY_LIMIT_SYNC_MS`). */
export const DEFAULT_LIMIT_SYNC_INTERVAL_MS = 2_000;

export interface LimitWindowSyncOptions {
	limiter: GatewayLimiter;
	/** The served state's control-plane origin and live gateway count, read on every sync. */
	target: () => { controlOrigin?: string; gatewayCount: number };
	nodeToken?: string;
	fetchFn: typeof fetch;
	now?: () => number;
}

function isCount(value: unknown): value is AiLimitWindowCount {
	if (!value || typeof value !== 'object') return false;
	const v = value as Record<string, unknown>;
	return Number.isFinite(v.requests) && Number.isFinite(v.tokens);
}

/**
 * Shares this gateway's RPM/TPM counts with the other ingress gateways (docs/AI.md §7.5, D460):
 * `POST /api/agent/ai/limit-windows` with the current fixed minute's counts, answered with the
 * other gateways' sums, which the limiter counts against the full limit while they are fresh.
 * Only runs with more than one live gateway and a control plane to reach; a failure throws and
 * leaves the limiter to fall back to `limit / gatewayCount` once the last success is stale.
 */
export class LimitWindowSync {
	constructor(private readonly options: LimitWindowSyncOptions) {}

	/** One sync. `false` when there is nothing to share (one gateway or no control plane). */
	async sync(): Promise<boolean> {
		const { limiter, nodeToken, fetchFn } = this.options;
		const { controlOrigin, gatewayCount } = this.options.target();
		if (gatewayCount <= 1 || !controlOrigin || !nodeToken) return false;
		const now = this.options.now ?? Date.now;
		const local = limiter.localWindowCounts(now());
		const res = await fetchFn(`${controlOrigin}/api/agent/ai/limit-windows`, {
			method: 'POST',
			headers: { authorization: `Bearer ${nodeToken}`, 'content-type': 'application/json' },
			body: JSON.stringify(local),
			signal: AbortSignal.timeout(5_000),
		});
		if (!res.ok) {
			const text = await res.text().catch(() => '');
			throw new Error(`limit-windows POST -> ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
		}
		const body = (await res.json()) as Partial<AiLimitWindowSyncResult>;
		if (typeof body.windowStart !== 'number' || !body.peers || typeof body.peers !== 'object')
			throw new Error('limit-windows answered without windowStart and peers');
		const peers: Record<string, AiLimitWindowCount> = {};
		for (const [bucketId, count] of Object.entries(body.peers)) if (isCount(count)) peers[bucketId] = count;
		limiter.applyPeerCounts(body.windowStart, peers, now());
		return true;
	}
}
