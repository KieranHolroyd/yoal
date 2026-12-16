import type { RequestHandler } from './$types';
import { buildCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, pageParams, readJson, route, methodNotAllowed } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Build history and manual build triggers for a project. */
const handler: RequestHandler = async (event) => {
	const principal = requirePrincipal(event);
	const project = core.projects.requireRow(principal, event.params.slug);

	return route(async () => {
		if (event.request.method === 'GET') {
			// `{ builds, nextCursor }`; `?cursor=` pages older (docs/API.md §Pagination, D341).
			const full = event.url.searchParams.get('log') === 'full';
			return core.builds.page(principal, project, { ...pageParams(event.url), full });
		}
		if (event.request.method === 'POST') {
			const input = await readJson(event.request, buildCreateSchema);
			return json(core.builds.enqueue(principal, project, input), 201);
		}
		return methodNotAllowed();
	});
};

export const GET = handler;
export const POST = handler;
