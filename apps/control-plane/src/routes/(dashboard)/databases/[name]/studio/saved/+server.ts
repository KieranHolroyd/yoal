import type { RequestHandler } from './$types';
import * as z from 'zod';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * Saved studio queries (D412): the signed-in person's own, per database. `GET` lists, `POST`
 * saves (the same name replaces), `DELETE ?id=` removes one.
 */

export const GET: RequestHandler = (event) =>
	route(() => core.databaseStudio.listSaved(requirePrincipal(event), event.params.name));

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const body = await readJson(event.request, z.unknown());
		return core.databaseStudio.saveQuery(principal, event.params.name, body);
	});

export const DELETE: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const id = event.url.searchParams.get('id') ?? '';
		core.databaseStudio.deleteSaved(principal, event.params.name, id);
		return { ok: true };
	});
