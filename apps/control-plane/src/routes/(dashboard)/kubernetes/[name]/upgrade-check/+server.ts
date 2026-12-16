import { json, route } from '#lib/server/api.js';
import { core } from '#lib/server/core.js';
import { requirePrincipal } from '#lib/server/principal.js';
import type { RequestHandler } from './$types';

/**
 * Before the upgrade dialog confirms: objects still using an API the next minor removes (D471).
 * Read-only; the upgrade itself goes through the page's `?/upgrade` action.
 */
export const GET: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const check = await core.kubernetes.upgradeCheck(principal, event.params.name, event.url.searchParams.get('version') ?? '');
		return json(check, 200, { 'cache-control': 'no-store' });
	});
