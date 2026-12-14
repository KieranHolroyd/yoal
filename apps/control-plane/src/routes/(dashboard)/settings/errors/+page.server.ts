import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

/**
 * Server errors moved into the Errors area (D317); keep old links, bookmarks and filtered views
 * working.
 */
export const load: PageServerLoad = ({ url }) => {
	redirect(308, `/errors/platform${url.search}`);
};
