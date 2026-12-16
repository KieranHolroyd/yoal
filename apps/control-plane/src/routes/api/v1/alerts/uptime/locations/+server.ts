import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Where an uptime check can probe from: the control plane and nodes that run uptime probes (D424). */
export const GET: RequestHandler = (event) =>
	route(() => ({ locations: core.alerts.uptimeLocations(requirePrincipal(event)) }));
