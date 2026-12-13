import { notificationFilters, notificationSeverities, notificationTopics } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import type { PageServerLoad } from './$types';

/** The full notification history with filters and bulk actions (docs/NOTIFICATIONS.md §3.6). */
export const load: PageServerLoad = ({ locals, url }) => {
	const principal = locals.principal!;
	const filterParam = url.searchParams.get('filter') ?? 'inbox';
	const filter = (notificationFilters as readonly string[]).includes(filterParam)
		? (filterParam as (typeof notificationFilters)[number])
		: 'inbox';
	const topicParam = url.searchParams.get('topic');
	const topic =
		topicParam && notificationTopics.some((t) => t.id === topicParam) ? topicParam : undefined;
	const severityParam = url.searchParams.get('severity');
	const severity =
		severityParam && (notificationSeverities as readonly string[]).includes(severityParam)
			? severityParam
			: undefined;
	const before = url.searchParams.get('before') ?? undefined;
	const page = core.inbox.notifications.list(principal, {
		filter,
		topic,
		severity,
		before,
		limit: 50
	});
	return {
		filters: { filter, topic: topic ?? null, severity: severity ?? null, before: before ?? null },
		notifications: page.notifications,
		unread: page.unread,
		next: page.next
	};
};
