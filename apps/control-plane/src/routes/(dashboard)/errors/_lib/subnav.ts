import { resolve } from '$app/paths';
import BugIcon from '@lucide/svelte/icons/bug';
import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
import CrosshairIcon from '@lucide/svelte/icons/crosshair';
import RocketIcon from '@lucide/svelte/icons/rocket';
import ServerCrashIcon from '@lucide/svelte/icons/server-crash';
import type { Subnav } from '#lib/nav/subnav.js';

export const ERROR_TABS = ['issues', 'targets', 'setup'] as const;
export type ErrorsTab = (typeof ERROR_TABS)[number];

/**
 * `?tab=` narrowed to a section. With no tab, an organization without targets lands on Setup and
 * everyone else on Issues.
 */
export function readErrorsTab(value: string | null, targetCount: number | null): ErrorsTab {
	if (ERROR_TABS.includes(value as ErrorsTab)) return value as ErrorsTab;
	return targetCount === 0 ? 'setup' : 'issues';
}

interface ErrorsNavData {
	tab: ErrorsTab;
	service: {
		targets: Array<{ lastSeenAt: number | null }>;
		summary: { unresolved: number };
	} | null;
}

/** The pane entry for the control plane's own errors (`/errors/platform`, D317). */
export const SERVER_ERRORS_ITEM = 'server-errors';

/**
 * Errors' sections, with the unresolved and target counts and a "listening" dot on Setup. Viewers
 * with platform view rights also get the control plane's own errors, under Platform.
 *
 * `data` is null on those platform pages: they load none of the organisation's error data, so the
 * pane shows there without counts and keeps Server errors lit.
 */
export function errorsSubnav(data: ErrorsNavData | null, viewPlatform: boolean): Subnav {
	const base = resolve('/(dashboard)/errors');
	const service = data?.service ?? null;
	const targets = service?.targets ?? [];
	const waiting = service !== null && !targets.some((target) => target.lastSeenAt !== null);
	return {
		key: 'errors',
		depth: 1,
		title: 'Errors',
		icon: CircleAlertIcon,
		back: { href: resolve('/(dashboard)/overview'), label: 'Overview' },
		active: data ? data.tab : SERVER_ERRORS_ITEM,
		target: 'errors.tab',
		groups: [
			{
				id: 'errors',
				items: [
					{
						id: 'issues',
						label: 'Issues',
						icon: BugIcon,
						href: `${base}?tab=issues`,
						...(service && service.summary.unresolved > 0
							? { count: service.summary.unresolved }
							: {})
					},
					{
						id: 'targets',
						label: 'Targets',
						icon: CrosshairIcon,
						href: `${base}?tab=targets`,
						...(targets.length > 0 ? { count: targets.length } : {})
					},
					{
						id: 'setup',
						label: 'Setup',
						icon: RocketIcon,
						href: `${base}?tab=setup`,
						...(waiting ? { live: 'Waiting for the first event' } : {})
					}
				]
			},
			...(viewPlatform
				? [
						{
							id: 'platform',
							label: 'Platform',
							items: [
								{
									id: SERVER_ERRORS_ITEM,
									label: 'Server errors',
									icon: ServerCrashIcon,
									href: resolve('/(dashboard)/errors/platform')
								}
							]
						}
					]
				: [])
		]
	};
}
