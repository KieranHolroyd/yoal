import type { RequestHandler } from './$types';
import { inboxLimits } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** One activity; `?wait=<seconds>` (≤ 25) holds until it finishes. */
export const GET: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const wait = Math.min(Math.max(Number(event.url.searchParams.get('wait') ?? 0) || 0, 0), inboxLimits.waitSecondsMax);
		const activity = wait > 0
			? await core.inbox.activities.wait(principal, event.params.id, wait, event.request.signal)
			: core.inbox.activities.get(principal, event.params.id);
		return json({ activity });
	});
