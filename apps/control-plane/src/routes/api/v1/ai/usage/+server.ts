import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Hourly AI usage ledger (JSON or `?format=csv`, docs/AI.md AI16). */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const sp = event.url.searchParams;
		const fromParam = sp.get('from');
		const toParam = sp.get('to');
		const summary = core.ai.gateway.queryUsage(principal, {
			...(fromParam ? { from: Number(fromParam) } : {}),
			...(toParam ? { to: Number(toParam) } : {}),
			...(sp.get('projectId') ? { projectId: sp.get('projectId')! } : {}),
			...(sp.get('keyId') ? { keyId: sp.get('keyId')! } : {}),
			...(sp.get('route') ? { route: sp.get('route')! } : {}),
		});
		if (sp.get('format') === 'csv') {
			return new Response(core.ai.gateway.formatUsageCsv(summary), {
				status: 200,
				headers: {
					'content-type': 'text/csv; charset=utf-8',
					'content-disposition': 'attachment; filename="yoal-ai-usage.csv"',
				},
			});
		}
		return { usage: summary };
	});
