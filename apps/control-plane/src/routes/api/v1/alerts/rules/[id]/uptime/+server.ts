import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** An uptime rule's results (D423): `?hours=` of raw points (max 14 days), 90 daily bars, uptime %. */
export const GET: RequestHandler = (event) =>
	route(() => {
		const hours = Number(event.url.searchParams.get('hours') ?? 24);
		return {
			report: core.alerts.uptimeReport(
				requirePrincipal(event),
				event.params.id,
				Number.isFinite(hours) ? hours : 24
			)
		};
	});
