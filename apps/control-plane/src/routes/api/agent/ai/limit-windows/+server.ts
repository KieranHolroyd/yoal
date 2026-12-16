import type { RequestHandler } from './$types';
import { aiLimitWindowSyncSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';

function nodeToken(request: Request): string {
	const header = request.headers.get('authorization') ?? '';
	if (!header.startsWith('Bearer ')) throw new Response('Unauthorized', { status: 401 });
	return header.slice(7).trim();
}

/**
 * Node-authenticated shared RPM/TPM windows from `yoal-ai-gateway` (docs/AI.md §7.5, D460): the
 * gateway posts its own counts for the current minute and gets back the other gateways' sums. The
 * gateway id is the authenticated node, not anything in the body.
 */
export const POST: RequestHandler = async ({ request }) =>
	route(async () => {
		const node = core.nodes.authenticate(nodeToken(request));
		const body = await readJson(request, aiLimitWindowSyncSchema);
		return core.ai.gateway.syncLimitWindows(node.id, body);
	});
