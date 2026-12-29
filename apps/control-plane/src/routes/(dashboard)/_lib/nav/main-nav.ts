import ActivityIcon from '@lucide/svelte/icons/activity';
import BellIcon from '@lucide/svelte/icons/bell';
import BookOpenIcon from '@lucide/svelte/icons/book-open';
import ChartAreaIcon from '@lucide/svelte/icons/chart-area';
import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
import CircleArrowUpIcon from '@lucide/svelte/icons/circle-arrow-up';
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
 * The dashboard's main navigation (D317, D525): the one list the sidebar, the breadcrumbs, Jump to…
 * and pinned items all read.
 *
 * Four groups, each answering one question: what am I running (Apps), what does it use (Data &
 * services), how is it doing (Monitoring), and what does it run on (System). No group holds more
 * than six entries, and nothing is folded away under a name like "More". Names are everyday words;
 * the technical and former names are `keywords`, so Jump to… still finds them.
 *
 * Settings and Docs sit apart at the bottom, because they are visited least. Each System entry opens
 * the System pane (`settings/_lib/sections.ts`), which lists everything else about the install.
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
	also?: Array<{ path: string; label: string; keywords?: string[] }>;
	/** Words people search for that the label does not contain. */
	keywords?: string[];
}

export interface MainNavGroup {
	id: string;
	/** The first group is unlabelled, so Home sits on its own at the top. */
	label?: string;
	items: MainNavItem[];
}

export const MAIN_NAV: MainNavGroup[] = [
	{
		id: 'home',
		items: [
			{
				id: 'overview',
				label: 'Home',
				href: '/(dashboard)/overview',
				path: '/overview',
				icon: LayoutDashboardIcon,
				keywords: ['overview', 'dashboard']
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
				id: 'deployments',
				label: 'Deployments',
				href: '/(dashboard)/deployments',
				path: '/deployments',
				icon: RocketIcon,
				also: [{ path: '/pipelines', label: 'Pipelines' }],
				keywords: ['releases', 'rollback', 'promote', 'pipelines', 'ci', 'builds', 'runs']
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
				label: 'Scheduled jobs',
				href: '/(dashboard)/cron',
				path: '/cron',
				icon: TimerIcon,
				feature: 'cron',
				permission: 'cron:read',
				keywords: ['cron', 'schedules', 'timers']
			},
			{
				id: 'registry',
				label: 'Container images',
				href: '/(dashboard)/registry',
				path: '/registry',
				icon: PackageIcon,
				keywords: ['registry', 'docker', 'repositories', 'tags']
			},
			{
				id: 'kubernetes',
				label: 'Kubernetes',
				href: '/(dashboard)/kubernetes',
				path: '/kubernetes',
				icon: ShipWheelIcon,
				feature: 'kubernetes',
				keywords: ['k3s', 'k8s', 'clusters']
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
			},
			{
				id: 'user-pools',
				label: 'App users',
				// See `MainNavHref`: the route is real, but `resolve()` cannot infer past its union limit.
				href: '/(dashboard)/user-pools' as unknown as MainNavHref,
				path: '/user-pools',
				icon: IdCardIcon,
				permission: 'userPool:read',
				keywords: ['user pools', 'identity', 'auth', 'oidc', 'sign-in for my app', 'end users']
			}
		]
	},
	{
		id: 'monitoring',
		label: 'Monitoring',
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
				id: 'errors',
				label: 'Errors',
				href: '/(dashboard)/errors',
				path: '/errors',
				icon: CircleAlertIcon,
				keywords: ['exceptions', 'issues', 'sentry']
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
		id: 'system',
		label: 'System',
		items: [
			{
				id: 'nodes',
				label: 'Servers',
				href: '/(dashboard)/nodes',
				path: '/nodes',
				icon: ServerIcon,
				also: [
					{ path: '/capacity', label: 'Capacity', keywords: ['rebalance', 'placement'] },
					{ path: '/resources', label: 'Usage history', keywords: ['resources', 'cpu', 'memory'] },
					{ path: '/fleet', label: 'Connections', keywords: ['fleet', 'links', 'latency'] },
					{ path: '/topology', label: 'Outage impact', keywords: ['topology', 'map'] }
				],
				keywords: [
					'nodes',
					'machines',
					'fleet',
					'links',
					'topology',
					'cpu',
					'memory',
					'disk',
					'resources'
				]
			},
			{
				id: 'updates',
				label: 'Updates',
				// See `MainNavHref`. Opened nearly as often as Home, so it is a click away (D525).
				href: '/(dashboard)/settings/updates' as unknown as MainNavHref,
				path: '/settings/updates',
				icon: CircleArrowUpIcon,
				can: 'manageUpdates',
				keywords: ['upgrade', 'version', 'release', 'rollback']
			},
			{
				id: 'platform',
				label: 'System settings',
				// See `MainNavHref`.
				href: '/(dashboard)/platform' as unknown as MainNavHref,
				path: '/platform',
				icon: GaugeIcon,
				can: 'viewPlatform',
				keywords: [
					'platform',
					'platform overview',
					'install',
					'server settings',
					'operator',
					'admin'
				]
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
		keywords: ['organisation', 'account', 'preferences']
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
 * Whether a route is an entry of the main navigation. A Settings or System section that is one
 * (Servers, Updates) is already a click away, so it is not offered as a pin.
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
