import ActivityIcon from '@lucide/svelte/icons/activity';
import BellIcon from '@lucide/svelte/icons/bell';
import BellRingIcon from '@lucide/svelte/icons/bell-ring';
import Building2Icon from '@lucide/svelte/icons/building-2';
import ChartColumnIcon from '@lucide/svelte/icons/chart-column';
import ChartLineIcon from '@lucide/svelte/icons/chart-line';
import ClipboardCheckIcon from '@lucide/svelte/icons/clipboard-check';
import BotIcon from '@lucide/svelte/icons/bot';
import ClockIcon from '@lucide/svelte/icons/clock';
import CircleArrowUpIcon from '@lucide/svelte/icons/circle-arrow-up';
import DatabaseBackupIcon from '@lucide/svelte/icons/database-backup';
import FileDownIcon from '@lucide/svelte/icons/file-down';
import FingerprintIcon from '@lucide/svelte/icons/fingerprint';
import FolderTreeIcon from '@lucide/svelte/icons/folder-tree';
import GaugeIcon from '@lucide/svelte/icons/gauge';
import GitBranchIcon from '@lucide/svelte/icons/git-branch';
import GitMergeIcon from '@lucide/svelte/icons/git-merge';
import GlobeIcon from '@lucide/svelte/icons/globe';
import GlobeLockIcon from '@lucide/svelte/icons/globe-lock';
import HardDriveIcon from '@lucide/svelte/icons/hard-drive';
import HardDriveUploadIcon from '@lucide/svelte/icons/hard-drive-upload';
import KeyRoundIcon from '@lucide/svelte/icons/key-round';
import LogsIcon from '@lucide/svelte/icons/logs';
import MailIcon from '@lucide/svelte/icons/mail';
import ServerIcon from '@lucide/svelte/icons/server';
import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
import SparklesIcon from '@lucide/svelte/icons/sparkles';
import UserRoundIcon from '@lucide/svelte/icons/user-round';
import UsersIcon from '@lucide/svelte/icons/users';
import NetworkIcon from '@lucide/svelte/icons/network';
import PlugIcon from '@lucide/svelte/icons/plug';
import PackageIcon from '@lucide/svelte/icons/package';
import WaypointsIcon from '@lucide/svelte/icons/waypoints';
import WrenchIcon from '@lucide/svelte/icons/wrench';
import ShipWheelIcon from '@lucide/svelte/icons/ship-wheel';
import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
import ToggleRightIcon from '@lucide/svelte/icons/toggle-right';
import type { Permission } from '@yoal/contracts';

/**
 * Every section of the two configuration areas, and the single place their names and one-line
 * summaries live (the sidebar panes, each page's header and Jump to… all read it).
 *
 * Scope comes first (D317), because it decides who sees a section and what a change affects:
 *
 * - **Settings** is about you and the organisation you are signed in to.
 * - **System** is about this Yoal install, for the people who run it.
 *
 * Names say what you will find in everyday words (D525): "Servers", not "Fleet". One subject has one
 * entry; its parts are tabs (`tabOf`), so nobody has to guess which of two near-synonyms holds what
 * they want. The old names stay in `keywords`, because people search for what they remember.
 *
 * Visibility is per section, so a member who does not run the install sees no System sections.
 */

export type SectionId =
	| 'account'
	| 'api-keys'
	| 'connected-apps'
	| 'connect-ai'
	| 'general'
	| 'members'
	| 'access'
	| 'access-requests'
	| 'service-accounts'
	| 'platform-access'
	| 'access-policies'
	| 'sso'
	| 'usage'
	| 'export'
	| 'backup-targets'
	| 'log-drains'
	| 'logs'
	| 'registry'
	| 'platform-registry'
	| 'github'
	| 'git'
	| 'domains'
	| 'organisations'
	| 'policies'
	| 'backups'
	| 'notifications'
	| 'email'
	| 'assistant'
	| 'telemetry'
	| 'metrics'
	| 'high-availability'
	| 'storage'
	| 'shares'
	| 'clustering'
	| 'kubernetes'
	| 'maintenance'
	| 'updates'
	| 'usage-analytics'
	| 'system'
	| 'platform-settings'
	| 'platform-overview'
	| 'nodes'
	| 'notification-preferences';

