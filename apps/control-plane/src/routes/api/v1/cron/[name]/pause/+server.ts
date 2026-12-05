import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

export const POST: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { schedule: core.cron.setEnabled(principal, event.params.name, false) };
	});
