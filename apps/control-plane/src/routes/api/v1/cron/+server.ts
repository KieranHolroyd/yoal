import type { RequestHandler } from './$types';
import * as z from 'zod';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Cron schedules (docs/CRON.md §7). Every check lives in `core.cron`. */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { schedules: core.cron.list(principal) };
	});

/** An `http` schedule that signs returns its `signingSecret` once; it can't be read again. */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, z.unknown());
		return json({ schedule: core.cron.create(principal, input) }, 201);
	});
