import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { readBody } from '../../../_lib/request';

/**
 * Pin a saved log query to a dashboard (D431). Body: `{ dashboard?: id | title, dashboardTitle?,
 * title? }`; without `dashboard` a new dashboard is made with the query's time range. Answers
 * `{ dashboard, added }`.
 */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const body = ((await readBody(event.request)) ?? {}) as Record<string, unknown>;
		const text = (key: string) =>
			typeof body[key] === 'string' ? (body[key] as string) : undefined;
		return core.observability.pinSavedQuery(principal, event.params.id, {
			dashboard: text('dashboard') ?? null,
			dashboardTitle: text('dashboardTitle'),
			title: text('title')
		});
	});
