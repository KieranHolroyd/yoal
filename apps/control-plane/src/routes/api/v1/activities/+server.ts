import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * Every tracked job the caller can see (docs/NOTIFICATIONS.md §2):
 * `?status=active|finished|failed|all&source&kind&subjectKind&subjectId&mine&before&limit`.
 */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return json(core.inbox.activities.list(principal, Object.fromEntries(event.url.searchParams)));
	});
