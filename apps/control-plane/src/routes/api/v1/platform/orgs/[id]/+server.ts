import type { RequestHandler } from './$types';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { core } from '#lib/server/orgs.js';

/** One organisation with its members, for platform admins (docs/ORGANISATIONS.md O11). */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const detail = core.orgs.platformDetail(principal, event.params.id);
		const quotas =
			detail.status === 'purged' ? null : core.ctx.quota.getConfigured(event.params.id);
		return { ...detail, quotas };
	});
