import type { RequestHandler } from './$types';
import { orgChannelCreateSchema, type OrgChannelCreateInput } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** The org's own notification channels (docs/ALERTS.md §10, D422); destinations are masked. */
export const GET: RequestHandler = (event) =>
	route(() => core.alerts.orgChannels.list(requirePrincipal(event)));

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = (await readJson(event.request, orgChannelCreateSchema)) as OrgChannelCreateInput;
		return json({ channel: await core.alerts.orgChannels.create(principal, input) }, 201);
	});
