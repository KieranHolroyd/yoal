import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** The source's log for this activity, when it keeps one (the updater's log, a build log). */
export const GET: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		return json(await core.inbox.activities.log(principal, event.params.id), 200, { 'cache-control': 'no-store' });
	});
