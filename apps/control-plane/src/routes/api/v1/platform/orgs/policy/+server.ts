import * as z from 'zod';
import type { RequestHandler } from './$types';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { core } from '#lib/server/orgs.js';

/**
 * Organisation policy (docs/ORGANISATIONS.md O5): whether anyone may create an org, how many one
 * person may own, and the quota template a new org starts on.
 */
const policySchema = z
	.object({
		selfService: z.boolean().optional(),
		maxOwnedPerUser: z.number().int().min(1).max(100).optional(),
		/** `{}` clears the template; otherwise a `quotaUpdateSchema` object (checked by the quota service). */
		defaultQuotas: z.record(z.string(), z.number().int()).optional()
	})
	.strict();

function view() {
	const policies = core.policies.get();
	return {
		selfService: policies.orgSelfService,
		maxOwnedPerUser: policies.orgMaxOwnedPerUser,
		defaultQuotas: core.ctx.quota.defaultTemplate()
	};
}

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		if (!core.ctx.platformIam.allows(principal, 'platform:orgs'))
			return json({ error: 'forbidden', message: 'Platform admins only.' }, 403);
		return view();
	});

export const PUT: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		if (
			principal.credential !== 'session' ||
			!core.ctx.platformIam.allows(principal, 'platform:orgs')
		)
			return json(
				{ error: 'forbidden', message: 'A platform admin’s dashboard session is required.' },
				403
			);
		const input = await readJson(event.request, policySchema);
		const update: Record<string, unknown> = {};
		if (input.selfService !== undefined) update.orgSelfService = input.selfService;
		if (input.maxOwnedPerUser !== undefined) update.orgMaxOwnedPerUser = input.maxOwnedPerUser;
		if (Object.keys(update).length > 0) core.policies.update(principal, update);
		if (input.defaultQuotas) {
			if (!core.ctx.platformIam.allows(principal, 'platform:quotas'))
				return json(
					{ error: 'forbidden', message: 'Changing default quotas needs platform:quotas.' },
					403
				);
			core.ctx.quota.setDefaultTemplate(input.defaultQuotas);
		}
		core.ctx.audit.record({
			principal,
			action: 'org.policy',
			resource: 'platform',
			args: input,
			result: 'ok'
		});
		return view();
	});
