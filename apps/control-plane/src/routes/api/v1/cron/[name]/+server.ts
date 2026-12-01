import type { RequestHandler } from './$types';
import * as z from 'zod';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { schedule: core.cron.get(principal, event.params.name) };
	});

/**
 * Change the schedule, zone, target, timeout, retries, policies, run-as or `enabled`. Leaving a
 * target's `headers` out keeps the stored values; `{}` removes them.
 */
export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, z.unknown());
		return { schedule: core.cron.update(principal, event.params.name, input) };
	});

/** Delete the schedule and its run history; an HTTP run in flight is aborted. */
export const DELETE: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return core.cron.remove(principal, event.params.name);
	});
