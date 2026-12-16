import { core } from '#lib/server/core.js';
import { safely } from '../_lib/area.server.js';
import type { PageServerLoad } from './$types';

const HOUR = 3_600_000;
const RANGES = { '24h': 24, '7d': 24 * 7, '30d': 24 * 30 } as const;
type UsageRange = keyof typeof RANGES;

/** Hourly gateway usage, totals and breakdowns by model and key (docs/AI.md §7.6, AI16). */
export const load: PageServerLoad = async ({ locals, parent, url }) => {
	const principal = locals.principal!;
	const { aiArea } = await parent();
	const raw = url.searchParams.get('range');
	const range: UsageRange = raw && raw in RANGES ? (raw as UsageRange) : '7d';
	const keyId = url.searchParams.get('key') ?? '';
	const to = Math.ceil(Date.now() / HOUR) * HOUR;
	const from = to - RANGES[range] * HOUR;
	if (!aiArea.can.read) return { range, keyId, from, to, usage: null, keys: [], budgets: null };
	const keys = safely(() => core.ai.gateway.listKeys(principal), []);
	return {
		range,
		keyId,
		from,
		to,
		usage: safely(
			() => core.ai.gateway.queryUsage(principal, { from, to, ...(keyId ? { keyId } : {}) }),
			null
		),
		keys: keys.map((key) => ({
			id: key.id,
			name: key.name,
			start: key.start,
			revoked: Boolean(key.revokedAt),
			dailyTokenBudget: key.limits.dailyTokenBudget,
			monthlyTokenBudget: key.limits.monthlyTokenBudget,
			dailyRequestBudget: key.limits.dailyRequestBudget
		})),
		// Spend against each key's budgets and a 30-day daily trend, in UTC days (D462).
		budgets: safely(() => core.ai.gateway.keyBudgetUsage(principal, { days: 30 }), null)
	};
};
