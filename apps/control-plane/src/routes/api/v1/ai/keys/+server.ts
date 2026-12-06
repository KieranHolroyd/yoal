import type { RequestHandler } from './$types';
import { aiKeyCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** AI gateway keys (`yoal_ai_` IAM access keys with rate limits & budgets, docs/AI.md AI12). */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { keys: core.ai.gateway.listKeys(principal) };
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiKeyCreateSchema);
		return json(core.ai.gateway.createKey(principal, input), 201);
	});
