import type { RequestHandler } from './$types';
import { aiWakeRequestSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';

function nodeToken(request: Request): string {
	const header = request.headers.get('authorization') ?? '';
	if (!header.startsWith('Bearer ')) throw new Response('Unauthorized', { status: 401 });
	return header.slice(7).trim();
}

/**
 * Node-authenticated wake endpoint called by `yoal-ai-gateway` on ingress nodes when a request
 * arrives for a `stopped` (`idle.mode: stop`) AI model server (docs/AI.md AI10).
 */
export const POST: RequestHandler = async ({ request }) =>
	route(async () => {
		core.nodes.authenticate(nodeToken(request));
		const body = await readJson(request, aiWakeRequestSchema);
		return core.ai.gateway.wakeServer(body.serverId);
	});