/** Which sidebar pane a section is listed in: the organisation's Settings, or the install's Platform. */
export type SectionArea = 'settings' | 'platform';

export type SectionGroup =
	// Settings: you, then the organisation you are signed in to.
	| 'you'
	| 'organisation'
	| 'integrations'
	| 'data'
	// Platform: this Yoal install, for the people who run it.
	| 'overview'
	| 'fleet'
	| 'platform-storage'
	| 'services'
	| 'tenants'
	| 'advanced';

/**
 * The settings navigation passes each href to SvelteKit's `resolve()`, whose generic is distributed
 * over the route-id union; TypeScript stops inferring past 25 members. SSO, Yoal Access, Config
 * export and System are among the newest sections, so they are left out of this type and asserted
 * at their entries below. All are real routes (`svelte-kit sync` lists them in `$app/types`); every other entry is literal-checked.
 */
export type SectionHref =
	| '/(dashboard)/settings'
	| '/(dashboard)/settings/account'
	| '/(dashboard)/settings/api-keys'
	| '/(dashboard)/settings/connected-apps'
	| '/(dashboard)/settings/members'
	| '/(dashboard)/settings/access'
	| '/(dashboard)/settings/usage'
	| '/(dashboard)/settings/backup-targets'
	| '/(dashboard)/settings/log-drains'
	| '/(dashboard)/settings/registry'
	| '/(dashboard)/settings/github'
	| '/(dashboard)/settings/domains'
	| '/(dashboard)/settings/policies'
	| '/(dashboard)/settings/backups'
	| '/(dashboard)/settings/notifications'
	| '/(dashboard)/email/server'
	| '/(dashboard)/settings/assistant'
	| '/(dashboard)/settings/telemetry'
	| '/(dashboard)/settings/metrics'
	| '/(dashboard)/settings/high-availability'
	| '/(dashboard)/settings/storage'
	| '/(dashboard)/settings/shares'
	| '/(dashboard)/settings/clustering'
	| '/(dashboard)/settings/maintenance'
	| '/(dashboard)/settings/updates';

export interface Section {
	id: SectionId;
	group: SectionGroup;
	label: string;
	/** One line under the page title. */
	summary: string;
	href: SectionHref;
	path: string;
	icon: typeof Building2Icon;
	/** A platform capability from the caller's platform bindings (IAM.md I24). */
	platform?: PlatformCapability;
	/** Platform admin who also owns the current org (canConfigurePlatform on the server). */
	ownerOnly?: boolean;
	/** Needs any one of these org permissions. */
	anyPermission?: Permission[];
	/**
	 * This page is a tab of another section (Roles under People & access). It has its own URL, title
	 * and place in Jump to…, but the sidebar lists only the section it belongs to. `SettingsHeader`
	 * draws the strip from these two fields.
	 */
	tabOf?: SectionId;
	/** The name on the tab, for a tab and for the section that holds the tabs. */
	tabLabel?: string;
	/** Paths outside Settings this section stays active on (the Servers views). */
	also?: string[];
	/** The page lives in another area (Email → Mail server), so opening it leaves this pane. */
	linkOut?: true;
	/** Words people search for that the label and summary do not contain (old names included). */
	keywords?: string[];
}

/** The platform capabilities the Settings navigation reads from the dashboard layout's `can`. */
export type PlatformCapability = 'view' | 'administer' | 'storage' | 'ha' | 'updates';

export interface PlatformViewer {
	view: boolean;
	administer: boolean;
	storage: boolean;
	ha: boolean;
	updates: boolean;
}

