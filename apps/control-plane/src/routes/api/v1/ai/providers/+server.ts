import type { RequestHandler } from './$types';
import { aiProviderCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Org BYOK AI provider connections (`aipc_`, docs/AI.md AI30, Phase N3). */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { providers: core.ai.providers.listProviders(principal) };
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiProviderCreateSchema);
		return json({ provider: core.ai.providers.createProvider(principal, input) }, 201);
	});
