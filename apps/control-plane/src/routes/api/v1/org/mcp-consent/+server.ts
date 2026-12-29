import * as z from 'zod';
import { rememberMcpGrantOrg } from '@yoal/core';
import { core } from '#lib/server/core.js';
import type { RequestHandler } from './$types';
import { sqlite } from '#lib/server/db.js';
import { json, readJson, route } from '#lib/server/api.js';
import { membershipRoleIn } from '#lib/server/org-membership.js';

/**
 * Record which organisation an MCP consent is for (docs/ORGANISATIONS.md O3). The consent page
 * calls this just before it accepts, so the token the client receives resolves in that org and
 * never moves when the user joins another one. Only the signed-in user's own browser session can
 * set it, and only for an org they belong to.
 */
const bodySchema = z.object({
	clientId: z.string().trim().min(1).max(512),
	organizationId: z.string().trim().min(1).max(200)
});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const user = event.locals.user;
		if (!user || !event.locals.session)
			return json({ error: 'unauthorized', message: 'Sign in to authorise an application.' }, 401);
		const { clientId, organizationId } = await readJson(event.request, bodySchema);
		if (!membershipRoleIn(organizationId, user.id))
			return json(
				{ error: 'forbidden', message: 'You are not a member of that organisation.' },
				403
			);
		// D487: the org may block new MCP grants outright.
		if (core.authPolicy.forOrg(organizationId).mcpGrants === 'block')
			return json(
				{
					error: 'forbidden',
					message:
						'This organisation does not allow new MCP client connections. Ask an admin to change Settings → People & access → Single sign-on → Token policy.'
				},
				403
			);
		rememberMcpGrantOrg(sqlite, {
			userId: user.id,
			clientId,
			orgId: organizationId,
			now: Date.now()
		});
		return { ok: true };
	});
