import * as z from 'zod';
import { FEATURE_FLAGS } from './features.ts';

/**
 * Anonymous usage analytics (docs/USAGE-ANALYTICS.md, D211).
 *
 * A self-hosted Yoal install sends one small ping a day to a collector the operator can see the
 * source of: this repo. Nothing is sent until the platform owner ticks "Send anonymous usage data"
 * during setup or in System → Usage reporting, and turning it off stops the sender immediately.
 *
 * The wire format is deliberately narrow and fixed. There is no free-form field, no hostname, no
 * address, no organisation, user or project name, and no ids except a random `installId` this
 * install generates for itself. Every ping is built through the strict schema below, so a field
 * added by accident never leaves the install. The collector (`apps/usage`, D526) does not copy
 * this schema: it accepts any well-formed counter, so a newer install is never refused.
 */

/** Protocol version. Additive fields keep it at 1; the collector reads any version by shape. */
export const USAGE_ANALYTICS_VERSION = 1;

/** Where pings go unless the operator overrides `YOAL_USAGE_ANALYTICS_ENDPOINT`. */
export const USAGE_ANALYTICS_DEFAULT_ENDPOINT =
	'https://yoal-analytics-engine.kierancloud.dev/api/v1/ping';

/** The collector's ingest path. */
export const USAGE_ANALYTICS_INGEST_PATH = '/api/v1/ping';

/** One ping a day; the sender tracks the last success and never bursts to catch up. */
export const USAGE_ANALYTICS_INTERVAL_MS = 24 * 60 * 60 * 1_000;

/** Failed days in a row before platform admins get a notice (D527). */
export const USAGE_FAILURE_NOTICE_DAYS = 3;

/** A ping is a few hundred bytes; the cap protects the collector from anything else. */
export const USAGE_ANALYTICS_MAX_BODY_BYTES = 32 * 1024;

/** The largest count a metric may carry (a sanity bound, not a quota). */
export const USAGE_METRIC_MAX = 1_000_000_000;

/** Numeric facts. Every one is a count, never a name or an address. */
export const usageMetricKeys = [
	'orgs',
	'users',
	'members',
	'nodes',
	'nodesOnline',
	'projects',
	'projectsStatic',
	'projectsProcess',
	'projectsContainer',
	'deployments',
	'deploymentsActive',
	'deployments30d',
	'databases',
	'databaseEngines',
	'storageInstances',
	'brokers',
	'volumes',
	'functions',
	'pipelines',
	'registryRepositories',
	'emailDomains',
	'ssoProviders',
	'userPools',
	'domains',
	'shareLinks',
	'accessKeys'
] as const;

export type UsageMetricKey = (typeof usageMetricKeys)[number];
export type UsageMetrics = Record<UsageMetricKey, number>;

/** Feature flags that are switched on (`YOAL_FEATURE_<NAME>`). */
export const usageFeatureNames = Object.keys(FEATURE_FLAGS) as Array<keyof typeof FEATURE_FLAGS>;

/**
 * Platform services an install has actually configured. A boolean per service, so "which optional
 * parts do people turn on" is answerable without inferring it from counts.
 */
export const usageCapabilityKeys = [
	/** The optional ClickHouse telemetry store (Platform → Telemetry & metrics). */
	'telemetryStore',
	/** Outbound email through Yoal's own MTA. */
	'email',
	/** Platform backups to an object store. */
	'backups',
	/** The Yoal GitHub App. */
	'githubApp',
	/** Sentry forwarding for the control plane's own errors. */
	'sentry',
	/** At least one log drain. */
	'logDrains',
	/** At least one SSO provider. */
	'sso',
	/** At least one user pool. */
	'userPools',
	/** The container registry. */
	'registry'
] as const;

export type UsageCapability = (typeof usageCapabilityKeys)[number];

export const usageOsNames = ['linux', 'darwin', 'win32', 'freebsd', 'other'] as const;
export type UsageOs = (typeof usageOsNames)[number];

export const usageArchNames = ['x64', 'arm64', 'arm', 'other'] as const;
export type UsageArch = (typeof usageArchNames)[number];

/** Dashboard pages whose openings are counted. Stable ids from the two menu registries, never a URL or a name. */
export const usagePageKeys = [
	// Main menu ids (`_lib/nav/main-nav.ts`)
	'overview', 'projects', 'functions', 'cron', 'kubernetes', 'databases', 'storage', 'brokers', 'email', 'ai',
	'user-pools', 'deployments', 'pipelines', 'registry', 'logs', 'alerts', 'errors', 'dashboards', 'activity',
	'runs', 'audit', 'nodes', 'capacity', 'resources', 'fleet', 'topology', 'platform', 'docs', 'new', 'notifications',
	// Settings and server section ids (`settings/_lib/sections.ts`), prefixed so 'settings.storage' is not 'storage'
	'settings.account', 'settings.api-keys', 'settings.connected-apps', 'settings.connect-ai', 'settings.notification-preferences',
	'settings.general', 'settings.members', 'settings.usage', 'settings.export', 'settings.access', 'settings.sso',
	'settings.access-requests', 'settings.service-accounts',
	'settings.access-policies', 'settings.github', 'settings.git', 'settings.registry', 'settings.platform-registry',
	'settings.log-drains', 'settings.backup-targets', 'settings.logs', 'settings.maintenance', 'settings.updates',
	'settings.high-availability', 'settings.kubernetes', 'settings.storage', 'settings.shares', 'settings.backups',
	'settings.policies', 'settings.domains', 'settings.notifications', 'settings.email', 'settings.assistant',
	'settings.telemetry', 'settings.metrics', 'settings.organisations', 'settings.platform-access',
	'settings.clustering', 'settings.platform-settings', 'settings.system', 'settings.usage-analytics',
	// Pages about one thing. The thing itself is never named.
	'project', 'function', 'database', 'storage-instance', 'broker', 'cluster', 'deployment', 'node'
] as const;
export type UsagePageKey = (typeof usagePageKeys)[number];

