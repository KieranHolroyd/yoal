import type { RequestHandler } from './$types';
import { aiUploadRuleUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Single storage-event AI upload rule (`aiur_`, docs/AI.md AI24). */

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiUploadRuleUpdateSchema);
		return { rule: core.ai.products.updateUploadRule(principal, event.params.id, input) };
	});

export const DELETE: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		core.ai.products.deleteUploadRule(principal, event.params.id);
		return { ok: true };
	});
