import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Send a test alert through one org channel → `{ delivery: { 'org:<id>': 'ok' | error } }`. */
export const POST: RequestHandler = (event) =>
	route(async () => ({
		delivery: await core.alerts.orgChannels.test(
			requirePrincipal(event),
			event.params.id,
			core.alerts.url()
		)
	}));
