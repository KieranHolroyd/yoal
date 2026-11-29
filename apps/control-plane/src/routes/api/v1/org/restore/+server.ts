import type { RequestHandler } from './$types';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { core } from '#lib/server/orgs.js';

/** Cancel the active organisation's scheduled deletion (docs/ORGANISATIONS.md O8). */
export const POST: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return core.orgs.restore(principal, principal.orgId);
	});
