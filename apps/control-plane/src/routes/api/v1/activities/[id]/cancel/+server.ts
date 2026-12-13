import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Ask the owning service to stop the work; it checks its own permissions. */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		return json({ activity: await core.inbox.activities.cancel(principal, event.params.id) });
	});
