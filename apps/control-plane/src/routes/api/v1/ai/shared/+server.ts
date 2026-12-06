import type { RequestHandler } from './$types';
import { aiSharedOrgToggleSchema, aiSharedServerCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Shared platform AI models (`yoal/*`, AI29 / N5) and per-org enablement overrides. */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { shared: core.ai.gateway.listSharedModels(principal) };
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiSharedServerCreateSchema);
		return json({ server: core.ai.createSharedServer(principal, input) }, 201);
	});

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiSharedOrgToggleSchema);
		core.ai.gateway.setSharedOrgEnabled(principal, input);
		return { ok: true };
	});
