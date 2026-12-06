import type { AuthenticatedCaller } from './auth.ts';

interface WindowCounter {
	windowStartMs: number;
	requests: number;
	tokens: number;
	localTokensToday: number;
	localRequestsToday: number;
	dayBucket: number;
}

export interface RateLimitReservation {
	release(actualTokens: number): void;
	headers: Record<string, string>;
}

export type LimitDecision =
	| { ok: true; reservation: RateLimitReservation }
	| { ok: false; status: 429; code: 'rate_limited' | 'budget_exhausted'; message: string; headers: Record<string, string> };

/**
 * In-memory per-key rate limits (RPM, TPM, concurrency), daily/monthly budgets and per-org shared
 * server fairness guard (docs/AI.md AI15, AI18, AI29).
 */
export class GatewayLimiter {
	private readonly buckets = new Map<string, WindowCounter>();
	private readonly keyInFlight = new Map<string, number>();
	private readonly sharedOrgInFlight = new Map<string, number>();

	constructor(private readonly gatewayCount = 1) {}

	acquire(opts: {
		caller: AuthenticatedCaller;
		estimatedTokens: number;
		sharedServerId: string | null;
		sharedPerOrgLimit: number;
		now?: number;
	}): LimitDecision {
		const now = opts.now ?? Date.now();
		const { caller } = opts;
		const bucketId = caller.keyId ?? `wl:${caller.orgId}:${caller.projectId ?? 'default'}`;
		const div = Math.max(1, this.gatewayCount);

		const rpmCap = Math.max(1, Math.floor(caller.limits.rpm / div));
		const tpmCap = Math.max(100, Math.floor(caller.limits.tpm / div));
		const concCap = Math.max(1, Math.floor(caller.limits.maxConcurrency / div));

		const dayBucket = Math.floor(now / 86_400_000);
		let win = this.buckets.get(bucketId);
		if (!win) {
			win = {
				windowStartMs: now,
				requests: 0,
				tokens: 0,
				localTokensToday: 0,
				localRequestsToday: 0,
				dayBucket,
			};
			this.buckets.set(bucketId, win);
		}
		if (now - win.windowStartMs >= 60_000) {
			win.windowStartMs = now;
			win.requests = 0;
			win.tokens = 0;
		}
		if (win.dayBucket !== dayBucket) {
			win.dayBucket = dayBucket;
			win.localTokensToday = 0;
			win.localRequestsToday = 0;
		}

		// 1. Reconciled + local budgets
		const totalDayTokens = caller.spentTokensToday + win.localTokensToday;
		const totalMonthTokens = caller.spentTokensMonth + win.localTokensToday;
		const totalDayReqs = caller.spentRequestsToday + win.localRequestsToday;

		if (caller.limits.dailyTokenBudget !== null && totalDayTokens >= caller.limits.dailyTokenBudget) {
			return {
				ok: false,
				status: 429,
				code: 'budget_exhausted',
				message: 'Daily token budget exhausted for this AI key.',
				headers: { 'retry-after': '60' },
			};
		}
		if (caller.limits.monthlyTokenBudget !== null && totalMonthTokens >= caller.limits.monthlyTokenBudget) {
			return {
				ok: false,
				status: 429,
				code: 'budget_exhausted',
				message: 'Monthly token budget exhausted for this AI key.',
				headers: { 'retry-after': '60' },
			};
		}
		if (caller.limits.dailyRequestBudget !== null && totalDayReqs >= caller.limits.dailyRequestBudget) {
			return {
				ok: false,
				status: 429,
				code: 'budget_exhausted',
				message: 'Daily request budget exhausted for this AI key.',
				headers: { 'retry-after': '60' },
			};
		}

		// 2. RPM / TPM / Concurrency
		const resetSec = Math.max(1, Math.ceil((win.windowStartMs + 60_000 - now) / 1000));
		const makeHeaders = (remReq: number, remTok: number): Record<string, string> => ({
			'x-ratelimit-limit-requests': String(rpmCap),
			'x-ratelimit-remaining-requests': String(Math.max(0, remReq)),
			'x-ratelimit-reset-requests': `${resetSec}s`,
			'x-ratelimit-limit-tokens': String(tpmCap),
			'x-ratelimit-remaining-tokens': String(Math.max(0, remTok)),
			'x-ratelimit-reset-tokens': `${resetSec}s`,
		});

		if (win.requests + 1 > rpmCap) {
			return {
				ok: false,
				status: 429,
				code: 'rate_limited',
				message: `Rate limit exceeded (${rpmCap} requests/min).`,
				headers: { ...makeHeaders(0, tpmCap - win.tokens), 'retry-after': String(resetSec) },
			};
		}
		const reserveTokens = Math.max(0, opts.estimatedTokens);
		if (reserveTokens > 0 && win.tokens + reserveTokens > tpmCap && win.tokens > 0) {
			return {
				ok: false,
				status: 429,
				code: 'rate_limited',
				message: `Token rate limit exceeded (${tpmCap} tokens/min).`,
				headers: { ...makeHeaders(rpmCap - win.requests, 0), 'retry-after': String(resetSec) },
			};
		}

		const curConc = this.keyInFlight.get(bucketId) ?? 0;
		if (curConc >= concCap) {
			return {
				ok: false,
				status: 429,
				code: 'rate_limited',
				message: `Concurrency limit exceeded (${concCap} in-flight requests).`,
				headers: { ...makeHeaders(rpmCap - win.requests, tpmCap - win.tokens), 'retry-after': '2' },
			};
		}

		// 3. Shared server per-org fairness cap (AI18 / AI29)
		const sharedKey = opts.sharedServerId ? `${opts.sharedServerId}:${caller.orgId}` : null;
		if (sharedKey) {
			const orgConc = this.sharedOrgInFlight.get(sharedKey) ?? 0;
			if (orgConc >= opts.sharedPerOrgLimit) {
				return {
					ok: false,
					status: 429,
					code: 'rate_limited',
					message: `Shared model per-org concurrency limit (${opts.sharedPerOrgLimit}) reached.`,
					headers: { ...makeHeaders(rpmCap - win.requests, tpmCap - win.tokens), 'retry-after': '1' },
				};
			}
			this.sharedOrgInFlight.set(sharedKey, orgConc + 1);
		}

		win.requests += 1;
		win.tokens += reserveTokens;
		win.localRequestsToday += 1;
		this.keyInFlight.set(bucketId, curConc + 1);

		let released = false;
		return {
			ok: true,
			reservation: {
				headers: makeHeaders(rpmCap - win.requests, tpmCap - win.tokens),
				release: (actualTokens: number) => {
					if (released) return;
					released = true;
					const cur = this.keyInFlight.get(bucketId) ?? 1;
					if (cur <= 1) this.keyInFlight.delete(bucketId);
					else this.keyInFlight.set(bucketId, cur - 1);

					if (sharedKey) {
						const sc = this.sharedOrgInFlight.get(sharedKey) ?? 1;
						if (sc <= 1) this.sharedOrgInFlight.delete(sharedKey);
						else this.sharedOrgInFlight.set(sharedKey, sc - 1);
					}

					// Settle reserved estimate -> real count
					const settled = Math.max(0, actualTokens);
					win.tokens = Math.max(0, win.tokens - reserveTokens + settled);
					win.localTokensToday += settled;
				},
			},
		};
	}
}
