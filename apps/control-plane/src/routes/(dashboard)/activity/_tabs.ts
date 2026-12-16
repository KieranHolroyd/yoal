import type { PageTab } from '../_lib/PageTabs.svelte';

/**
 * The views of what happened, as tabs under one sidebar entry (Activity, D317): the jobs that ran,
 * the durable multi-step changes behind some of them (Runs, D466), and who did what. Each stays its
 * own page and URL.
 *
 * Anyone signed in may open Jobs and Runs, which list only what that person can see. The audit log's
 * load requires `project:read` on the organisation (`core.audit.page`), so the tab is offered only
 * to someone who holds it; with one tab left, the strip is not drawn.
 */
export function activityTabs(permissions: readonly string[]): PageTab[] {
	const tabs: PageTab[] = [
		{ label: 'Jobs', route: '/(dashboard)/activity', path: '/activity' },
		{ label: 'Runs', route: '/(dashboard)/runs', path: '/runs' }
	];
	if (permissions.includes('project:read'))
		tabs.push({ label: 'Audit log', route: '/(dashboard)/audit', path: '/audit' });
	return tabs;
}
