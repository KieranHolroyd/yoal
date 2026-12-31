import type { RequestHandler } from './$types';
import { emailRouteUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** One receiving address. Deleting it keeps the messages it already received. */

export const GET: RequestHandler = (event) =>
	route(() => ({
		route: core.email.inbound.getRoute(requirePrincipal(event), event.params.id)
	}));

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, emailRouteUpdateSchema);
		return core.email.inbound.updateRoute(principal, event.params.id, input);
	});

export const DELETE: RequestHandler = (event) =>
	route(() => {
		core.email.inbound.deleteRoute(requirePrincipal(event), event.params.id);
		return new Response(null, { status: 204 });
	});
