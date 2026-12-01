import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** All schedules: cron schedules, jobs, function crons, pipeline schedules and backups (docs/CRON.md §1). */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { schedules: core.cron.overview(principal) };
	});