export const SECTIONS: Section[] = [
	{
		id: 'account',
		group: 'you',
		label: 'Profile & sign-in',
		keywords: ['account', 'password', 'passkey', '2fa', 'two-factor', 'sessions', 'devices'],
		summary: 'Your profile, how you sign in, and every device signed in as you.',
		href: '/(dashboard)/settings/account',
		path: '/settings/account',
		icon: UserRoundIcon
	},
	{
		id: 'notification-preferences',
		group: 'you',
		label: 'Notifications',
		summary: 'Which topics reach you on which channel, quiet hours and desktop alerts.',
		// See `SectionHref`: the route is real, but `resolve()` cannot infer past 25 members.
		href: '/(dashboard)/settings/notification-preferences' as unknown as SectionHref,
		path: '/settings/notification-preferences',
		icon: BellIcon,
		keywords: ['notification preferences', 'email me', 'quiet hours', 'desktop alerts', 'mute']
	},
	{
		id: 'api-keys',
		group: 'you',
		label: 'API keys',
		keywords: ['tokens', 'ci', 'cli'],
		summary:
			'Headless access for CI, scripts and the CLI. A key can never do more than your current role.',
		href: '/(dashboard)/settings/api-keys',
		path: '/settings/api-keys',
		icon: KeyRoundIcon,
		anyPermission: ['apiKey:read', 'apiKey:create']
	},
	{
		id: 'connected-apps',
		group: 'you',
		label: 'Connected apps',
		tabLabel: 'Connected',
		keywords: ['mcp', 'agents', 'claude', 'oauth'],
		summary:
			'The MCP clients and agents you have approved, what each may do, and when it last called.',
		href: '/(dashboard)/settings/connected-apps',
		path: '/settings/connected-apps',
		icon: PlugIcon
	},
	{
		id: 'connect-ai',
		group: 'you',
		label: 'Connect an AI',
		tabLabel: 'Connect an AI',
		tabOf: 'connected-apps',
		keywords: [
			'set up mcp',
			'setup mcp',
			'mcp server',
			'claude code',
			'chatgpt',
			'codex',
			'cursor',
			'grok',
			'grok bot',
			'muse',
			'automation',
			'copilot',
			'gemini',
			'agents'
		],
		summary: 'Let Claude, ChatGPT, Codex and other AI apps work with Yoal, step by step.',
		// See `SectionHref`: the route is real, but `resolve()` cannot infer past 25 members.
		href: '/(dashboard)/settings/connected-apps/connect' as unknown as SectionHref,
		path: '/settings/connected-apps/connect',
		icon: BotIcon
	},
	{
		id: 'general',
		group: 'organisation',
		label: 'General',
		tabLabel: 'General',
		keywords: ['organisation', 'name', 'leave'],
		summary: 'The organisation you are signed in to, and exactly what your role lets you do in it.',
		href: '/(dashboard)/settings',
		path: '/settings',
		icon: Building2Icon
	},
	{
		id: 'export',
		group: 'organisation',
		label: 'Export settings',
		tabLabel: 'Export',
		tabOf: 'general',
		keywords: ['config export', 'download', 'yaml'],
		summary:
			'Download this organisation’s configuration as one YAML or JSON file: settings only, no data, secrets by name.',
		// See `SectionHref`: the route is real, but `resolve()` cannot infer past 25 members.
		href: '/(dashboard)/settings/export' as unknown as SectionHref,
		path: '/settings/export',
		icon: FileDownIcon,
		anyPermission: ['project:read']
	},
	{
		id: 'members',
		group: 'organisation',
		label: 'People & access',
		tabLabel: 'Members',
		keywords: ['members', 'users', 'team', 'invite', 'invitations'],
		summary: 'Everyone with access to this organisation, and the invitations still waiting.',
		href: '/(dashboard)/settings/members',
		path: '/settings/members',
		icon: UsersIcon
	},
	{
		id: 'access',
		group: 'organisation',
		label: 'Roles',
		keywords: ['roles & access', 'iam', 'rbac', 'permissions', 'groups', 'bindings', 'guardrails'],
		tabLabel: 'Roles',
		tabOf: 'members',
		summary:
			'Who can do what in this organisation: roles, who holds them, groups, and rules nobody can override.',
		href: '/(dashboard)/settings/access',
		path: '/settings/access',
		icon: ShieldCheckIcon,
		anyPermission: ['iam:read']
	},
	{
		id: 'access-requests',
		group: 'organisation',
		label: 'Access requests & reviews',
		tabLabel: 'Requests & reviews',
		tabOf: 'members',
		keywords: ['ask for access', 'approve', 'temporary access', 'why can’t i', 'audit access'],
		summary:
			'Ask for access, approve requests, check that everyone still needs what they have, and see why something is refused.',
		href: '/(dashboard)/settings/access/requests' as unknown as SectionHref,
		path: '/settings/access/requests',
		icon: ClipboardCheckIcon,
		anyPermission: ['iam:read']
	},
	{
		id: 'service-accounts',
		group: 'organisation',
		label: 'Service accounts',
		tabLabel: 'Service accounts',
		tabOf: 'members',
		keywords: ['machine accounts', 'bots', 'federation', 'github actions', 'workload identity'],
		summary:
			'Sign-ins for scripts and other systems instead of people, their keys, and outside identities they accept.',
		href: '/(dashboard)/settings/access/service-accounts' as unknown as SectionHref,
		path: '/settings/access/service-accounts',
		icon: BotIcon,
		anyPermission: ['iam:read']
	},
	{
		id: 'sso',
		group: 'organisation',
		label: 'Single sign-on',
		tabLabel: 'Single sign-on',
		tabOf: 'members',
		keywords: ['sso', 'oidc', 'saml', 'google', 'okta', 'entra'],
		summary:
			'OpenID Connect sign-in, and the email domains that route to it. SAML, JIT and enforcement follow.',
		// See `SectionHref`: the route is real, but `resolve()` cannot infer past 25 members.
		href: '/(dashboard)/settings/sso' as unknown as SectionHref,
		path: '/settings/sso',
		icon: FingerprintIcon,
		anyPermission: ['sso:read']
	},
	{
		id: 'access-policies',
		group: 'organisation',
		label: 'Site access',
		keywords: [
			'yoal access',
			'edge access',
			'who can visit',
			'private site',
			'allow',
			'deny',
			'ip rules'
		],
		summary:
			'Who can visit your sites and app environments: ordered allow and deny rules, enforced by Yoal Access.',
		// See `SectionHref`: `resolve()` cannot infer past its 25-member union.
		href: '/(dashboard)/settings/access-policies' as unknown as SectionHref,
		path: '/settings/access-policies',
		icon: GlobeLockIcon,
		anyPermission: ['accessPolicy:read', 'accessPolicy:create']
	},
	{
		id: 'usage',
		group: 'organisation',
		label: 'Usage & limits',
		summary: 'What this organisation is using against its limits.',
		href: '/(dashboard)/settings/usage',
		path: '/settings/usage',
		icon: ChartColumnIcon,
		anyPermission: ['project:read']
	},
	{
		id: 'github',
		group: 'integrations',
		label: 'GitHub & Git',
		tabLabel: 'GitHub',
		keywords: ['github app', 'git', 'repositories', 'source code'],
		summary:
			'Yoal’s GitHub App: private clones, push and pull request events, commit statuses and runners without tokens or webhooks.',
		href: '/(dashboard)/settings/github',
		path: '/settings/github',
		icon: GitBranchIcon,
		anyPermission: ['build:read']
	},
	{
		id: 'git',
		group: 'integrations',
		label: 'GitLab & other Git',
		tabLabel: 'GitLab & others',
		tabOf: 'github',
		keywords: ['git providers', 'gitlab', 'gitea', 'forgejo'],
		summary:
			'GitLab, Gitea and Forgejo: repository pickers, webhooks Yoal creates, private clones and commit statuses, like the GitHub App.',
		// See `SectionHref`: the route is real, but `resolve()` cannot infer past 25 members.
		href: '/(dashboard)/settings/git' as unknown as SectionHref,
		path: '/settings/git',
		icon: GitMergeIcon,
		anyPermission: ['build:read']
	},
	{
		id: 'registry',
		group: 'integrations',
		label: 'Registry logins',
		keywords: ['container registries', 'docker', 'docker hub', 'ghcr', 'image pull'],
		summary: 'Logins for private registries, so nodes can pull this organisation’s images.',
		href: '/(dashboard)/settings/registry',
		path: '/settings/registry',
		icon: PackageIcon,
		anyPermission: ['image:pull']
	},
	{
		id: 'backup-targets',
		group: 'data',
		label: 'Backup locations',
		keywords: ['backup targets', 's3', 'off-site', 'database backups'],
		summary: 'Where this organisation’s database backups are written.',
		href: '/(dashboard)/settings/backup-targets',
		path: '/settings/backup-targets',
		icon: HardDriveUploadIcon,
		anyPermission: ['database:read']
	},
	{
		// docs/LOGS.md §10: retention, archive, quotas, edge sampling and ingest rules.
		id: 'logs',
		group: 'data',
		label: 'Logs',
		tabLabel: 'Retention & rules',
		keywords: ['log retention & rules', 'keep logs', 'archive', 'sampling', 'masking'],
		summary:
			'How long logs are kept, the archive, ingest limits per project, edge sampling, and rules that drop, sample or mask lines.',
		// See `SectionHref`: the route is real, but `resolve()` cannot infer past 25 members.
		href: '/(dashboard)/settings/logs' as unknown as SectionHref,
		path: '/settings/logs',
		icon: LogsIcon,
		anyPermission: ['logs:read', 'logs:configure']
	},
	{
		id: 'log-drains',
		group: 'data',
		label: 'Log forwarding',
		tabLabel: 'Forwarding',
		tabOf: 'logs',
		keywords: ['log drains', 'otlp', 'webhook', 'datadog', 'loki'],
		summary: 'Forward this organisation’s logs to a webhook or an OpenTelemetry (OTLP) receiver.',
		href: '/(dashboard)/settings/log-drains',
		path: '/settings/log-drains',
		icon: LogsIcon,
		anyPermission: ['logs:read']
	},
	{
		id: 'maintenance',
		group: 'data',
		label: 'Clean-up',
		keywords: ['maintenance', 'prune', 'trash', 'free space', 'bulk operations'],
		summary: 'Reclaim space from old releases and trash, and review every bulk operation.',
		href: '/(dashboard)/settings/maintenance',
		path: '/settings/maintenance',
		icon: WrenchIcon,
		anyPermission: ['project:read']
	},
	{
		id: 'platform-overview',
		group: 'overview',
		label: 'Overview',
		summary:
			'The health of this install at a glance: machines, updates, high availability and backups, and what needs doing next.',
		// See `SectionHref`: the route is real, but `resolve()` cannot infer past 25 members.
		href: '/(dashboard)/platform' as unknown as SectionHref,
		path: '/platform',
		icon: GaugeIcon,
		platform: 'view',
		keywords: ['status', 'health', 'platform setup']
	},
	{
		id: 'nodes',
		group: 'fleet',
		label: 'Servers',
		summary:
			'The servers in this install, how full and well connected they are, and what an outage of each would take down.',
		// See `SectionHref`: the route is real, but `resolve()` cannot infer past 25 members.
		href: '/(dashboard)/nodes' as unknown as SectionHref,
		path: '/nodes',
		also: ['/capacity', '/resources', '/fleet', '/topology'],
		icon: ServerIcon,
		keywords: [
			'nodes',
			'machines',
			'fleet',
			'capacity',
			'connections',
			'links',
			'topology',
			'join',
			'add a server'
		]
	},
	{
		id: 'updates',
		group: 'fleet',
		label: 'Updates',
		keywords: ['upgrade', 'version', 'release', 'rollback'],
		summary: 'The Yoal version running here, and safe one-click upgrades with automatic rollback.',
		href: '/(dashboard)/settings/updates',
		path: '/settings/updates',
		icon: CircleArrowUpIcon,
		platform: 'updates'
	},
	{
		id: 'high-availability',
		group: 'fleet',
		label: 'High availability',
		keywords: ['ha', 'failover', 'standby', 'drill'],
		summary:
			'Keep serving when a machine is lost: a guided setup, what is in force, drills and failover history.',
		href: '/(dashboard)/settings/high-availability',
		path: '/settings/high-availability',
		icon: WaypointsIcon,
		platform: 'ha'
	},
	{
		// docs/KUBERNETES.md §3: the optional node component and trusted-tier grants.
		id: 'kubernetes',
		group: 'fleet',
		label: 'Kubernetes add-on',
		keywords: ['kubernetes component', 'k3s', 'k8s'],
		summary: 'Install the optional Kubernetes component on nodes, and grant orgs the trusted tier.',
		href: '/(dashboard)/settings/kubernetes' as unknown as SectionHref,
		path: '/settings/kubernetes',
		icon: ShipWheelIcon,
		platform: 'administer'
	},
	{
		id: 'storage',
		group: 'platform-storage',
		label: 'Disks & shares',
		keywords: ['storage', 'disk', 'volumes', 'ssd', 'hdd'],
		tabLabel: 'Disks',
		summary:
			'The system disk, fast disks and bulk disks, and where each kind of service keeps its data.',
		href: '/(dashboard)/settings/storage',
		path: '/settings/storage',
		icon: HardDriveIcon,
		platform: 'storage'
	},
	{
		// NFS/SMB mounts, not a project's share links (those live on each project).
		id: 'shares',
		group: 'platform-storage',
		label: 'Network shares',
		tabLabel: 'Network shares',
		tabOf: 'storage',
		keywords: ['nfs', 'smb', 'nas', 'mount'],
		summary: 'NFS and SMB shares: mount them on nodes and use them as bulk disks.',
		href: '/(dashboard)/settings/shares',
		path: '/settings/shares',
		icon: FolderTreeIcon,
		platform: 'storage'
	},
	{
		id: 'backups',
		group: 'platform-storage',
		label: 'System backups',
		keywords: ['platform backups', 'litestream', 'restore', 'disaster recovery'],
		summary: 'Continuous off-site backup of the platform database, and what a full restore needs.',
		href: '/(dashboard)/settings/backups',
		path: '/settings/backups',
		icon: DatabaseBackupIcon,
		ownerOnly: true
	},
	{
		id: 'policies',
		group: 'platform-storage',
		label: 'Retention & defaults',
		keywords: ['trash', 'history', 'defaults'],
		summary: 'How long deleted things and history are kept, and defaults for new databases.',
		href: '/(dashboard)/settings/policies',
		path: '/settings/policies',
		icon: ClockIcon,
		ownerOnly: true
	},
	{
		id: 'domains',
		group: 'services',
		label: 'Web address & HTTPS',
		keywords: ['domains & https', 'domains', 'dns', 'tls', 'certificates'],
		summary: 'The dashboard address, the domain sites are served under, and HTTPS.',
		href: '/(dashboard)/settings/domains',
		path: '/settings/domains',
		icon: GlobeIcon,
		ownerOnly: true
	},
	{
		id: 'notifications',
		group: 'services',
		label: 'Notification channels',
		keywords: ['smtp', 'sms', 'discord', 'slack', 'alert recipients'],
		summary:
			'Set up the channels Yoal sends through: email, SMS, chat, push and the alert recipients.',
		href: '/(dashboard)/settings/notifications',
		path: '/settings/notifications',
		icon: BellRingIcon,
		ownerOnly: true
	},
	{
		id: 'email',
		group: 'services',
		label: 'Mail server',
		linkOut: true,
		keywords: ['smtp', 'mta', 'dkim'],
		summary:
			'Opens Email → Mail server: the mail node that sends for every organisation, its DNS, the global pause and sending limits.',
		href: '/(dashboard)/email/server',
		path: '/email/server',
		icon: MailIcon,
		platform: 'administer'
	},
	{
		id: 'platform-registry',
		group: 'services',
		label: 'Image registry',
		keywords: ['platform registry', 'container registry', 'zot', 'docker', 'mirrors'],
		summary:
			'The container image registry this install runs: where images are kept, for how long, mirrors and signing.',
		href: '/(dashboard)/settings/platform-registry' as unknown as SectionHref,
		path: '/settings/platform-registry',
		icon: PackageIcon,
		platform: 'administer'
	},
	{
		id: 'assistant',
		group: 'services',
		label: 'Assistant',
		summary: 'An optional chat panel over the same tools your agents use, and its turn limits.',
		href: '/(dashboard)/settings/assistant',
		path: '/settings/assistant',
		icon: SparklesIcon,
		ownerOnly: true
	},
	{
		id: 'telemetry',
		group: 'services',
		label: 'Charts & metrics',
		keywords: ['telemetry', 'clickhouse', 'prometheus', 'grafana', 'traffic charts'],
		tabLabel: 'Charts',
		summary:
			'The optional ClickHouse store behind traffic charts and dashboards. Off by default to keep the install light.',
		href: '/(dashboard)/settings/telemetry',
		path: '/settings/telemetry',
		icon: ActivityIcon,
		ownerOnly: true
	},
	{
		id: 'metrics',
		group: 'services',
		label: 'Metrics export',
		tabLabel: 'Metrics export',
		tabOf: 'telemetry',
		summary: 'What /metrics exports for Prometheus and Grafana, and how much work a scrape may do.',
		href: '/(dashboard)/settings/metrics',
		path: '/settings/metrics',
		icon: ChartLineIcon,
		ownerOnly: true
	},
	{
		id: 'organisations',
		group: 'tenants',
		label: 'Organisations',
		summary:
			'Every organisation on this install: who owns it, what it uses, and suspending or removing it. Plus who may create one.',
		// See `SectionHref`: the route is real, but `resolve()` cannot infer past 25 members.
		href: '/(dashboard)/settings/organisations' as unknown as SectionHref,
		path: '/settings/organisations',
		icon: Building2Icon,
		platform: 'administer'
	},
	{
		id: 'platform-access',
		group: 'tenants',
		label: 'System admins',
		keywords: ['platform roles', 'platform access', 'operators', 'admins'],
		summary:
			'Platform roles for the whole install: admins, operators and viewers, plus fleet-wide deny guardrails.',
		// See `SectionHref`: the route is real, but `resolve()` cannot infer past 25 members.
		href: '/(dashboard)/settings/platform-access' as unknown as SectionHref,
		path: '/settings/platform-access',
		icon: KeyRoundIcon,
		platform: 'view'
	},
	{
		// Tunables most installs never touch, so it sits last in its group.
		id: 'clustering',
		group: 'advanced',
		label: 'Server networking',
		keywords: ['clustering', 'overlay', 'wireguard', 'mesh', 'cluster configuration'],
		summary:
			'Advanced: how machines network with each other and follow new releases, and the raw cluster configuration.',
		href: '/(dashboard)/settings/clustering',
		path: '/settings/clustering',
		icon: NetworkIcon,
		platform: 'administer'
	},
	{
		id: 'platform-settings',
		group: 'advanced',
		label: 'Environment',
		keywords: ['server', 'system', 'env', 'environment variables', 'yoal.env'],
		tabLabel: 'Values',
		summary:
			'Every other value in the server environment: sign-in apps, certificates and DNS, the edge node, limits, releases and control-plane addresses.',
		href: '/(dashboard)/settings/platform' as unknown as SectionHref,
		path: '/settings/platform',
		icon: SlidersHorizontalIcon,
		ownerOnly: true
	},
	{
		id: 'system',
		group: 'advanced',
		label: 'Switches',
		tabLabel: 'Switches',
		tabOf: 'platform-settings',
		keywords: ['feature flags', 'toggles', 'kill switch'],
		summary:
			'Every on/off setting in the server environment, from feature kill switches to owner sign-in, as a toggle.',
		href: '/(dashboard)/settings/system' as unknown as SectionHref,
		path: '/settings/system',
		icon: ToggleRightIcon,
		ownerOnly: true
	},
	{
		id: 'usage-analytics',
		group: 'advanced',
		label: 'Usage reporting',
		keywords: ['usage analytics', 'anonymous', 'ping'],
		summary: 'Opt-in anonymous usage data about this install, and exactly what a ping contains.',
		// See `SectionHref`: the route is real, but `resolve()` cannot infer past 25 members.
		href: '/(dashboard)/settings/usage-analytics' as unknown as SectionHref,
		path: '/settings/usage-analytics',
		icon: ActivityIcon,
		platform: 'administer'
	}
];

