import ActivityIcon from '@lucide/svelte/icons/activity';
import BellIcon from '@lucide/svelte/icons/bell';
import BookOpenIcon from '@lucide/svelte/icons/book-open';
import ChartAreaIcon from '@lucide/svelte/icons/chart-area';
import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
import CylinderIcon from '@lucide/svelte/icons/cylinder';
import DatabaseIcon from '@lucide/svelte/icons/database';
import FolderKanbanIcon from '@lucide/svelte/icons/folder-kanban';
import GaugeIcon from '@lucide/svelte/icons/gauge';
import IdCardIcon from '@lucide/svelte/icons/id-card';
import InboxIcon from '@lucide/svelte/icons/inbox';
import LayoutDashboardIcon from '@lucide/svelte/icons/layout-dashboard';
import LogsIcon from '@lucide/svelte/icons/logs';
import MailIcon from '@lucide/svelte/icons/mail';
import PackageIcon from '@lucide/svelte/icons/package';
import RocketIcon from '@lucide/svelte/icons/rocket';
import ServerIcon from '@lucide/svelte/icons/server';
import SettingsIcon from '@lucide/svelte/icons/settings';
import ShipWheelIcon from '@lucide/svelte/icons/ship-wheel';
import SparklesIcon from '@lucide/svelte/icons/sparkles';
import TimerIcon from '@lucide/svelte/icons/timer';
import WorkflowIcon from '@lucide/svelte/icons/workflow';
import ZapIcon from '@lucide/svelte/icons/zap';
import type { LayoutData } from '../../$types';

/**
 * The dashboard's main navigation (D317): the one list the sidebar, the breadcrumbs, the command
 * palette and pinned items all read.
 *
 * Groups run from what you build, through how it ships and how it behaves, to the machines it runs
 * on. No group holds more than six entries. Settings and Docs sit apart at the bottom, because they
 * are visited least. Platform lists Nodes and the Platform overview; each opens the Platform pane
 * (`settings/_lib/sections.ts`), which lists everything else about the install, Updates and High
 * availability included. Rarely used destinations sit in the collapsed "More" group, and a person
 * pins what they open daily (D360).
 */

/**
 * Route ids `resolve()` is called with. Routes added after the union reached TypeScript's limit are
 * asserted at their entries (see `settings/_lib/sections.ts` for the same workaround).
 */
export type MainNavHref =
	| '/(dashboard)/overview'
	| '/(dashboard)/projects'
	| '/(dashboard)/functions'
	| '/(dashboard)/cron'
	| '/(dashboard)/kubernetes'
	| '/(dashboard)/databases'
	| '/(dashboard)/storage'
	| '/(dashboard)/brokers'
	| '/(dashboard)/email'
	| '/(dashboard)/ai'
	| '/(dashboard)/deployments'
	| '/(dashboard)/pipelines'
	| '/(dashboard)/registry'
	| '/(dashboard)/logs'
	| '/(dashboard)/alerts'
	| '/(dashboard)/errors'
	| '/(dashboard)/dashboards'
	| '/(dashboard)/nodes'
	| '/(dashboard)/settings'
	| '/(dashboard)/docs';

export type MainNavIcon = typeof LayoutDashboardIcon;

export interface MainNavItem {
	/** Stable id: pins and the assistant tour (`nav.<id>`) keep it across renames. */
	id: string;
	label: string;
	href: MainNavHref;
	path: string;
	icon: MainNavIcon;
	/** Hidden unless this layout feature is on. */
	feature?: keyof LayoutData['features'];
	/** Hidden unless the viewer holds this permission. */
	permission?: string;
	/** Hidden unless the viewer has this platform capability. */
	can?: keyof LayoutData['can'];
	/** Sibling pages shown as tabs of this one: the item stays active on them, and leads their breadcrumb. */
	also?: Array<{ path: string; label: string }>;
	/** Words people search for that the label does not contain. */
	keywords?: string[];
}

export interface MainNavGroup {
	id: string;
	/** The first group is unlabelled, so Overview sits on its own at the top. */
	label?: string;
	/**
	 * Drawn as one row that opens the group (D360). Its entries stay in the palette, the breadcrumbs
	 * and the resource pins as before.
	 */
	collapsible?: boolean;
	items: MainNavItem[];
}

