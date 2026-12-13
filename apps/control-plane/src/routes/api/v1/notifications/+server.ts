import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** `?filter=inbox|unread|archived|all&topic&severity&before&limit` → `{ notifications, unread, next }`. */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return json(
			core.inbox.notifications.list(principal, Object.fromEntries(event.url.searchParams))
		);
	});