export const GROUP_LABELS: Record<SectionGroup, string> = {
	you: 'You',
	organisation: 'Organisation',
	integrations: 'Connections',
	data: 'Data',
	overview: '',
	fleet: 'Servers',
	'platform-storage': 'Storage & backups',
	services: 'Features',
	tenants: 'People',
	advanced: 'Advanced'
};

/** Navigation order within each area; a group with no visible sections is hidden. */
export const AREA_GROUPS: Record<SectionArea, SectionGroup[]> = {
	settings: ['you', 'organisation', 'integrations', 'data'],
	platform: ['overview', 'fleet', 'platform-storage', 'services', 'tenants', 'advanced']
};

/** The install's area is called System on screen; `platform` stays its id, in code and in roles. */
export const AREA_LABELS: Record<SectionArea, string> = {
	settings: 'Settings',
	platform: 'System'
};

/** Both areas' groups, Settings first. */
export const GROUP_ORDER: SectionGroup[] = [...AREA_GROUPS.settings, ...AREA_GROUPS.platform];

export function areaOf(entry: Pick<Section, 'group'>): SectionArea {
	return AREA_GROUPS.platform.includes(entry.group) ? 'platform' : 'settings';
}

export function section(id: SectionId): Section {
	return SECTIONS.find((entry) => entry.id === id)!;
}

