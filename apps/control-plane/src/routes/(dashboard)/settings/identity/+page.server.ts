import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

/** User pools became a main-navigation page (D317); keep old links and bookmarks working. */
export const load: PageServerLoad = ({ url }) => {
	redirect(308, `/user-pools${url.search}`);
};
