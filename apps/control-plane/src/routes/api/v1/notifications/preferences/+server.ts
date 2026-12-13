import type { RequestHandler } from './$types';
import { notificationTopics } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** The caller's own channel choices per topic, quiet hours and desktop setting. */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return json({
			preferences: core.inbox.notifications.preferences(principal.userId),
			topics: notificationTopics
		});
	});

export const PUT: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const body = await event.request.json().catch(() => null);
		return json({ preferences: core.inbox.notifications.setPreferences(principal, body) });
	});
