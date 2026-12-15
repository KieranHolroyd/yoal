import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Clear a project's persistent git-build dependency cache on Builder nodes (D504). */
const handler: RequestHandler = async (event) => {
	const principal = requirePrincipal(event);
	const project = core.projects.requireRow(principal, event.params.slug);

	return route(async () => {
		if (event.request.method === 'DELETE') {
			return core.builds.clearCache(principal, project);
		}
		return json({ error: 'method_not_allowed' }, 405);
	});
};

export const DELETE = handler;
