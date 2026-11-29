import { orgTransferSchema } from '@yoal/contracts';
import type { RequestHandler } from './$types';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { core } from '#lib/server/orgs.js';

/** Make another member the owner; the caller becomes admin (docs/ORGANISATIONS.md O7). Step-up applies. */
export const POST: RequestHandler = (event) =>
	route(async () =>
		core.orgs.transfer(requirePrincipal(event), await readJson(event.request, orgTransferSchema))
	);
