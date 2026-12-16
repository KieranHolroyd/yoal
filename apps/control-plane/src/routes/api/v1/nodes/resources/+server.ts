import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { parseTrafficRange } from '#lib/server/traffic-range.js';

const MINUTE_MS = 60_000;

/**
 * Server resource history (D518), platform admins. `?range=1h|24h|7d|30d` (default 1h; minute
 * buckets up to 24 h, hourly beyond) and `?node=<id>` (repeatable) to narrow it. Returns
 * `{ history }`: per-node and fleet points with CPU, memory and load averages and peaks, and disk.
 */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const range = parseTrafficRange(event.url.searchParams.get('range'), Date.now(), 0);
		const nodeIds = event.url.searchParams.getAll('node').filter(Boolean);
		return {
			range: { key: range.key, interval: range.interval, from: range.from, to: range.to },
			history: core.nodeResources.history(principal, {
				from: Date.parse(range.from),
				to: Date.parse(range.to) + MINUTE_MS,
				interval: range.interval,
				...(nodeIds.length ? { nodeIds } : {})
			})
		};
	});
