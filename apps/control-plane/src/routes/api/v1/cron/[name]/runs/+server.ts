import type { RequestHandler } from './$types';
import { cronRunStatuses, type CronRunStatus } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { pageParams, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Newest first. `?limit` (≤ 200), `?status` and `?cursor` (the previous page's `nextCursor`). */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const status = event.url.searchParams.get('status');
		return core.cron.runsPage(principal, event.params.name, {
			...pageParams(event.url),
			...(status && (cronRunStatuses as readonly string[]).includes(status) ? { status: status as CronRunStatus } : {}),
		});
	});
