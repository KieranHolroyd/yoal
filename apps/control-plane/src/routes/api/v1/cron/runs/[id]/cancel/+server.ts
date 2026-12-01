import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** A queued run is cancelled at once; an HTTP request in flight is aborted; a node call finishes and is ignored. */
export const POST: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { run: core.cron.cancelRun(principal, event.params.id) };
	});
