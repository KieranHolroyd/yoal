import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Revoke a snapshot link (D433): it answers 410 from now on. */
export const DELETE: RequestHandler = (event) =>
	route(() => ({
		snapshot: core.observability.snapshots.revoke(
			requirePrincipal(event),
			event.params.id,
			event.params.snapshotId
		)
	}));
