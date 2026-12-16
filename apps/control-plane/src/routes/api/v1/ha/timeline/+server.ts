import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { pageParams, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Failovers, switchovers and drills in one chronological view (HA-PLAN W15); `?cursor=` pages older. */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return core.slos.timeline(principal, pageParams(event.url, { defaultLimit: 100, maxLimit: 500 }));
	});
