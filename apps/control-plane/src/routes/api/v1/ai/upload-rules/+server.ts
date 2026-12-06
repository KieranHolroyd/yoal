import type { RequestHandler } from './$types';
import { aiUploadRuleCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Storage-event AI upload rules (`aiur_`, docs/AI.md AI24, Phase N4). */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return {
			rules: core.ai.products.listUploadRules(principal),
			runs: core.ai.products.listUploadRuns(principal),
		};
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiUploadRuleCreateSchema);
		return json({ rule: core.ai.products.createUploadRule(principal, input) }, 201);
	});
