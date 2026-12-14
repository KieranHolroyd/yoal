import type { BlastRadiusView } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { navHints } from '../settings/_lib/hints.server.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
	const principal = locals.principal!;
	// Counts and status dots for the Platform pane, which this page opens (D317).
	const hints = navHints(principal);
	try {
		const view = core.topology.view(principal);
		const blast: Record<string, BlastRadiusView> = {};
		for (const node of view.nodes)
			blast[node.id] = core.topology.blastRadius(principal, { kind: 'node', id: node.id });
		return { hints, view, blast, denied: false };
	} catch {
		return { hints, view: null, blast: {}, denied: true };
	}
};
