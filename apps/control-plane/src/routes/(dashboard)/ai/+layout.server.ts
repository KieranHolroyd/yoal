import { core } from '#lib/server/core.js';
import { areaFacts, safely } from './_lib/area.server.js';
import type { LayoutServerLoad } from './$types';

/** Facts every AI page shares (docs/AI.md §12): feature state, gateway URL, permissions, counts. */
export const load: LayoutServerLoad = ({ locals }) => {
	const principal = locals.principal!;
	const aiArea = areaFacts(principal);
	const read = aiArea.can.read;
	return {
		aiArea,
		aiNav: {
			servers: read ? safely(() => core.ai.listServers(principal).length, 0) : 0,
			keys: read
				? safely(
						() => core.ai.gateway.listKeys(principal).filter((key) => !key.revokedAt).length,
						0
					)
				: 0,
			providers: read ? safely(() => core.ai.providers.listProviders(principal).length, 0) : 0,
			aliases: read ? safely(() => core.ai.providers.listAliases(principal).length, 0) : 0
		}
	};
};
