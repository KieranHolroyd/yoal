import type { RequestHandler } from './$types';
import { generateOpenApiDocument } from '@yoal/contracts';
import { core } from '#lib/server/core.js';

/**
 * The REST API's OpenAPI 3.1 document (docs/API.md §OpenAPI, D342), generated from the route
 * registry in `@yoal/contracts`. Public: it describes the API, not anyone's data. Built once per
 * process; `servers` points at this control plane's own `/api/v1`.
 */
let cached: string | null = null;

export const GET: RequestHandler = () => {
	if (!cached) {
		const document = generateOpenApiDocument();
		document.servers = [{ url: `${core.ctx.config.platformOrigin}/api/v1`, description: 'This control plane' }];
		cached = JSON.stringify(document);
	}
	return new Response(cached, {
		headers: {
			'content-type': 'application/json; charset=utf-8',
			'cache-control': 'public, max-age=300',
			'access-control-allow-origin': '*',
		},
	});
};
