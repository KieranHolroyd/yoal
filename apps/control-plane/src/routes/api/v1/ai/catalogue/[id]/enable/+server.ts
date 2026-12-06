import type { RequestHandler } from './$types';
import { aiCatalogueEnableSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Enable a platform AI catalogue entry and record licence acceptance (platform:ai). */

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const text = await event.request.text();
		const input = text.trim()
			? aiCatalogueEnableSchema.parse(JSON.parse(text))
			: { acceptedConditions: [] };
		return json({ model: core.ai.enableCatalogueEntry(principal, event.params.id, input) }, 201);
	});
