import type { RequestHandler } from './$types';
import { statusPageCreateSchema, type StatusPageCreateInput } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** The org's status pages (docs/ALERTS.md §12, D425) with their live component states. */
export const GET: RequestHandler = (event) =>
	route(() => ({ pages: core.alerts.statusPages.list(requirePrincipal(event)) }));

/** Creates the page and its static project (`status-<slug>`), then publishes the first release. */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = (await readJson(event.request, statusPageCreateSchema)) as StatusPageCreateInput;
		return json({ page: await core.alerts.statusPages.create(principal, input) }, 201);
	});
