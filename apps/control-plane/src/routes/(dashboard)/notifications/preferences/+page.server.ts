import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

/**
 * Notification preferences moved to Settings → Notification preferences (D317); keep old links
 * and bookmarks working.
 */
export const load: PageServerLoad = ({ url }) => {
	redirect(308, `/settings/notification-preferences${url.search}`);
};
