import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** What the bell loads first (docs/NOTIFICATIONS.md §6): unread count, notifications, notices, activities. */
export const GET: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		return json(await core.inbox.snapshot(principal), 200, { 'cache-control': 'no-store' });
	});
