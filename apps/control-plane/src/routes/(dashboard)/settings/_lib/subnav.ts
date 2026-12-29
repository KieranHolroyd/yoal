import { resolve } from '$app/paths';
import ServerCogIcon from '@lucide/svelte/icons/server-cog';
import SettingsIcon from '@lucide/svelte/icons/settings';
import { slot, type Subnav } from '#lib/nav/subnav.js';
import { inMainNav } from '../../_lib/nav/main-nav.js';
import NavHint, { HINTED_SECTIONS, type Hints } from './NavHint.svelte';
import RoleAccessCard from './RoleAccessCard.svelte';
import {
	AREA_GROUPS,
	AREA_LABELS,
	GROUP_LABELS,
	areaOf,
	listedSection,
	sectionForPath,
	visibleSections,
	type Section,
	type SectionArea
} from './sections.js';

/** The facts both panes read: the dashboard layout's, plus the navigation hints where loaded. */
export interface SettingsSubnavData {
	role: string;
	permissions: readonly string[];
	can: {
		manageNodes: boolean;
		viewPlatform: boolean;
		administerPlatform: boolean;
		configurePlatform: boolean;
		manageStorage: boolean;
		manageHa: boolean;
		manageUpdates: boolean;
	};
	org: { name: string };
	/** Counts and status dots; absent on a page whose load does not provide them. */
	hints?: Hints | null;
}

/** The sections of one area this person may open, in navigation order. */
export function areaSections(area: SectionArea, data: SettingsSubnavData): Section[] {
	return visibleSections({
		owner: data.can.configurePlatform,
		permissions: data.permissions,
		platform: {
			view: data.can.viewPlatform,
			administer: data.can.administerPlatform,
			storage: data.can.manageStorage,
			ha: data.can.manageHa,
			updates: data.can.manageUpdates
		}
	}).filter((entry) => areaOf(entry) === area);
}

function areaSubnav(area: SectionArea, data: SettingsSubnavData, pathname: string): Subnav {
	const allowed = areaSections(area, data);
	// Tabs are drawn on their pages; the pane lists the section they belong to.
	const sections = allowed.filter((entry) => !entry.tabOf);
	const current = sectionForPath(pathname, allowed);
	return {
		key: area,
		depth: 1,
		title: AREA_LABELS[area],
		icon: area === 'platform' ? ServerCogIcon : SettingsIcon,
		back: { href: resolve('/(dashboard)/overview'), label: 'Home' },
		active: current ? listedSection(current).id : null,
		target: `${area}.tab`,
		groups: AREA_GROUPS[area]
			.map((group) => ({
				id: group,
				label: GROUP_LABELS[group] || undefined,
				note: group === 'organisation' ? data.org.name : undefined,
				items: sections
					.filter((entry) => entry.group === group)
					.map((entry) => ({
						id: entry.id,
						label: entry.label,
						icon: entry.icon,
						href: resolve(entry.href),
						// A section can be kept in the main sidebar, unless it is an entry there already
						// (Servers, Updates); pins store the registry id only.
						pin: inMainNav(entry.href)
							? undefined
							: { id: `section:${entry.id}`, label: entry.label, href: resolve(entry.href) },
						hint:
							HINTED_SECTIONS.has(entry.id) || entry.linkOut === true
								? slot(NavHint, {
										id: entry.id,
										hints: data.hints ?? null,
										linkOut: entry.linkOut === true
									})
								: undefined
					}))
			}))
			.filter((group) => group.items.length > 0),
		footer: area === 'settings' ? slot(RoleAccessCard, { role: data.role }) : undefined
	};
}

/** Settings: you, and the organisation you are signed in to. */
export function settingsSubnav(data: SettingsSubnavData, pathname: string): Subnav {
	return areaSubnav('settings', data, pathname);
}

/** System: this Yoal install, for the people who run it. */
export function platformSubnav(data: SettingsSubnavData, pathname: string): Subnav {
	return areaSubnav('platform', data, pathname);
}
