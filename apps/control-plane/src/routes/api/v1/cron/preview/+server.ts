import type { RequestHandler } from './$types';
import * as z from 'zod';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** `{ schedule, timezone?, count? }` → the next fire times, in UTC and the zone's wall clock. */
export const POST: RequestHandler = (event) =>
	route(async () => {
		requirePrincipal(event);
		const input = await readJson(event.request, z.unknown());
		return { preview: core.cron.preview(input) };
	});
