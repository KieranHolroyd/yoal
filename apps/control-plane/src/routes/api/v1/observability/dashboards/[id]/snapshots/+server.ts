import type { RequestHandler } from './$types';
import { dashboardSnapshotCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** A dashboard's snapshot links (D433), for its editors. Tokens are never listed. */
export const GET: RequestHandler = (event) =>
	route(() => ({
		snapshots: core.observability.snapshots.list(requirePrincipal(event), event.params.id)
	}));

/** Freeze the panels' data now; the answer carries the link, shown only this once. */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, dashboardSnapshotCreateSchema);
		return core.observability.snapshots.create(principal, event.params.id, input);
	});
