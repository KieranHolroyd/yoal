import { error } from '@sveltejs/kit';
import { NotFoundError } from '@yoal/core';
import { core } from '#lib/server/core.js';
import type { PageServerLoad } from './$types';

/** One job in full: steps, progress, log, and stop / notify-me (docs/NOTIFICATIONS.md §2.6). */
export const load: PageServerLoad = ({ locals, params }) => {
	try {
		const activity = core.inbox.activities.get(locals.principal!, params.id);
		return { activity, crumbLabel: activity.title };
	} catch (cause) {
		if (cause instanceof NotFoundError) error(404, 'No such activity, or it is not yours to see.');
		throw cause;
	}
};
