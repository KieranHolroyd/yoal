import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Re-render and deploy the page now, even when nothing changed. */
export const POST: RequestHandler = (event) =>
	route(async () => ({
		page: await core.alerts.statusPages.republish(requirePrincipal(event), event.params.id)
	}));
