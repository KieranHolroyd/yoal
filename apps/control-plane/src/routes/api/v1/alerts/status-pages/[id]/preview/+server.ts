import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** The page as it would be published now, as HTML (the dashboard shows it in a sandboxed frame). */
export const GET: RequestHandler = (event) =>
	route(
		() =>
			new Response(core.alerts.statusPages.preview(requirePrincipal(event), event.params.id), {
				headers: {
					'content-type': 'text/html; charset=utf-8',
					'content-security-policy':
						"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'",
					'cache-control': 'no-store'
				}
			})
	);
