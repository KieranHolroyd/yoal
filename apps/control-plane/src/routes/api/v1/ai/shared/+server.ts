import type { RequestHandler } from './$types';
import { aiSharedOrgToggleSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Shared platform AI models (`yoal/nsfw`, AI29) and per-org enablement overrides. */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { shared: core.ai.gateway.listSharedModels(principal) };
	});

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiSharedOrgToggleSchema);
		core.ai.gateway.setSharedOrgEnabled(principal, input);
		return { ok: true };
	});
