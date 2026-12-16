import type { RequestHandler } from './$types';
import { orgChannelUpdateSchema, type OrgChannelUpdateInput } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Rename, enable/disable or change one org channel; a config without its secret keeps the stored one. */
export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = (await readJson(event.request, orgChannelUpdateSchema)) as OrgChannelUpdateInput;
		return { channel: await core.alerts.orgChannels.update(principal, event.params.id, input) };
	});

export const DELETE: RequestHandler = (event) =>
	route(() => {
		core.alerts.orgChannels.delete(requirePrincipal(event), event.params.id);
		return { ok: true };
	});
