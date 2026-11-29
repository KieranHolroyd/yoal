import { quotaUpdateSchema } from '@yoal/contracts';
import type { RequestHandler } from './$types';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { core } from '#lib/server/orgs.js';

/** Set one organisation's quotas without being a member of it (docs/ORGANISATIONS.md O11). */
export const PUT: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		core.orgs.setQuotas(
			principal,
			event.params.id,
			await readJson(event.request, quotaUpdateSchema)
		);
		return { quotas: core.ctx.quota.getConfigured(event.params.id) };
	});
