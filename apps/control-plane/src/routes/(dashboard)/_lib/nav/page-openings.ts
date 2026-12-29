import { isUsagePageKey, type UsagePageKey } from '@yoal/contracts';
import { AREA_LABELS, SECTIONS, areaOf, type Section } from '../../settings/_lib/sections.js';
import { allMainNavItems, type MainNavItem } from './main-nav.js';

/**
 * Which page an address counts as (docs/USAGE-ANALYTICS.md, D527).
 *
 * Every key comes from the two menu registries' stable ids, so a page that is renamed or moved to
 * another group keeps its count, and a new menu entry without a key fails the test beside this
 * file. Only pages no menu lists are written out here. A page that belongs to none of them (Cloud
 * shell, What's new) is not counted.
 */

/** A page that has a count of its own. */
export interface CountedPage {
	key: UsagePageKey;
	/** The route it lives at, without layout groups: `/projects/[slug]`. Pages below it count as it. */
	route: string;
	label: string;
	/** What it is part of, for a label that does not stand alone: the area, or the entry it is a tab of. */
	context?: string;
	/** The menu entry it is, for deciding whether a person can see it. Neither for a page off the menus. */
	item?: MainNavItem;
	section?: Section;
}

/** Pages no menu lists: reached from a button, the bell, or a list of things. */
const OFF_MENU: CountedPage[] = [
	{ key: 'new', route: '/new', label: 'New project' },
	{ key: 'notifications', route: '/notifications', label: 'Notifications' },
	// Split out of Roles & access. The menu's own entries win once it lists them.
	{
		key: 'settings.access-requests',
		route: '/settings/access/requests',
		label: 'Access requests',
		context: AREA_LABELS.settings
	},
	{
		key: 'settings.service-accounts',
		route: '/settings/access/service-accounts',
		label: 'Service accounts',
		context: AREA_LABELS.settings
	},
	// One thing's page. Which thing it was never leaves the browser. `node` has no page yet.
	{ key: 'project', route: '/projects/[slug]', label: 'A project' },
	{ key: 'deployment', route: '/projects/[slug]/deployments/[id]', label: 'A deployment' },
	{ key: 'function', route: '/functions/[slug]', label: 'A function' },
	{ key: 'deployment', route: '/functions/[slug]/deployments/[id]', label: 'A deployment' },
	{ key: 'database', route: '/databases/[name]', label: 'A database' },
	{ key: 'storage-instance', route: '/storage/[name]', label: 'A storage instance' },
	{ key: 'broker', route: '/brokers/[name]', label: 'A queue broker' },
	{ key: 'cluster', route: '/kubernetes/[name]', label: 'A Kubernetes cluster' }
];

/**
 * Every menu entry with the key it should count under. `key` is a plain string here: whether the
 * shared list really has it is what the test checks and `COUNTED` filters on.
 */
export function menuPages(): Array<Omit<CountedPage, 'key'> & { key: string }> {
	const pages: Array<Omit<CountedPage, 'key'> & { key: string }> = [];
	const sections = new Set(SECTIONS.map((section) => section.path));
	for (const item of allMainNavItems()) {
		// A main menu entry that opens a settings page (Settings itself) is that section, not a second page.
		if (/^\/settings(\/|$)/.test(item.path) && sections.has(item.path)) continue;
		pages.push({ key: item.id, route: item.path, label: item.label, item });
		for (const tab of item.also ?? [])
			pages.push({
				key: tab.path.slice(1),
				route: tab.path,
				label: tab.label,
				context: item.label,
				item
			});
	}
	const inMenu = new Set(pages.map((page) => page.route));
	for (const section of SECTIONS)
		// Nodes and the Platform overview are in both registries; they are one page with one count.
		if (!inMenu.has(section.path))
			pages.push({
				key: `settings.${section.id}`,
				route: section.path,
				label: section.label,
				context: AREA_LABELS[areaOf(section)],
				section
			});
	return pages;
}

const COUNTED: CountedPage[] = [
	...menuPages().filter((page): page is CountedPage => isUsagePageKey(page.key)),
	...OFF_MENU
];

function covers(route: string, path: string): boolean {
	// `/settings` is one page, not everything below it (the rule in `sectionForPath`).
	return path === route || (route !== '/settings' && path.startsWith(`${route}/`));
}

/** The page a route belongs to: the most specific one, so a deployment is not its project. */
export function countedPage(routeId: string | null | undefined): CountedPage | null {
	if (!routeId) return null;
	const path = routeId.replace(/\/\([^)]+\)/g, '') || '/';
	let best: CountedPage | null = null;
	for (const page of COUNTED)
		if (covers(page.route, path) && page.route.length > (best?.route.length ?? 0)) best = page;
	return best;
}

/** Where somebody is, as far as counting goes. */
export interface Place {
	key: UsagePageKey;
	/** The page's own address, so another project is another place. Compared in the browser, never sent. */
	at: string;
}

export function placeOf(
	routeId: string | null | undefined,
	params: Record<string, string | undefined> | null | undefined
): Place | null {
	const page = countedPage(routeId);
	if (!page) return null;
	return {
		key: page.key,
		at: page.route.replace(/\[([^\]]+)\]/g, (_, name: string) =>
			encodeURIComponent(params?.[name] ?? '')
		)
	};
}

/**
 * The page to count after a navigation, or null. Staying in the same place (a tab, a filter, a page
 * below it) is not another opening, and neither is reloading the tab.
 */
export function openingAfter(
	from: Place | null,
	to: Place | null,
	navigation: { reloaded: boolean }
): UsagePageKey | null {
	if (!to || navigation.reloaded || from?.at === to.at) return null;
	return to.key;
}

/** Labels for the panel: the first page that counts under a key names it. */
export function countedLabel(key: UsagePageKey): { label: string; context?: string } {
	const page = COUNTED.find((candidate) => candidate.key === key);
	return page ? { label: page.label, context: page.context } : { label: key };
}
