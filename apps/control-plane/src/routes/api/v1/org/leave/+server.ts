import type { RequestHandler } from './$types';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { core, switchSessionTo } from '#lib/server/orgs.js';

/** Leave the active organisation (docs/ORGANISATIONS.md O6). The last owner cannot. */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const result = core.orgs.leave(requirePrincipal(event));
		await switchSessionTo(result.nextOrgId, event.request.headers);
		return result;
	});