export const MAIN_NAV: MainNavGroup[] = [
	{
		id: 'home',
		items: [
			{
				id: 'overview',
				label: 'Overview',
				href: '/(dashboard)/overview',
				path: '/overview',
				icon: LayoutDashboardIcon,
				keywords: ['home', 'dashboard']
			}
		]
	},
	{
		id: 'apps',
		label: 'Apps',
		items: [
			{
				id: 'projects',
				label: 'Projects',
				href: '/(dashboard)/projects',
				path: '/projects',
				icon: FolderKanbanIcon,
				keywords: ['sites', 'apps', 'services', 'containers', 'deploy']
			},
			{
				id: 'functions',
				label: 'Functions',
				href: '/(dashboard)/functions',
				path: '/functions',
				icon: ZapIcon,
				feature: 'functions',
				keywords: ['workers', 'serverless']
			},
			{
				id: 'cron',
				label: 'Cron',
				href: '/(dashboard)/cron',
				path: '/cron',
				icon: TimerIcon,
				feature: 'cron',
				permission: 'cron:read',
				keywords: ['schedules', 'scheduled jobs']
			}
		]
	},
	{
		id: 'data',
		label: 'Data & services',
		items: [
			{
				id: 'databases',
				label: 'Databases',
				href: '/(dashboard)/databases',
				path: '/databases',
				icon: DatabaseIcon,
				keywords: ['postgres', 'mysql', 'redis', 'sql']
			},
			{
				id: 'storage',
				label: 'Storage',
				href: '/(dashboard)/storage',
				path: '/storage',
				icon: CylinderIcon,
				keywords: ['buckets', 'objects', 's3']
			},
			{
				id: 'brokers',
				label: 'Queues',
				href: '/(dashboard)/brokers',
				path: '/brokers',
				icon: InboxIcon,
				feature: 'brokers',
				keywords: ['brokers', 'messages', 'nats', 'rabbitmq']
			},
			{
				id: 'email',
				label: 'Email',
				href: '/(dashboard)/email',
				path: '/email',
				icon: MailIcon,
				feature: 'email',
				keywords: ['mail', 'smtp', 'sending domains']
			},
			{
				id: 'ai',
				label: 'AI',
				href: '/(dashboard)/ai',
				path: '/ai',
				icon: SparklesIcon,
				feature: 'ai',
				permission: 'ai:read',
				keywords: ['models', 'inference', 'llm', 'gateway']
			}
		]
	},
	{
		id: 'delivery',
		label: 'Delivery',
		items: [
			{
				id: 'deployments',
				label: 'Deployments',
				href: '/(dashboard)/deployments',
				path: '/deployments',
				icon: RocketIcon,
				keywords: ['releases', 'rollback', 'promote']
			},
			{
				id: 'pipelines',
				label: 'Pipelines',
				href: '/(dashboard)/pipelines',
				path: '/pipelines',
				icon: WorkflowIcon,
				keywords: ['ci', 'builds', 'runs', 'jobs']
			},
			{
				id: 'registry',
				label: 'Registry',
				href: '/(dashboard)/registry',
				path: '/registry',
				icon: PackageIcon,
				keywords: ['images', 'containers', 'repositories']
			}
		]
	},
	{
		id: 'observe',
		label: 'Observe',
		items: [
			{
				id: 'logs',
				label: 'Logs',
				href: '/(dashboard)/logs',
				path: '/logs',
				icon: LogsIcon,
				permission: 'logs:read'
			},
			{
				id: 'alerts',
				label: 'Alerts',
				href: '/(dashboard)/alerts',
				path: '/alerts',
				icon: BellIcon,
				keywords: ['rules', 'silences', 'slo', 'firing']
			},
			{
				id: 'errors',
				label: 'Errors',
				href: '/(dashboard)/errors',
				path: '/errors',
				icon: CircleAlertIcon,
				keywords: ['exceptions', 'issues', 'sentry']
			},
			{
				id: 'dashboards',
				label: 'Dashboards',
				href: '/(dashboard)/dashboards',
				path: '/dashboards',
				icon: ChartAreaIcon,
				keywords: ['charts', 'metrics', 'traffic']
			},
			{
				// Views of what happened: the jobs that ran, the flow runs behind multi-step changes (D466),
				// and who did what (the audit log).
				id: 'activity',
				label: 'Activity',
				// See `MainNavHref`.
				href: '/(dashboard)/activity' as unknown as MainNavHref,
				path: '/activity',
				icon: ActivityIcon,
				also: [
					{ path: '/runs', label: 'Runs' },
					{ path: '/audit', label: 'Audit log' }
				],
				keywords: ['jobs', 'runs', 'flows', 'audit log', 'history', 'who did what']
			}
		]
	},
	{
		id: 'platform',
		label: 'Platform',
		items: [
			{
				id: 'nodes',
				label: 'Nodes',
				href: '/(dashboard)/nodes',
				path: '/nodes',
				icon: ServerIcon,
				also: [
					{ path: '/capacity', label: 'Capacity' },
					{ path: '/resources', label: 'Resources' },
					{ path: '/fleet', label: 'Capacity & links' },
					{ path: '/topology', label: 'Topology' }
				],
				keywords: ['machines', 'servers', 'fleet', 'cpu', 'memory', 'disk', 'resources']
			},
			{
				id: 'platform',
				label: 'Platform overview',
				// See `MainNavHref`.
				href: '/(dashboard)/platform' as unknown as MainNavHref,
				path: '/platform',
				icon: GaugeIcon,
				can: 'viewPlatform',
				keywords: ['platform settings', 'install', 'operator', 'admin']
			}
		]
	},
	{
		// Real destinations that most people open rarely (D360): folded away, so the daily entries fit
		// on one screen. Open while one of them is the current page; otherwise as the viewer left it.
		id: 'more',
		label: 'More',
		collapsible: true,
		items: [
			{
				id: 'kubernetes',
				label: 'Kubernetes',
				href: '/(dashboard)/kubernetes',
				path: '/kubernetes',
				icon: ShipWheelIcon,
				feature: 'kubernetes',
				keywords: ['k3s', 'k8s', 'clusters']
			},
			{
				id: 'user-pools',
				label: 'User pools',
				// See `MainNavHref`: the route is real, but `resolve()` cannot infer past its union limit.
				href: '/(dashboard)/user-pools' as unknown as MainNavHref,
				path: '/user-pools',
				icon: IdCardIcon,
				permission: 'userPool:read',
				keywords: ['identity', 'auth', 'oidc', 'sign-in for my app', 'end users']
			}
		]
	}
];

