import { CoreError, ValidationError } from '@yoal/core';
import type { LogTraceResult } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import type { PageServerLoad } from './$types';

const WINDOW_MS = 12 * 3_600_000;

/**
 * The trace waterfall (docs/LOGS.md §9.3, D430). `around` (epoch ms, from the Explorer's pivot)
 * centres a ±12 h read on the line the viewer came from; without it the read is the last 24 h.
 */
export const load: PageServerLoad = async ({ locals, params, url }) => {
	const principal = locals.principal!;
	const around = Number(url.searchParams.get('around'));
	const bounds =
		Number.isFinite(around) && around > 0
			? { from: around - WINDOW_MS, to: around + WINDOW_MS }
			: {};
	let trace: LogTraceResult | null = null;
	let problem: string | null = null;
	try {
		trace = await core.logExplorer.trace(principal, { traceId: params.traceId, ...bounds });
	} catch (cause) {
		if (!(cause instanceof ValidationError) && !(cause instanceof CoreError)) throw cause;
		problem = cause.message;
	}
	return {
		traceId: params.traceId,
		trace,
		problem,
		around: Number.isFinite(around) && around > 0 ? around : null
	};
};
