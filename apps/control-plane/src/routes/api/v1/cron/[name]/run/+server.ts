import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Run now, whatever the schedule or pause state. Counts like a scheduled run. 202 with the run; poll `location`. */
export const POST: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const run = core.cron.run(principal, event.params.name);
		return json({ run }, 202, { location: `/api/v1/cron/runs/${run.id}` });
	});
