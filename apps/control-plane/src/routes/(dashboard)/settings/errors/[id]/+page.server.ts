import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

/**
 * A server error issue now lives under Errors (D317). Notifications sent before the move link
 * here, so the issue id and query string carry over.
 */
export const load: PageServerLoad = ({ params, url }) => {
	redirect(308, `/errors/platform/${encodeURIComponent(params.id)}${url.search}`);
};
