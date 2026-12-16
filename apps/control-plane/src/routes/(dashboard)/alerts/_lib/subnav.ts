import { resolve } from '$app/paths';
import BellIcon from '@lucide/svelte/icons/bell';
import BellOffIcon from '@lucide/svelte/icons/bell-off';
import BellRingIcon from '@lucide/svelte/icons/bell-ring';
import HistoryIcon from '@lucide/svelte/icons/history';
import ListChecksIcon from '@lucide/svelte/icons/list-checks';
import RadioTowerIcon from '@lucide/svelte/icons/radio-tower';
import SendIcon from '@lucide/svelte/icons/send';
import ServerCogIcon from '@lucide/svelte/icons/server-cog';
import TargetIcon from '@lucide/svelte/icons/target';
import type { Subnav, RouteUrl } from '#lib/nav/subnav.js';

export const ALERT_TABS = [
	'active',
	'rules',
	'silences',
	'history',
	'channels',
	'status',
	'system'
] as const;
export type AlertTab = (typeof ALERT_TABS)[number];
/** Channels is open to every member since org channels (D422); only System alerts is admin-only. */
export const ADMIN_ALERT_TABS = new Set<AlertTab>(['system']);

export const ALERTS_SUBNAV_KEY = 'alerts';

/** `?tab=` narrowed to a section this viewer can open. */
export function readAlertTab(value: string | null, platformAdmin: boolean): AlertTab {
	const tab = ALERT_TABS.includes(value as AlertTab) ? (value as AlertTab) : 'active';
	return ADMIN_ALERT_TABS.has(tab) && !platformAdmin ? 'active' : tab;
}

/** Who is looking at the pane: each flag adds entries to its Platform group. */
export interface AlertsViewer {
	/** May manage nodes: sees System alerts (and the platform's channels under Channels). */
	platformAdmin: boolean;
	/** A platform admin who also owns the organisation (`can.configurePlatform`): sees SLOs. */
	slos: boolean;
}

/** A page of the area that is not one of the tabs of `/alerts`. */
export type AlertsPage = 'rule' | 'slo';

/**
 * Alerts' sections. Rule pages (`/alerts/rules/…`) keep Rules lit, and SLOs (`/alerts/slo`, a page
 * of its own since D317) its own entry. Counts come from the page's own queries, through
 * `useSubnavLocal`.
 */
export function alertsSubnav(viewer: AlertsViewer, url: RouteUrl, on: AlertsPage | null): Subnav {
	const { platformAdmin } = viewer;
	const base = resolve('/(dashboard)/alerts');
	const href = (tab: AlertTab) => (tab === 'active' ? base : `${base}?tab=${tab}`);
	const platform = [
		...(platformAdmin
			? [{ id: 'system', label: 'System alerts', icon: ServerCogIcon, href: href('system') }]
			: []),
		...(viewer.slos
			? [
					{
						id: 'slo',
						label: 'SLOs',
						icon: TargetIcon,
						href: resolve('/(dashboard)/alerts/slo')
					}
				]
			: [])
	];
	return {
		key: ALERTS_SUBNAV_KEY,
		depth: 1,
		title: 'Alerts',
		icon: BellIcon,
		back: { href: resolve('/(dashboard)/overview'), label: 'Overview' },
		active:
			on === 'slo'
				? 'slo'
				: on === 'rule'
					? 'rules'
					: readAlertTab(url.searchParams.get('tab'), platformAdmin),
		target: 'alerts.tab',
		groups: [
			{
				id: 'alerts',
				items: [
					{ id: 'active', label: 'Active', icon: BellRingIcon, href: href('active') },
					{ id: 'rules', label: 'Rules', icon: ListChecksIcon, href: href('rules') },
					{ id: 'silences', label: 'Silences', icon: BellOffIcon, href: href('silences') },
					{ id: 'history', label: 'History', icon: HistoryIcon, href: href('history') },
					{ id: 'channels', label: 'Channels', icon: SendIcon, href: href('channels') },
					{ id: 'status', label: 'Status pages', icon: RadioTowerIcon, href: href('status') }
				]
			},
			...(platform.length > 0 ? [{ id: 'platform', label: 'Platform', items: platform }] : [])
		]
	};
}
