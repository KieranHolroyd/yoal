import { isUsagePageKey } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import type { RequestHandler } from './$types';

/**
 * Count one opening of a dashboard page (D527), sent by `_lib/nav/count-openings.ts`.
 *
 * The body is a key from a fixed list and nothing else is read from the request: who sent it only
 * decides whether it counts, so scripts and API keys do not. A standby never gets here, because
 * hooks refuse every write that is not on the confirmed primary.
 */
export const POST: RequestHandler = async ({ locals, request }) => {
	if (!locals.session || locals.principal?.kind !== 'user')
		return Response.json({ message: 'Unauthorized' }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { page?: unknown } | null;
	if (!isUsagePageKey(body?.page))
		return Response.json({ message: 'Unknown page.' }, { status: 400 });
	core.pageOpenings.record(body.page);
	return new Response(null, { status: 204 });
};
