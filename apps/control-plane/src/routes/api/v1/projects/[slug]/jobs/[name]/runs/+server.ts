import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { pageParams, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * One job's runs, newest first (`?limit=`, up to 200; the newest 100 finished runs are kept).
 * `?cursor=` takes the previous page's `nextCursor`.
 */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const project = core.projects.requireRow(principal, event.params.slug);
		return core.jobs.runsPage(principal, project, { job: event.params.name, ...pageParams(event.url) });
	});
