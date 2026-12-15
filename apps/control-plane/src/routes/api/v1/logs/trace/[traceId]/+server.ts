import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Epoch ms, an ISO time, or nothing. */
function time(value: string | null): number | undefined {
	if (value === null || value.trim() === '') return undefined;
	const number = Number(value);
	if (Number.isFinite(number)) return number;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * The trace view (docs/LOGS.md §9.3, D430): every record sharing a `trace_id` the caller may read,
 * plus the edge access lines of its requests, as a waterfall (`LogTraceResult`). `from`/`to`
 * (epoch ms or ISO) bound the read; the default is the 24 hours before now. `around` (epoch ms)
 * centres a ±12 h window on a line's time, which is what the Explorer's pivot passes.
 */
export const GET: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const params = event.url.searchParams;
		const around = time(params.get('around'));
		const window = 12 * 3_600_000;
		const from = time(params.get('from')) ?? (around !== undefined ? around - window : undefined);
		const to = time(params.get('to')) ?? (around !== undefined ? around + window : undefined);
		const scopes = params
			.getAll('scope')
			.map((value) => {
				const index = value.indexOf(':');
				return index > 0 ? { kind: value.slice(0, index), id: value.slice(index + 1) } : null;
			})
			.filter((scope) => scope !== null);
		return core.logExplorer.trace(principal, {
			traceId: event.params.traceId,
			...(from !== undefined ? { from } : {}),
			...(to !== undefined ? { to } : {}),
			scopes: scopes as never
		});
	});
