import { AI_LIMIT_WINDOW_MS, type AiLimitWindowCount, type AiLimitWindowSync } from '@yoal/contracts';
import type { AuthenticatedCaller } from './auth.ts';

const DAY_MS = 86_400_000;

/** Fixed-minute window start every gateway agrees on (D460). */
export function limitWindowStart(now: number): number {
	return Math.floor(now / AI_LIMIT_WINDOW_MS) * AI_LIMIT_WINDOW_MS;
}

function monthBucketOf(now: number): number {
	const date = new Date(now);
	return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

/** This gateway's RPM/TPM counts for one bucket in the current fixed minute. */
interface RateWindow {
	windowStart: number;
	requests: number;
	tokens: number;
}

/**
 * Budget usage this gateway has seen but the reconciled spend (`spent*` in the state) may not
 * include yet. `pending` is everything since the last usage flush; a successful flush moves it to
 * `flushed`; a reload whose reconciled spend for the key changed clears `flushed`, because the
 * ledger now holds it. Without the split, local tokens were counted twice once reconciled.
 */
interface BudgetCounters {
	dayBucket: number;
	monthBucket: number;
	pending: BudgetAmounts;
	flushed: BudgetAmounts;
}

interface BudgetAmounts {
	dayTokens: number;
	monthTokens: number;
	dayRequests: number;
}

const zeroAmounts = (): BudgetAmounts => ({ dayTokens: 0, monthTokens: 0, dayRequests: 0 });

/** What a usage flush took from `pending`, so only that part moves to `flushed` when it lands. */
export type BudgetFlushMark = Map<string, BudgetAmounts & { dayBucket: number; monthBucket: number }>;

interface SpentSeen {
	spentTokensToday: number;
	spentTokensMonth: number;
	spentRequestsToday: number;
}

export interface RateLimitReservation {
	release(actualTokens: number): void;
	headers: Record<string, string>;
}

export type LimitDecision =
	| { ok: true; reservation: RateLimitReservation }
	| { ok: false; status: 429; code: 'rate_limited' | 'budget_exhausted'; message: string; headers: Record<string, string> };

export interface GatewayLimiterOptions {
	/**
	 * How long a successful sync of shared windows stays trusted (default 6 s, three 2 s syncs).
	 * Past it the limiter falls back to `limit / gatewayCount` per gateway.
	 */
	syncStaleAfterMs?: number;
}

/**
 * Per-key rate limits (RPM, TPM, concurrency), daily/monthly budgets and the per-org shared
 * server fairness guard (docs/AI.md §7.5, AI15, AI18, AI29).
 *
 * RPM and TPM use fixed one-minute windows aligned to the clock (`floor(now / 60 000)`) so every
 * gateway counts the same minute (D460). With one live gateway the full limit applies locally.
 * With more, each gateway syncs its counts through the control plane every ~2 s
 * (`LimitWindowSync`); while the last sync is fresh the full limit is enforced against this
 * gateway's counts plus the other gateways', and when it is stale or failing each gateway falls
 * back to `limit / gatewayCount` on its own counts (fail safe: never more than the limit in total).
 * Concurrency always stays per gateway at `maxConcurrency / gatewayCount`: in-flight counts change
 * far faster than a 2 s sync could follow.
 */
export class GatewayLimiter {
	private readonly windows = new Map<string, RateWindow>();
	private readonly budgets = new Map<string, BudgetCounters>();
	private readonly keyInFlight = new Map<string, number>();
	private readonly sharedOrgInFlight = new Map<string, number>();
	/** Other gateways' counts for the window they were reported for. */
	private peers: { windowStart: number; buckets: Map<string, AiLimitWindowCount> } = { windowStart: 0, buckets: new Map() };
	private lastSyncOkAt: number | null = null;
	private readonly syncStaleAfterMs: number;
	/** Reconciled spend last loaded per key, to tell when a reload brought fresh numbers. */
	private readonly spentSeen = new Map<string, SpentSeen>();
	/** UTC day and month the reconciled spend was loaded in; after a rollover it no longer applies. */
	private spentDay: number;
	private spentMonth: number;

	constructor(
		private gatewayCount = 1,
		options: GatewayLimiterOptions = {},
		now = Date.now(),
	) {
		this.syncStaleAfterMs = options.syncStaleAfterMs ?? 6_000;
		this.spentDay = Math.floor(now / DAY_MS);
		this.spentMonth = monthBucketOf(now);
	}

	get liveGateways(): number {
		return Math.max(1, this.gatewayCount);
	}

	/** A reload changed the live gateway count: keep every window and in-flight count. */
	setGatewayCount(count: number): void {
		this.gatewayCount = Math.max(1, count);
	}

	/** Whether RPM/TPM are being enforced against the whole fleet's counts right now. */
	sharedWindowsActive(now = Date.now()): boolean {
		return this.liveGateways > 1 && this.lastSyncOkAt !== null && now - this.lastSyncOkAt <= this.syncStaleAfterMs;
	}

	/**
	 * The desired state was reloaded with reconciled spend (`spent*`) per key. A key whose numbers
	 * changed has its flushed-but-unreconciled usage dropped, since the ledger now counts it. The
	 * numbers belong to the day and month they were loaded in.
	 */
	reconcileSpend(
		keys: ReadonlyArray<{ id: string; spentTokensToday: number; spentTokensMonth: number; spentRequestsToday: number }>,
		now = Date.now(),
	): void {
		this.spentDay = Math.floor(now / DAY_MS);
		this.spentMonth = monthBucketOf(now);
		const present = new Set<string>();
		for (const key of keys) {
			present.add(key.id);
			const seen = this.spentSeen.get(key.id);
			const changed =
				!seen ||
				seen.spentTokensToday !== key.spentTokensToday ||
				seen.spentTokensMonth !== key.spentTokensMonth ||
				seen.spentRequestsToday !== key.spentRequestsToday;
			if (changed) {
				this.spentSeen.set(key.id, {
					spentTokensToday: key.spentTokensToday,
					spentTokensMonth: key.spentTokensMonth,
					spentRequestsToday: key.spentRequestsToday,
				});
				const counters = this.budgets.get(key.id);
				if (counters && seen) counters.flushed = zeroAmounts();
			}
		}
		for (const id of this.spentSeen.keys()) if (!present.has(id)) this.spentSeen.delete(id);
	}

	/** Take what a usage flush is about to send out of the running counters (see `commitFlush`). */
	markFlush(): BudgetFlushMark {
		const mark: BudgetFlushMark = new Map();
		for (const [bucketId, counters] of this.budgets) {
			const p = counters.pending;
			if (p.dayTokens === 0 && p.monthTokens === 0 && p.dayRequests === 0) continue;
			mark.set(bucketId, { ...p, dayBucket: counters.dayBucket, monthBucket: counters.monthBucket });
		}
		return mark;
	}

	/** The flushed batch reached the control plane: its usage now waits for reconciliation. */
	commitFlush(mark: BudgetFlushMark): void {
		for (const [bucketId, sent] of mark) {
			const counters = this.budgets.get(bucketId);
			if (!counters) continue;
			if (counters.dayBucket === sent.dayBucket) {
				counters.pending.dayTokens = Math.max(0, counters.pending.dayTokens - sent.dayTokens);
				counters.pending.dayRequests = Math.max(0, counters.pending.dayRequests - sent.dayRequests);
				counters.flushed.dayTokens += sent.dayTokens;
				counters.flushed.dayRequests += sent.dayRequests;
			}
			if (counters.monthBucket === sent.monthBucket) {
				counters.pending.monthTokens = Math.max(0, counters.pending.monthTokens - sent.monthTokens);
				counters.flushed.monthTokens += sent.monthTokens;
			}
		}
	}

	/** This gateway's counts for the current window, for the shared-window sync. */
	localWindowCounts(now = Date.now()): AiLimitWindowSync {
		const windowStart = limitWindowStart(now);
		const buckets: Record<string, AiLimitWindowCount> = {};
		for (const [bucketId, win] of this.windows) {
			if (win.windowStart !== windowStart) {
				// Forget idle buckets once their window has passed.
				if (win.windowStart < windowStart - AI_LIMIT_WINDOW_MS && !this.keyInFlight.has(bucketId)) this.windows.delete(bucketId);
				continue;
			}
			if (win.requests > 0 || win.tokens > 0) buckets[bucketId] = { requests: win.requests, tokens: win.tokens };
		}
		return { windowStart, buckets };
	}

	/**
	 * A sync answered with the other gateways' counts for `windowStart`. A failed sync changes
	 * nothing: staleness is measured from the last success, so the limiter falls back on its own.
	 */
	applyPeerCounts(windowStart: number, peers: Record<string, AiLimitWindowCount>, now = Date.now()): void {
		this.peers = { windowStart, buckets: new Map(Object.entries(peers)) };
		this.lastSyncOkAt = now;
	}

	private window(bucketId: string, now: number): RateWindow {
		const windowStart = limitWindowStart(now);
		let win = this.windows.get(bucketId);
		if (!win) {
			win = { windowStart, requests: 0, tokens: 0 };
			this.windows.set(bucketId, win);
		} else if (win.windowStart !== windowStart) {
			win.windowStart = windowStart;
			win.requests = 0;
			win.tokens = 0;
		}
		return win;
	}

	private budget(bucketId: string, now: number): BudgetCounters {
		const dayBucket = Math.floor(now / DAY_MS);
		const monthBucket = monthBucketOf(now);
		let counters = this.budgets.get(bucketId);
		if (!counters) {
			counters = { dayBucket, monthBucket, pending: zeroAmounts(), flushed: zeroAmounts() };
			this.budgets.set(bucketId, counters);
		}
		if (counters.dayBucket !== dayBucket) {
			counters.dayBucket = dayBucket;
			counters.pending.dayTokens = counters.pending.dayRequests = 0;
			counters.flushed.dayTokens = counters.flushed.dayRequests = 0;
		}
		if (counters.monthBucket !== monthBucket) {
			counters.monthBucket = monthBucket;
			counters.pending.monthTokens = 0;
			counters.flushed.monthTokens = 0;
		}
		return counters;
	}

	/** Budget usage the reconciled spend does not include yet (for tests and diagnostics). */
	localBudgetUsage(bucketId: string, now = Date.now()): BudgetAmounts {
		const counters = this.budget(bucketId, now);
		return {
			dayTokens: counters.pending.dayTokens + counters.flushed.dayTokens,
			monthTokens: counters.pending.monthTokens + counters.flushed.monthTokens,
			dayRequests: counters.pending.dayRequests + counters.flushed.dayRequests,
		};
	}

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
		const div = this.liveGateways;
		const shared = this.sharedWindowsActive(now);
		const fullLimits = div === 1 || shared;

		const rpmCap = fullLimits ? Math.max(1, caller.limits.rpm) : Math.max(1, Math.floor(caller.limits.rpm / div));
		const tpmCap = fullLimits ? Math.max(100, caller.limits.tpm) : Math.max(100, Math.floor(caller.limits.tpm / div));
		const concCap = Math.max(1, Math.floor(caller.limits.maxConcurrency / div));

		const win = this.window(bucketId, now);
		const peer = shared && this.peers.windowStart === win.windowStart ? this.peers.buckets.get(bucketId) : undefined;
		const usedRequests = () => win.requests + (peer?.requests ?? 0);
		const usedTokens = () => win.tokens + (peer?.tokens ?? 0);

		// 1. Reconciled + local budgets. Reconciled numbers loaded on an earlier UTC day (or month)
		// describe that period, not this one.
		const counters = this.budget(bucketId, now);
		const sameDay = this.spentDay === counters.dayBucket;
		const sameMonth = this.spentMonth === counters.monthBucket;
		const totalDayTokens =
			(sameDay ? caller.spentTokensToday : 0) + counters.pending.dayTokens + counters.flushed.dayTokens;
		const totalMonthTokens =
			(sameMonth ? caller.spentTokensMonth : 0) + counters.pending.monthTokens + counters.flushed.monthTokens;
		const totalDayReqs =
			(sameDay ? caller.spentRequestsToday : 0) + counters.pending.dayRequests + counters.flushed.dayRequests;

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
		const resetSec = Math.max(1, Math.ceil((win.windowStart + AI_LIMIT_WINDOW_MS - now) / 1000));
		const makeHeaders = (remReq: number, remTok: number): Record<string, string> => ({
			'x-ratelimit-limit-requests': String(rpmCap),
			'x-ratelimit-remaining-requests': String(Math.max(0, remReq)),
			'x-ratelimit-reset-requests': `${resetSec}s`,
			'x-ratelimit-limit-tokens': String(tpmCap),
			'x-ratelimit-remaining-tokens': String(Math.max(0, remTok)),
			'x-ratelimit-reset-tokens': `${resetSec}s`,
		});

		if (usedRequests() + 1 > rpmCap) {
			return {
				ok: false,
				status: 429,
				code: 'rate_limited',
				message: `Rate limit exceeded (${rpmCap} requests/min).`,
				headers: { ...makeHeaders(0, tpmCap - usedTokens()), 'retry-after': String(resetSec) },
			};
		}
		const reserveTokens = Math.max(0, opts.estimatedTokens);
		if (reserveTokens > 0 && usedTokens() + reserveTokens > tpmCap && usedTokens() > 0) {
			return {
				ok: false,
				status: 429,
				code: 'rate_limited',
				message: `Token rate limit exceeded (${tpmCap} tokens/min).`,
				headers: { ...makeHeaders(rpmCap - usedRequests(), 0), 'retry-after': String(resetSec) },
			};
		}

		const curConc = this.keyInFlight.get(bucketId) ?? 0;
		if (curConc >= concCap) {
			return {
				ok: false,
				status: 429,
				code: 'rate_limited',
				message: `Concurrency limit exceeded (${concCap} in-flight requests).`,
				headers: { ...makeHeaders(rpmCap - usedRequests(), tpmCap - usedTokens()), 'retry-after': '2' },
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
					headers: { ...makeHeaders(rpmCap - usedRequests(), tpmCap - usedTokens()), 'retry-after': '1' },
				};
			}
			this.sharedOrgInFlight.set(sharedKey, orgConc + 1);
		}

		win.requests += 1;
		win.tokens += reserveTokens;
		counters.pending.dayRequests += 1;
		this.keyInFlight.set(bucketId, curConc + 1);
		const reservedWindow = win.windowStart;

		let released = false;
		return {
			ok: true,
			reservation: {
				headers: makeHeaders(rpmCap - usedRequests(), tpmCap - usedTokens()),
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

					// Settle reserved estimate -> real count, in the window it was reserved in.
					const settled = Math.max(0, actualTokens);
					if (win.windowStart === reservedWindow) win.tokens = Math.max(0, win.tokens - reserveTokens + settled);
					const budget = this.budget(bucketId, opts.now ?? Date.now());
					budget.pending.dayTokens += settled;
					budget.pending.monthTokens += settled;
				},
			},
		};
	}
}
