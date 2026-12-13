import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** "Notify me when done". */
export const POST: RequestHandler = (event) =>
	route(() => json({ activity: core.inbox.activities.follow(requirePrincipal(event), event.params.id) }));

export const DELETE: RequestHandler = (event) =>
	route(() => json({ activity: core.inbox.activities.unfollow(requirePrincipal(event), event.params.id) }));
