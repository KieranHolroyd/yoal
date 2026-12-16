import {
	AI_LIMIT_WINDOW_MS,
	aiLimitWindowSyncSchema,
	type AiLimitWindowCount,
	type AiLimitWindowSync,
	type AiLimitWindowSyncResult,
} from '@yoal/contracts';
import type { CoreContext } from '../context.ts';

/** Windows older than this are pruned on every sync (a few minutes covers clock skew and late posts). */
export const AI_LIMIT_WINDOW_KEEP_MS = 5 * AI_LIMIT_WINDOW_MS;

const DAY_MS = 86_400_000;

/** UTC day and month starts, the same periods the gateway's reconciled spend uses (AI15). */
export function aiBudgetPeriods(now: number): { dayStart: number; monthStart: number } {
	const date = new Date(now);
	return {
		dayStart: Math.floor(now / DAY_MS) * DAY_MS,
		monthStart: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
	};
}

/**
 * Shared RPM/TPM windows (docs/AI.md §7.5, D460). Each ingress gateway posts its own counts for
 * the current fixed minute; the row is replaced, not added to, because a gateway's count for a
 * window only grows by requests and settles token estimates to real counts. The answer is the sum
 * of every other gateway's row for the same window, for every bucket with traffic.
 */
export function syncAiLimitWindows(ctx: CoreContext, gatewayId: string, raw: AiLimitWindowSync): AiLimitWindowSyncResult {
	const input = aiLimitWindowSyncSchema.parse(raw);
	const windowStart = Math.floor(input.windowStart / AI_LIMIT_WINDOW_MS) * AI_LIMIT_WINDOW_MS;
	const now = ctx.now();
	const peers: Record<string, AiLimitWindowCount> = {};
	ctx.sqlite.transaction(() => {
		for (const [bucketId, count] of Object.entries(input.buckets)) {
			ctx.sqlite.run(
				`INSERT INTO ai_limit_windows (window_start, bucket_id, gateway_id, requests, tokens, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(window_start, bucket_id, gateway_id) DO UPDATE SET
				   requests = excluded.requests, tokens = excluded.tokens, updated_at = excluded.updated_at`,
				[windowStart, bucketId, gatewayId, count.requests, count.tokens, now],
			);
		}
		const cutoff = Math.floor(now / AI_LIMIT_WINDOW_MS) * AI_LIMIT_WINDOW_MS - AI_LIMIT_WINDOW_KEEP_MS;
		ctx.sqlite.run('DELETE FROM ai_limit_windows WHERE window_start < ?', [cutoff]);
		const rows = ctx.sqlite
			.query<{ bucket_id: string; requests: number; tokens: number }, [number, string]>(
				`SELECT bucket_id, SUM(requests) AS requests, SUM(tokens) AS tokens FROM ai_limit_windows
				 WHERE window_start = ? AND gateway_id != ? GROUP BY bucket_id`,
			)
			.all(windowStart, gatewayId);
		for (const row of rows) {
			if (row.requests > 0 || row.tokens > 0) peers[row.bucket_id] = { requests: row.requests, tokens: row.tokens };
		}
	})();
	return { windowStart, peers };
}

type BudgetKind = 'daily_tokens' | 'monthly_tokens' | 'daily_requests';

const BUDGET_TEXT: Record<BudgetKind, { name: string; unit: string; period: string; resets: string }> = {
	daily_tokens: { name: 'daily token budget', unit: 'tokens', period: 'today (UTC)', resets: 'at 00:00 UTC' },
	monthly_tokens: { name: 'monthly token budget', unit: 'tokens', period: 'this month (UTC)', resets: 'on the 1st (UTC)' },
	daily_requests: { name: 'daily request budget', unit: 'requests', period: 'today (UTC)', resets: 'at 00:00 UTC' },
};

/** The thresholds a notice goes out at, as a percentage of the budget. */
export const AI_BUDGET_THRESHOLDS = [80, 100] as const;

/**
 * Budget notices (docs/AI.md §7.5, D461). After usage is reconciled, a key whose spend in the
 * current UTC day or month has crossed 80% or 100% of a budget gets one `ai.budget` notification
 * per budget, period and threshold, addressed to the org members who can read AI (`ai:read`), so
 * email and push follow each person's topic preferences. Jumping straight past 100% sends only
 * the "ran out" notice. Returns the notices sent.
 */