/** Rolling 30-day totals, so a missed or refused ping loses nothing (same idea as `deployments30d`). */
export interface UsagePageCount { opens30d: number; days30d: number }

/** How far back `pages` counts, today included. */
export const USAGE_PAGES_WINDOW_DAYS = 30;

export function isUsagePageKey(value: unknown): value is UsagePageKey {
	return (usagePageKeys as readonly unknown[]).includes(value);
}

export const installIdLength = 32;

/** A random 128-bit hex id, generated once when record is switched on. */
export const installIdPattern = /^[0-9a-f]{32}$/;

export const usageMetricsSchema = z.object(
	Object.fromEntries(
		usageMetricKeys.map((key) => [
			key,
			z.number().int().min(0).max(USAGE_METRIC_MAX).default(0)
		])
	) as Record<UsageMetricKey, z.ZodDefault<z.ZodNumber>>
);

export const usagePingSchema = z
	.object({
		v: z.literal(USAGE_ANALYTICS_VERSION),
		/** Per-ping id, so a retried POST is stored once. */
		id: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
		installId: z.string().regex(installIdPattern),
		sentAt: z.string().datetime({ offset: true }),
		/** The Yoal release, for example `0.4.2`. */
		version: z.string().trim().min(1).max(40),
		os: z.enum(usageOsNames),
		arch: z.enum(usageArchNames),
		metrics: usageMetricsSchema,
		/** Only the flags that are on. */
		features: z.array(z.enum(usageFeatureNames as [string, ...string[]])).max(64).default([]),
		/** Only the capabilities that are configured. */
		capabilities: z
			.array(z.enum(usageCapabilityKeys as unknown as [string, ...string[]]))
			.max(32)
			.default([]),
		/**
		 * Dashboard pages opened at least once in the last 30 days. Absent when page counts are not
		 * shared (D527), which is not the same as `{}`: shared, and nothing was opened.
		 */
		pages: z
			.partialRecord(
				z.enum(usagePageKeys),
				z
					.object({
						opens30d: z.number().int().min(0).max(USAGE_METRIC_MAX),
						days30d: z.number().int().min(0).max(USAGE_PAGES_WINDOW_DAYS)
					})
					.strict()
			)
			.optional()
	})
	.strict();

export type UsagePing = z.infer<typeof usagePingSchema>;

/** What an operator may change from the dashboard. */
export const usageAnalyticsSettingsSchema = z.object({
	enabled: z.boolean().default(false),
	/** Empty means the built-in endpoint. Must be an absolute http(s) URL. */
	endpoint: z
		.string()
		.trim()
		.max(300)
		.refine((value) => value === '' || usageEndpointProblem(value) === null, {
			message: 'Enter an absolute http(s) URL, such as https://usage.example.com/api/v1/ping.'
		})
		.nullable()
		.optional()
});

export type UsageAnalyticsSettingsInput = z.input<typeof usageAnalyticsSettingsSchema>;

export function usageEndpointProblem(endpoint: string): string | null {
	let url: URL;
	try {
		url = new URL(endpoint.trim());
	} catch {
		return 'Enter an absolute URL, such as https://usage.example.com/api/v1/ping.';
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:')
		return 'The endpoint must use https:// (http:// is accepted only for a collector on your own network).';
	if (url.username || url.password) return 'The endpoint must not carry credentials.';
	return null;
}

/** One page's openings over the window, for the "Pages opened" panel (D527). */
export interface PageOpeningsRow {
	page: UsagePageKey;
	opens: number;
	/** Different days it was opened on. */
	days: number;
}

export interface PageOpeningsView {
	/** Off by default: on while the report shares page openings, or when switched on here (D527). */
	counting: boolean;
	windowDays: number;
	/** The first day (`YYYY-MM-DD`, UTC) with a count in the window, or null when there is none. */
	since: string | null;
	/** Pages opened at least once, most opened first. */
	pages: PageOpeningsRow[];
}

/** What System → Usage reporting and the setup wizard show. */
export interface UsageAnalyticsView {
	/** Off until the platform owner turns it on. */
	enabled: boolean;
	/** The random id this install sends; null until it is first enabled. */
	installId: string | null;
	/** The endpoint in use, and whether it came from the environment rather than the dashboard. */
	endpoint: string;
	endpointSource: 'default' | 'environment' | 'setting';
	/** ISO timestamps, or null when nothing has been sent yet. */
	lastSentAt: string | null;
	lastAttemptAt: string | null;
	lastError: string | null;
	/** Different days in a row on which no report got through; 0 after a success (D527). */
	failedDays: number;
	/**
	 * Whether page openings go into the report (D527). `answer` is null on an install that opted in
	 * before they existed: it keeps sending the old report until an owner answers.
	 */
	pages: { answer: 'yes' | 'no' | null; counting: boolean; included: boolean };
	/** When the next ping is due while off or waiting; null when nothing is scheduled. */
	nextSendAt: string | null;
	intervalMs: number;
	/** Exactly what the next ping would contain, so the page can show it before enabling. */
	sample: UsagePing;
	enabledFeatures: string[];
	enabledCapabilities: UsageCapability[];
}
