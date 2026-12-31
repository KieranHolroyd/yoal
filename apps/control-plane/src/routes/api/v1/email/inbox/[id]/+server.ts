import type { RequestHandler } from './$types';
import { emailInboundUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** One received message. Reading it does not mark it read; PATCH `{ read }` does. */

export const GET: RequestHandler = (event) =>
	route(async () => ({
		message: await core.email.inbound.get(requirePrincipal(event), event.params.id)
	}));

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, emailInboundUpdateSchema);
		return { message: core.email.inbound.update(principal, event.params.id, input) };
	});

export const DELETE: RequestHandler = (event) =>
	route(async () => {
		await core.email.inbound.delete(requirePrincipal(event), event.params.id);
		return new Response(null, { status: 204 });
	});
