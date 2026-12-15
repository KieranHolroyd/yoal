import { resolve } from '$app/paths';
import type { Subnav, RouteUrl } from '#lib/nav/subnav.js';
import { aiSubnav } from '../ai/_lib/subnav.js';
import { alertsSubnav } from '../alerts/_lib/subnav.js';
import { brokerSubnav } from '../brokers/_lib/subnav.js';
import { databaseSubnav } from '../databases/_lib/subnav.js';
import { docsSubnav } from '../docs/_lib/subnav.js';
import { emailSubnav } from '../email/_lib/subnav.js';
import { errorsSubnav } from '../errors/_lib/subnav.js';
import { functionDeploymentSubnav, functionSubnav } from '../functions/_lib/subnav.js';
import { clusterSubnav } from '../kubernetes/_lib/subnav.js';
import { deploymentSubnav, projectSubnav } from '../projects/[slug]/_components/project-subnav.js';
import { areaForPath } from '../settings/_lib/sections.js';
import { platformSubnav, settingsSubnav } from '../settings/_lib/subnav.js';
import { storageSubnav } from '../storage/_lib/subnav.js';

/**
 * Which areas take over the sidebar, and with what. Reads only route data, so the server renders
 * the same sidebar the client hydrates. A route whose data is missing (an error page) falls back
 * to the main navigation.
 */
export function subnavFor(
	routeId: string | null,
	data: Record<string, unknown>,
	url: RouteUrl,
	/**
	 * The dashboard layout's own data: who is looking. `data` is the page's merged data, where a
	 * page may return a `can` of its own (Platform roles does, and so does a project), which says
	 * nothing about which sections of an area the viewer may open.
	 */
	layout: Record<string, unknown> = data
): Subnav | null {
	const nav = paneFor(routeId, data, url, layout);
	const org = (layout.org as { name?: string } | undefined)?.name;
	// A pane whose way back is the organisation's home names the organisation, as the breadcrumbs
	// do. "Overview" there read as a second copy of the pane's own first entry (Platform, Alerts).
	if (nav && org && nav.back.href === resolve('/(dashboard)/overview')) {
		return { ...nav, back: { ...nav.back, label: org } };
	}
	return nav;
}

function paneFor(
	routeId: string | null,
	data: Record<string, unknown>,
	url: RouteUrl,
	layout: Record<string, unknown>
): Subnav | null {
	if (!routeId) return null;
	const has = (...keys: string[]) => keys.every((key) => data[key] != null);
	// Each builder declares the slice of route data it reads; `has` checked it is there.
	const d = data as never;

	// Settings and Platform (D317): the section a URL belongs to decides the pane, not its path,
	// so Platform sections that still live under `/settings/…` open the Platform pane, and so do
	// Nodes and its tabs.
	const area = areaForPath(url.pathname);
	if (area && ['can', 'permissions', 'org', 'role'].every((key) => layout[key] != null)) {
		// The page's hints, the layout's facts.
		const facts = {
			...data,
			can: layout.can,
			permissions: layout.permissions,
			org: layout.org,
			role: layout.role
		} as never;
		return area === 'platform'
			? platformSubnav(facts, url.pathname)
			: settingsSubnav(facts, url.pathname);
	}

	if (routeId === '/(dashboard)/alerts' || routeId.startsWith('/(dashboard)/alerts/')) {
		const can = layout.can as { manageNodes?: boolean; configurePlatform?: boolean } | undefined;
		const viewer = {
			platformAdmin: can?.manageNodes === true,
			slos: can?.configurePlatform === true
		};
		if (routeId === '/(dashboard)/alerts') return alertsSubnav(viewer, url, null);
		// SLOs is a page of its own (D317); every other page below Alerts belongs to a rule.
		return alertsSubnav(viewer, url, routeId === '/(dashboard)/alerts/slo' ? 'slo' : 'rule');
	}

	if (routeId === '/(dashboard)/ai' || routeId.startsWith('/(dashboard)/ai/'))
		return has('aiNav') ? aiSubnav(d, url) : null;

	if (routeId === '/(dashboard)/email' || routeId.startsWith('/(dashboard)/email/'))
		return has('emailArea') ? emailSubnav(d, url) : null;

	if (routeId.startsWith('/(dashboard)/docs/')) return has('docsNav') ? docsSubnav(d, url) : null;

	if (routeId === '/(dashboard)/errors' || routeId.startsWith('/(dashboard)/errors/')) {
		const can = layout.can as { viewPlatform?: boolean } | undefined;
		const viewPlatform = can?.viewPlatform === true;
		if (routeId === '/(dashboard)/errors') return has('tab') ? errorsSubnav(d, viewPlatform) : null;
		// Server errors (`/errors/platform/…`, D317) load none of the Errors page's data, so the pane
		// is built from the layout's `can` alone. Anyone else gets the page's 403 and the main
		// navigation.
		return viewPlatform ? errorsSubnav(null, true) : null;
	}

	switch (routeId) {
		case '/(dashboard)/projects/[slug]':
			return has('project', 'deployments', 'builds', 'shareLinks') ? projectSubnav(d, url) : null;
		case '/(dashboard)/projects/[slug]/deployments/[id]':
			return has('project', 'deployment') ? deploymentSubnav(d, url) : null;

		case '/(dashboard)/functions/[slug]':
			return has('project', 'deployments', 'domains') ? functionSubnav(d, url) : null;
		case '/(dashboard)/functions/[slug]/deployments/[id]':
			return has('project', 'deployment') ? functionDeploymentSubnav(d, url) : null;

		case '/(dashboard)/databases/[name]':
			return has('database', 'dbCan') ? databaseSubnav(d, url, null) : null;
		case '/(dashboard)/databases/[name]/studio':
			return has('database', 'dbCan') ? databaseSubnav(d, url, 'studio') : null;
		case '/(dashboard)/databases/[name]/logs':
			return has('database', 'dbCan') ? databaseSubnav(d, url, 'logs') : null;

		case '/(dashboard)/storage/[name]':
			return has('storage') ? storageSubnav(d, url, null) : null;
		case '/(dashboard)/storage/[name]/objects':
			return has('storage') ? storageSubnav(d, url, 'objects') : null;
		case '/(dashboard)/storage/[name]/logs':
			return has('storage') ? storageSubnav(d, url, 'logs') : null;

		case '/(dashboard)/brokers/[name]':
			return has('broker') ? brokerSubnav(d, url, null) : null;
		case '/(dashboard)/brokers/[name]/logs':
			return has('broker') ? brokerSubnav(d, url, 'logs') : null;

		case '/(dashboard)/kubernetes/[name]':
			return has('cluster') ? clusterSubnav(d, url, null) : null;
		case '/(dashboard)/kubernetes/[name]/logs':
			return has('cluster') ? clusterSubnav(d, url, 'logs') : null;
	}
	return null;
}
