import type { RequestHandler } from './$types';
import { emailRouteCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Addresses that receive mail (EMAIL.md §6, D538): `?domain=<name>` narrows the list. */

export const GET: RequestHandler = (event) =>
	route(() => {
		const domain = event.url.searchParams.get('domain');
		return {
			routes: core.email.inbound.listRoutes(requirePrincipal(event), domain ? { domain } : {})
		};
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, emailRouteCreateSchema);
		return json(await core.email.inbound.createRoute(principal, input), 201);
	});
