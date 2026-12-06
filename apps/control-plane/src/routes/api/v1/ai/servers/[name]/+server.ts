import type { RequestHandler } from './$types';
import { aiServerUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

const truthy = (value: string | null) => value === '1' || value === 'true';

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const includeDeleted = truthy(event.url.searchParams.get('includeDeleted'));
		return { server: core.ai.getServer(principal, event.params.name, { includeDeleted }) };
	});

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiServerUpdateSchema);
		return { server: core.ai.updateServer(principal, event.params.name, input) };
	});

export const DELETE: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const purge = truthy(event.url.searchParams.get('purge'));
		core.ai.deleteServer(principal, event.params.name, { purge });
		return { ok: true };
	});
