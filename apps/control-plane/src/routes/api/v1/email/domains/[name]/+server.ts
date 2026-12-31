import type { RequestHandler } from './$types';
import { emailDomainUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * One email domain. PATCH turns sending and receiving on or off (`replaceMx` confirms taking over a
 * domain another provider receives for). DELETE removes it, its addresses, its received mail and the
 * records Yoal created in Cloudflare at once.
 */

export const GET: RequestHandler = (event) =>
	route(() => ({ domain: core.email.getDomain(requirePrincipal(event), event.params.name) }));

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, emailDomainUpdateSchema);
		return { domain: await core.email.updateDomain(principal, event.params.name, input) };
	});

export const DELETE: RequestHandler = (event) =>
	route(async () => {
		await core.email.deleteDomain(requirePrincipal(event), event.params.name);
		return new Response(null, { status: 204 });
	});
