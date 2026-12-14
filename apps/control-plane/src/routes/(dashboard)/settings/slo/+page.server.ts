import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

/** SLOs moved into the Alerts area (D317); keep old links and bookmarks working. */
export const load: PageServerLoad = ({ url }) => {
	redirect(308, `/alerts/slo${url.search}`);
};
