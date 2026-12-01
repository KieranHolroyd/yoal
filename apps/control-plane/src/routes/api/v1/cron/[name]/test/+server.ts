import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Run once, now, without counting towards quotas, failures or auto-pause. 202 with the run; poll `location`. */
export const POST: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const run = core.cron.test(principal, event.params.name);
		return json({ run }, 202, { location: `/api/v1/cron/runs/${run.id}` });
	});
