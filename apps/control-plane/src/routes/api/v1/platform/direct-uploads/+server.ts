import { directUploadsUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import type { RequestHandler } from './$types';

/**
 * Direct uploads (docs/EDGE.md, D521): which services get DNS-only hosts, so large uploads skip
 * Cloudflare's 100 MB body cap. GET for platform viewers; PATCH and POST (check and repair the
 * records now) for a platform admin signed in to the dashboard.
 */
export const GET: RequestHandler = (event) =>
	route(() => ({ directUploads: core.directUploads.view(requirePrincipal(event)) }));

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, directUploadsUpdateSchema);
		return { directUploads: await core.directUploads.update(principal, input) };
	});

export const POST: RequestHandler = (event) =>
	route(async () => ({ directUploads: await core.directUploads.refresh(requirePrincipal(event)) }));
