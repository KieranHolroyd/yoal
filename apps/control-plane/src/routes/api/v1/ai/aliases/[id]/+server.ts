import type { RequestHandler } from './$types';
import { aiAliasUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Single org AI routing alias (`aia_`, docs/AI.md AI14). */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { alias: core.ai.providers.getAlias(principal, event.params.id) };
	});

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiAliasUpdateSchema);
		return { alias: core.ai.providers.updateAlias(principal, event.params.id, input) };
	});

export const DELETE: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		core.ai.providers.deleteAlias(principal, event.params.id);
		return { ok: true };
	});
