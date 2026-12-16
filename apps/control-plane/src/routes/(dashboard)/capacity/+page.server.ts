import { core } from '#lib/server/core.js';
import { navHints } from '../settings/_lib/hints.server.js';
import type { PageServerLoad } from './$types';

/**
 * Capacity (D473): read-only. Each node's and the fleet's memory, disk and CPU, the largest
 * holders and recent placement refusals. Platform viewers only.
 */
export const load: PageServerLoad = ({ locals, depends }) => {
	depends('yoal:capacity');
	const principal = locals.principal!;
	// Counts and status dots for the Platform pane, which this page opens (D317).
	const hints = navHints(principal);
	try {
		return { hints, overview: core.workloads.capacityOverview(principal), denied: false };
	} catch {
		return { hints, overview: null, denied: true };
	}
};