export function notifyAiBudgets(ctx: CoreContext, keyIds: Iterable<string>, now = ctx.now()): number {
	const { dayStart, monthStart } = aiBudgetPeriods(now);
	let sent = 0;
	for (const keyId of new Set(keyIds)) {
		if (!keyId) continue;
		const limits = ctx.sqlite
			.query<
				{ org_id: string; daily_token_budget: number | null; monthly_token_budget: number | null; daily_request_budget: number | null },
				[string]
			>('SELECT org_id, daily_token_budget, monthly_token_budget, daily_request_budget FROM ai_key_limits WHERE key_id = ?')
			.get(keyId);
		if (!limits) continue;
		if (limits.daily_token_budget === null && limits.monthly_token_budget === null && limits.daily_request_budget === null) continue;
		const spend = ctx.sqlite
			.query<{ month_tokens: number | null; day_tokens: number | null; day_requests: number | null }, [number, number, string, number]>(
				`SELECT SUM(input_tokens + output_tokens) AS month_tokens,
				        SUM(CASE WHEN hour >= ? THEN input_tokens + output_tokens ELSE 0 END) AS day_tokens,
				        SUM(CASE WHEN hour >= ? THEN requests ELSE 0 END) AS day_requests
				 FROM ai_usage_hourly WHERE key_id = ? AND hour >= ?`,
			)
			.get(dayStart, dayStart, keyId, monthStart);
		const checks: Array<{ budget: BudgetKind; limit: number | null; used: number; periodStart: number }> = [
			{ budget: 'daily_tokens', limit: limits.daily_token_budget, used: spend?.day_tokens ?? 0, periodStart: dayStart },
			{ budget: 'monthly_tokens', limit: limits.monthly_token_budget, used: spend?.month_tokens ?? 0, periodStart: monthStart },
			{ budget: 'daily_requests', limit: limits.daily_request_budget, used: spend?.day_requests ?? 0, periodStart: dayStart },
		];
		let keyName: string | null | undefined;
		for (const check of checks) {
			if (check.limit === null || check.limit <= 0) continue;
			const crossed = AI_BUDGET_THRESHOLDS.filter((threshold) => check.used * 100 >= check.limit! * threshold);
			if (crossed.length === 0) continue;
			const highest = crossed[crossed.length - 1]!;
			// Record every crossed threshold; only a newly recorded highest one is announced.
			let announce = false;
			for (const threshold of crossed) {
				const inserted = ctx.sqlite.run(
					'INSERT OR IGNORE INTO ai_budget_alerts (key_id, budget, period_start, threshold, sent_at) VALUES (?, ?, ?, ?, ?)',
					[keyId, check.budget, check.periodStart, threshold, now],
				).changes;
				if (threshold === highest && inserted > 0) announce = true;
			}
			if (!announce) continue;
			if (keyName === undefined) {
				keyName =
					ctx.sqlite.query<{ name: string }, [string]>('SELECT name FROM access_keys WHERE id = ?').get(keyId)?.name ?? null;
			}
			const text = BUDGET_TEXT[check.budget];
			const label = keyName ? `AI key “${keyName}”` : `AI key ${keyId}`;
			const exhausted = highest >= 100;
			const used = Math.round(check.used).toLocaleString('en-GB');
			const limit = Math.round(check.limit).toLocaleString('en-GB');
			ctx.inbox?.notifications.publish({
				topic: 'ai.budget',
				severity: exhausted ? 'critical' : 'warning',
				title: exhausted ? `${label} ran out of its ${text.name}` : `${label} used ${highest}% of its ${text.name}`,
				body: `${used} of ${limit} ${text.unit} ${text.period}. ${
					exhausted
						? `Calls with this key get 429 budget_exhausted until the budget resets ${text.resets} or is raised.`
						: `At 100% its calls get 429 budget_exhausted until the budget resets ${text.resets}.`
				}`,
				audience: { type: 'org', orgId: limits.org_id, permission: 'ai:read' },
				orgId: limits.org_id,
				href: `/ai/usage?key=${encodeURIComponent(keyId)}`,
				subject: { kind: 'aiKey', id: keyId, ...(keyName ? { label: keyName } : {}) },
			});
			sent++;
		}
	}
	// Last month's rows are kept so a late notice cannot repeat; anything older goes.
	if (sent > 0) ctx.sqlite.run('DELETE FROM ai_budget_alerts WHERE period_start < ?', [monthStart - 31 * DAY_MS]);
	return sent;
}
