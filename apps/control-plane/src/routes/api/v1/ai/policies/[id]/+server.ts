import type { RequestHandler } from './$types';
import { aiPolicyUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Single AI policy (`aip_`, docs/AI.md AI17). */

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiPolicyUpdateSchema);
		return { policy: core.ai.products.updatePolicy(principal, event.params.id, input) };
	});

export const DELETE: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		core.ai.products.deletePolicy(principal, event.params.id);
		return { ok: true };
	});
