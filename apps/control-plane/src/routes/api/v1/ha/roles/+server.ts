import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * The HA role map (D444): per node its control-plane role and the database primaries and replicas
 * it holds, the arbiter, and which nodes changed role in the last failover. Reads only.
 */
export const GET: RequestHandler = (event) =>
	route(() => core.haRoles.view(requirePrincipal(event)));
