import type { RequestHandler } from './$types';
import { aiServerExposeSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * Toggle public direct access (`<server-id>.ai.<contentDomain>`) on a dedicated AI server (AI19–AI20, N5).
 * Requires `aiServer:expose` permission (step-up gated; never exposed over MCP).
 */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiServerExposeSchema);
		return { server: core.ai.setServerPublicDirect(principal, event.params.name, input) };
	});
