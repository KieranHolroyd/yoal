import type { RequestHandler } from './$types';
import { statusPageUpdateSchema, type StatusPageUpdateInput } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

export const GET: RequestHandler = (event) =>
	route(() => ({ page: core.alerts.statusPages.get(requirePrincipal(event), event.params.id) }));

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = (await readJson(event.request, statusPageUpdateSchema)) as StatusPageUpdateInput;
		return { page: await core.alerts.statusPages.update(principal, event.params.id, input) };
	});

/** Deletes the page; its static project (and any custom domain on it) stays until deleted. */
export const DELETE: RequestHandler = (event) =>
	route(() => {
		core.alerts.statusPages.delete(requirePrincipal(event), event.params.id);
		return { ok: true };
	});
