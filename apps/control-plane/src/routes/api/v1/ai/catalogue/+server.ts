import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Platform AI model catalogue with licence and enabled state (docs/AI.md §5.2). */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { catalogue: core.ai.listCatalogue(principal) };
	});
