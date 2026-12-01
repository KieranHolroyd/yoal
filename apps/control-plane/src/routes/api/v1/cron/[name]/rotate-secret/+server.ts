import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** A new signing secret for an `http` schedule that signs, returned once as `signingSecret`. */
export const POST: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { schedule: core.cron.rotateSecret(principal, event.params.name) };
	});
