import type { RequestHandler } from './$types';
import { aiUsageBatchSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';

function nodeToken(request: Request): string {
	const header = request.headers.get('authorization') ?? '';
	if (!header.startsWith('Bearer ')) throw new Response('Unauthorized', { status: 401 });
	return header.slice(7).trim();
}

/**
 * Node-authenticated hourly AI usage batch ingest from `yoal-ai-gateway` (docs/AI.md AI16).
 */
export const POST: RequestHandler = async ({ request }) =>
	route(async () => {
		core.nodes.authenticate(nodeToken(request));
		const batch = await readJson(request, aiUsageBatchSchema);
		return { ok: true, ...core.ai.gateway.ingestUsage(batch) };
	});
