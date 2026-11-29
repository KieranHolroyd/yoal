import * as z from 'zod';
import type { RequestHandler } from './$types';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { core } from '#lib/server/orgs.js';

/**
 * Platform actions on one organisation (docs/ORGANISATIONS.md O8–O11): `suspend` (with a reason),
 * `unsuspend`, `restore` (cancel a scheduled deletion), `purge` (purge a deleting org now) and
 * `finish` (stop waiting for nodes in a started purge).
 * Each needs a platform admin's own dashboard session.
 */
const reasonSchema = z.object({ reason: z.string() }).passthrough();

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const orgId = event.params.id;
		switch (event.params.action) {
			case 'suspend':
				return core.orgs.suspend(principal, orgId, await readJson(event.request, reasonSchema));
			case 'unsuspend':
				return core.orgs.unsuspend(principal, orgId);
			case 'restore':
				return core.orgs.restore(principal, orgId);
			case 'purge':
				return core.orgs.purgeNow(principal, orgId);
			case 'finish':
				// Stop waiting for nodes that never confirmed; what they hold is listed as abandoned.
				return core.orgs.purgeNow(principal, orgId, { finish: true });
			default:
				return json(
					{ error: 'not_found', message: `Unknown action "${event.params.action}".` },
					404
				);
		}
	});
