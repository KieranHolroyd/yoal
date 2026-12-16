import { activitySources } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import type { PageServerLoad } from './$types';

const STATUSES = ['all', 'active', 'finished', 'failed'] as const;

/**
 * Every job the caller can see, newest first (docs/NOTIFICATIONS.md §2.6): deploys, backups, mass
 * actions, workflows, updates. Filters are query parameters so a filtered list can be linked.
 */
export const load: PageServerLoad = ({ locals, url }) => {
	const principal = locals.principal!;
	const status = (STATUSES as readonly string[]).includes(url.searchParams.get('status') ?? '')
		? (url.searchParams.get('status') as (typeof STATUSES)[number])
		: 'all';
	const sourceParam = url.searchParams.get('source');
	const source =
		sourceParam && (activitySources as readonly string[]).includes(sourceParam)
			? sourceParam
			: undefined;
	const mine = url.searchParams.get('mine') === '1';
	// Project filter (D436): jobs whose subject is that project (builds, deploys, promotions).
	const projects = (() => {
		try {
			return core.projects
				.list(principal)
				.map((project) => ({ id: project.id, name: project.name }))
				.sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			return [];
		}
	})();
	const projectParam = url.searchParams.get('project') ?? '';
	const project = projects.some((item) => item.id === projectParam) ? projectParam : undefined;
	const before = url.searchParams.get('before') ?? undefined;
	const page = core.inbox.activities.list(principal, {
		status,
		source,
		mine: mine || undefined,
		...(project ? { subjectKind: 'project', subjectId: project } : {}),
		before,
		limit: 50
	});
	return {
		filters: {
			status,
			source: source ?? null,
			mine,
			project: project ?? null,
			before: before ?? null
		},
		projects,
		activities: page.activities,
		next: page.next,
		historyDays: core.policies.get().operationHistoryDays
	};
};
