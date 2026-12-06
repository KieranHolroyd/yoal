import type { RequestHandler } from './$types';
import { aiModelCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Enabled platform AI models + caller's org models (docs/AI.md §5). */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { models: core.ai.listModels(principal) };
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiModelCreateSchema);
		return json({ model: core.ai.createOrgModel(principal, input) }, 201);
	});
