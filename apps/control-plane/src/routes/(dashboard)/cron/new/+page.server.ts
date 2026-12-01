import { redirect } from '@sveltejs/kit';
import { features } from '#lib/server/config.js';
import { cronCan, cronChoices } from '../_lib/choices.server.js';
import type { PageServerLoad } from './$types';

/** A new cron schedule (docs/CRON.md §3). The form posts to `/api/v1/cron`. */
export const load: PageServerLoad = ({ locals }) => {
	const principal = locals.principal!;
	if (!features.CRON || !cronCan(principal).create) redirect(303, '/cron');
	return { choices: cronChoices(principal) };
};
