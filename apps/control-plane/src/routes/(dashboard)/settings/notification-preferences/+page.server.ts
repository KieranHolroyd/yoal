import { core } from '#lib/server/core.js';
import { deliveryChannels } from '#lib/server/inbox.js';
import type { PageServerLoad } from './$types';

/**
 * Settings → Notification preferences: which topics reach which channel, quiet hours, desktop
 * alerts (docs/NOTIFICATIONS.md §3.4).
 */
export const load: PageServerLoad = ({ locals }) => {
	const principal = locals.principal!;
	return {
		preferences: core.inbox.notifications.preferences(principal.userId),
		channels: deliveryChannels(),
		hasEmail: Boolean(locals.user?.email)
	};
};
