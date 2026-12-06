import type { RequestHandler } from './$types';
import { aiProviderUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Single org BYOK AI provider connection (`aipc_`, docs/AI.md AI30). */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { provider: core.ai.providers.getProvider(principal, event.params.id) };
	});

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiProviderUpdateSchema);
		return { provider: core.ai.providers.updateProvider(principal, event.params.id, input) };
	});

export const DELETE: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		core.ai.providers.deleteProvider(principal, event.params.id);
		return { ok: true };
	});
