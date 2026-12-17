import { loadAiFlowInsights, readRouteSources, routeChoices } from '../_lib/area.server.js';
import type { PageServerLoad } from './$types';

/** Interactive playground for every AI service task plus live data-flow and log insights (docs/AI.md §4.1). */
export const load: PageServerLoad = async ({ locals, parent }) => {
	const principal = locals.principal!;
	const { aiArea } = await parent();
	// Servers and shared models are read once and shared by the pickers and the flow insights.
	const sources = readRouteSources(principal);
	const choices = routeChoices(principal, sources);
	const insights = aiArea.can.read
		? await loadAiFlowInsights(principal, { logLimit: 20 }, sources)
		: null;
	return { choices, insights };
};
