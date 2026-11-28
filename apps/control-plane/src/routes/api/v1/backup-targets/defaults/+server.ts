import type { RequestHandler } from './$types';
import { backupTargetDefaultSetSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * Backup locations per service (D255): the org's and the platform's defaults, and where each
 * service's next backup goes. `PUT { service, target | null, platform? }` sets or clears one default.
 */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return core.backupTargets.locations(principal);
	});

export const PUT: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, backupTargetDefaultSetSchema);
		return core.backupTargets.setDefault(principal, input);
	});
