import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';

/**
 * A project's deploy hook (D383, docs/DECISIONS.md). The token in the path is the only credential:
 * never a cookie, so the prefix is CSRF-exempt. A git project queues a build of the hook's ref (or
 * `?ref=`); any other project redeploys what production serves. Unknown or revoked tokens are 404;
 * more than a few calls a minute are 429.
 */
export const POST: RequestHandler = async (event) =>
	route(async () => {
		const ref = event.url.searchParams.get('ref');
		const result = await core.deployRuntime.trigger(event.params.token, { ref });
		return json({ ok: true, ...result }, 202);
	});
