import { orgDeleteSchema } from '@yoal/contracts';
import type { RequestHandler } from './$types';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { core } from '#lib/server/orgs.js';

/**
 * Schedule the active organisation for deletion (docs/ORGANISATIONS.md O8). It is read-only at once
 * and purged after the trash window; an owner or a platform admin can cancel until then.
 */
export const POST: RequestHandler = (event) =>
	route(async () =>
		core.orgs.requestDelete(requirePrincipal(event), await readJson(event.request, orgDeleteSchema))
	);
