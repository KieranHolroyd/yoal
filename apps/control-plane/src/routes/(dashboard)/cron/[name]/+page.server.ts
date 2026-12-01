import { error } from '@sveltejs/kit';
import { NotFoundError } from '@yoal/core';
import { core } from '#lib/server/core.js';
import { features } from '#lib/server/config.js';
import { cronCan } from '../_lib/choices.server.js';
import type { PageServerLoad } from './$types';

/** One cron schedule and its run history (docs/CRON.md §7). Runs refresh over the REST API. */
export const load: PageServerLoad = ({ locals, params }) => {
	const principal = locals.principal!;
	try {
		return {
			schedule: core.cron.get(principal, params.name),
			runs: core.cron.runs(principal, params.name, { limit: 100 }),
			can: cronCan(principal),
			enabled: features.CRON
		};
	} catch (cause) {
		if (cause instanceof NotFoundError) error(404, `Cron schedule "${params.name}" not found`);
		throw cause;
	}
};
