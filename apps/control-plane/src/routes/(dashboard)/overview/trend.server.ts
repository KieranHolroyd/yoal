import type { Principal } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { trendOf, type ResourceTrend } from '../_lib/resources/history.js';
import type { ResourceSummary } from './resources.js';

const MINUTE_MS = 60_000;

/**
 * The last hour of fleet history (D518) as one value a minute, for the sparklines under the
 * overview's resource figures. Null when the history cannot be read; the figures still show.
 */
export function lastHourTrend(
	principal: Principal,
	summary: ResourceSummary,
	now = Date.now()
): ResourceTrend | null {
	try {
		const to = Math.floor(now / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
		const history = core.nodeResources.history(principal, {
			from: to - 60 * MINUTE_MS,
			to,
			interval: '1m'
		});
		if (history.fleet.length < 2) return null;
		return trendOf(history, summary.fleet.cpus);
	} catch {
		return null;
	}
}
