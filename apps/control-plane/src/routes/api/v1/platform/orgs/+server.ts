import { orgCreateSchema } from '@yoal/contracts';
import type { RequestHandler } from './$types';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { afterOrgCreated, core } from '#lib/server/orgs.js';

/**
 * Every organisation on the install, for platform admins (docs/ORGANISATIONS.md O11). Purged orgs
 * are listed as tombstones so their reserved slugs are explained. `POST` creates an org, for the
 * caller or (with `ownerEmail`) for someone else.
 */
export const GET: RequestHandler = (event) =>
	route(() => ({ orgs: core.orgs.platformList(requirePrincipal(event)) }));

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const created = core.orgs.create(principal, await readJson(event.request, orgCreateSchema));
		await afterOrgCreated(created, principal.userId, event.request.headers);
		return json(created, 201);
	});