/** Pinned to the bottom of the sidebar: visited least, so they never compete with daily work. */
export const MAIN_NAV_FOOTER: MainNavItem[] = [
	{
		id: 'settings',
		label: 'Settings',
		href: '/(dashboard)/settings',
		path: '/settings',
		icon: SettingsIcon,
		keywords: ['organisation', 'account', 'members', 'preferences']
	},
	{
		id: 'docs',
		label: 'Docs',
		href: '/(dashboard)/docs',
		path: '/docs',
		icon: BookOpenIcon,
		keywords: ['help', 'documentation', 'guides']
	}
];

/** What decides which entries a person sees: the dashboard layout's data. */
export type MainNavViewer = Pick<LayoutData, 'permissions' | 'can' | 'features'>;

export function mainNavItemVisible(item: MainNavItem, viewer: MainNavViewer): boolean {
	if (item.permission && !(viewer.permissions as readonly string[]).includes(item.permission))
		return false;
	if (item.can && !viewer.can[item.can]) return false;
	return !item.feature || viewer.features[item.feature];
}

/** The groups a viewer sees, without the ones that end up empty. */
export function visibleMainNav(viewer: MainNavViewer): MainNavGroup[] {
	return MAIN_NAV.map((group) => ({
		...group,
		items: group.items.filter((item) => mainNavItemVisible(item, viewer))
	})).filter((group) => group.items.length > 0);
}

/** Every entry, groups first, then the footer. */
export function allMainNavItems(): MainNavItem[] {
	return [...MAIN_NAV.flatMap((group) => group.items), ...MAIN_NAV_FOOTER];
}

const MAIN_NAV_HREFS: ReadonlySet<string> = new Set(allMainNavItems().map((item) => item.href));

/**
 * Whether a route is an entry of the main navigation. A Settings or Platform section that is one
 * (Nodes, Platform overview) is already a click away, so it is not offered as a pin.
 */
export function inMainNav(href: string): boolean {
	return MAIN_NAV_HREFS.has(href);
}

function under(path: string, pathname: string): boolean {
	return pathname === path || pathname.startsWith(`${path}/`);
}

/** Whether a URL belongs to an entry (its own path, or a page shown as one of its tabs). */
export function mainNavItemActive(item: MainNavItem, pathname: string): boolean {
	// The "new" hub and its templates sit under Projects.
	if (item.id === 'projects' && under('/new', pathname)) return true;
	return [item.path, ...(item.also ?? []).map((tab) => tab.path)].some((path) =>
		under(path, pathname)
	);
}
