import type { RequestHandler } from './$types';
import { agentUptimeResultsSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';

function nodeToken(request: Request): string {
	const header = request.headers.get('authorization') ?? '';
	if (!header.startsWith('Bearer ')) throw new Response('Unauthorized', { status: 401 });
	return header.slice(7).trim();
}

/**
 * Uptime probes run by agents (docs/ALERTS.md §9, D424). Node-authenticated like the rest of the
 * agent protocol: `GET` lists the checks placed on the calling node, `POST` stores its results.
 */
export const GET: RequestHandler = (event) =>
	route(() => {
		const node = core.nodes.authenticate(nodeToken(event.request));
		return { checks: core.alerts.uptime.agentChecks(node.id) };
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const node = core.nodes.authenticate(nodeToken(event.request));
		const input = await readJson(event.request, agentUptimeResultsSchema);
		return core.alerts.uptime.agentResults(node.id, input);
	});
