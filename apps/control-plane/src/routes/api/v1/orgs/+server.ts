import type { RequestHandler } from './$types';
import { json, readJson, route } from '#lib/server/api.js';
import { listMemberships } from '#lib/server/org-membership.js';
import { afterOrgCreated, core, creatorPrincipal } from '#lib/server/orgs.js';
import { orgCreateSchema } from '@yoal/contracts';

/**
 * The caller's organisations and whether they may create another (docs/ORGANISATIONS.md O5).
 * `POST` creates one from a dashboard session: the creator becomes owner and is switched to it,
 * unless a platform admin named `ownerEmail`, in which case that address is invited as owner.
 */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = creatorPrincipal(event.locals);
		if (!principal) return json({ error: 'unauthorized', message: 'Sign in first.' }, 401);
		return {
			orgs: listMemberships(principal.userId).map((org) => ({
				...org,
				status: core.orgs.status(org.id)
			})),
			activeOrgId: principal.orgId || null,
			allowance: core.orgs.allowance(principal)
		};
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = creatorPrincipal(event.locals);
		if (!principal) return json({ error: 'unauthorized', message: 'Sign in first.' }, 401);
		const input = await readJson(event.request, orgCreateSchema);
		const created = core.orgs.create(principal, input);
		await afterOrgCreated(created, principal.userId, event.request.headers);
		return json(created, 201);
	});
