import { error, redirect } from '@sveltejs/kit';
import { NotFoundError } from '@yoal/core';
import { core } from '#lib/server/core.js';
import { cronCan, cronChoices } from '../../_lib/choices.server.js';
import type { PageServerLoad } from './$types';

/** Edit a cron schedule. Only changed fields are sent to `PATCH /api/v1/cron/:name`. */
export const load: PageServerLoad = ({ locals, params }) => {
	const principal = locals.principal!;
	if (!cronCan(principal).update) redirect(303, `/cron/${encodeURIComponent(params.name)}`);
	try {
		return {
			schedule: core.cron.get(principal, params.name),
			choices: cronChoices(principal),
			crumbLabel: 'Edit'
		};
	} catch (cause) {
		if (cause instanceof NotFoundError) error(404, `Cron schedule "${params.name}" not found`);
		throw cause;
	}
};
