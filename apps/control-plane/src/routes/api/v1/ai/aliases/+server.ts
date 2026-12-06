import type { RequestHandler } from './$types';
import { aiAliasCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Org AI routing aliases with ordered targets and fallback rules (`aia_`, docs/AI.md AI14, Phase N3). */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { aliases: core.ai.providers.listAliases(principal) };
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiAliasCreateSchema);
		return json({ alias: core.ai.providers.createAlias(principal, input) }, 201);
	});
