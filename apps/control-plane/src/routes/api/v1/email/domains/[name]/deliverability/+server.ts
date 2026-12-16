import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** SPF, DKIM, DMARC, PTR and MX looked up now, each pass, warn or fail with its exact fix (D417). */
export const GET: RequestHandler = (event) =>
	route(async () => ({
		deliverability: await core.email.deliverability(requirePrincipal(event), event.params.name)
	}));
