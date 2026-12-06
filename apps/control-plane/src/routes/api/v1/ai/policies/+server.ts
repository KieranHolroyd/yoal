import type { RequestHandler } from './$types';
import { aiPolicyCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** AI moderation, logging and request-size policies (`aip_`, docs/AI.md AI17, Phase N4). */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { policies: core.ai.products.listPolicies(principal) };
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiPolicyCreateSchema);
		return json({ policy: core.ai.products.createPolicy(principal, input) }, 201);
	});
