import type { RequestHandler } from './$types';
import { cronRunStatuses, type CronRunStatus } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Newest first. `?limit` (≤ 200) and `?status`. */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const status = event.url.searchParams.get('status');
		const limit = Number(event.url.searchParams.get('limit') ?? '') || undefined;
		return {
			runs: core.cron.runs(principal, event.params.name, {
				limit,
				...(status && (cronRunStatuses as readonly string[]).includes(status) ? { status: status as CronRunStatus } : {}),
			}),
		};
	});