/** The sections a viewer may open, tabs included, both areas, in registry order. */
export function visibleSections(viewer: {
	/** The caller is a platform admin who also owns the current org (canConfigurePlatform). */
	owner: boolean;
	permissions: readonly string[];
	platform: PlatformViewer;
}): Section[] {
	const canPlatform = (need: PlatformCapability | undefined) => !need || viewer.platform[need];
	return SECTIONS.filter(
		(entry) =>
			canPlatform(entry.platform) &&
			(!entry.ownerOnly || viewer.owner) &&
			(!entry.anyPermission ||
				entry.anyPermission.some((permission) => viewer.permissions.includes(permission)))
	);
}

/** The section the sidebar lists for this one: itself, or the section it is a tab of. */
export function listedSection(entry: Section): Section {
	return entry.tabOf ? section(entry.tabOf) : entry;
}

/** The tab strip a section belongs to, among the sections the viewer may open; empty without tabs. */
export function sectionTabs(entry: Section, among: Section[]): Section[] {
	const owner = listedSection(entry);
	const tabs = among.filter((other) => other.tabOf === owner.id);
	return tabs.length > 0 ? [...among.filter((other) => other.id === owner.id), ...tabs] : [];
}

function covers(path: string, pathname: string): boolean {
	return path === pathname || (path !== '/settings' && pathname.startsWith(`${path}/`));
}

/**
 * The section a URL belongs to, which may be a tab (see `listedSection`). The longest matching path
 * wins, so Service accounts is not taken for Roles, and a nested page (a Clean-up operation) keeps
 * its parent.
 */
export function sectionForPath(pathname: string, among: Section[] = SECTIONS): Section | undefined {
	let best: { entry: Section; length: number } | undefined;
	for (const entry of among)
		for (const path of [entry.path, ...(entry.also ?? [])])
			if (covers(path, pathname) && path.length > (best?.length ?? 0))
				best = { entry, length: path.length };
	return best?.entry;
}

/** Which pane a URL belongs to, or null outside both areas. */
export function areaForPath(pathname: string): SectionArea | null {
	const entry = sectionForPath(pathname);
	if (entry) return areaOf(entry);
	return pathname === '/settings' || pathname.startsWith('/settings/') ? 'settings' : null;
}
