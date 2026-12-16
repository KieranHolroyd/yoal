import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Pull request previews of a project (D400–D409): open first, closed ones kept as history. */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const project = core.projects.requireRow(principal, event.params.slug);
		const includeClosed = event.url.searchParams.get('closed') !== '0';
		return { previews: core.previews.list(principal, project, { includeClosed }) };
	});
