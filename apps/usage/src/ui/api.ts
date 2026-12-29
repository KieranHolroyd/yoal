/** Types and fetch helpers for the dashboard's own API (`src/dashboard-api.ts`). */

export interface SessionUser {
	id: string;
	email: string;
	name: string;
	role: string;
	twoFactorEnabled: boolean;
}

export interface SessionState {
	setupRequired: boolean;
	user: SessionUser | null;
	secondFactor: boolean;
}

export interface Named {
	name: string;
	installs: number;
	/** Defined by the contract the collector was built with. Absent means known. */
	known?: boolean;
}

export interface CountItem extends Named {
	total: number;
	average: number;
	median: number;
}

export interface RecordItem extends Named {
	fields: Record<string, { total: number; median: number }>;
}

/** One group of counters as it arrived (D526): a list of names, name → count, or name → counts. */
export type GroupStats =
	| { name: string; kind: 'list'; reporting: number; items: Named[] }
	| { name: string; kind: 'counts'; reporting: number; items: CountItem[] }
	| { name: string; kind: 'records'; reporting: number; fields: string[]; items: RecordItem[] };

export interface PageStats {
	reporting: number;
	opened: Array<{ name: string; installs: number; opens: number; medianDays: number; known: boolean }>;
	unopened: string[];
}

export interface UsageStats {
	days: number;
	generatedAt: string;
	installs: { total: number; active7d: number; active30d: number };
	pings: { total: number; inWindow: number; last24h: number };
	versions: Named[];
	os: Named[];
	arch: Named[];
	groups: GroupStats[];
	pages: PageStats;
	metrics: Record<string, { installs: number; total: number; average: number; median: number }>;
	features: Named[];
	capabilities: Named[];
}

export interface UsageDay {
	day: string;
	activeInstalls: number;
	newInstalls: number;
	pings: number;
}

export interface Overview {
	stats: UsageStats;
	daily: UsageDay[];
}

export interface InstallRow {
	id: string;
	firstSeenAt: string;
	lastSeenAt: string;
	firstVersion: string;
	lastVersion: string;
	os: string;
	arch: string;
	pings: number;
	nodes: number | null;
	projects: number | null;
	users: number | null;
	features: number | null;
}

export interface InstallPage {
	total: number;
	rows: InstallRow[];
}

export class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string
	) {
		super(code);
	}
}

export async function getJson<T>(path: string): Promise<T> {
	const response = await fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json' } });
	const body = (await response.json().catch(() => ({}))) as { error?: string };
	if (!response.ok) throw new ApiError(response.status, body.error ?? 'request_failed');
	return body as T;
}

export async function postJson<T>(path: string, data: unknown): Promise<T> {
	const response = await fetch(path, {
		method: 'POST',
		credentials: 'same-origin',
		headers: { 'content-type': 'application/json', accept: 'application/json' },
		body: JSON.stringify(data)
	});
	const body = (await response.json().catch(() => ({}))) as { error?: string };
	if (!response.ok) throw new ApiError(response.status, body.error ?? 'request_failed');
	return body as T;
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const full = new Intl.NumberFormat('en');

/** 1,284 / 12.9K: full under 10,000, compact above. */
export function formatCount(value: number): string {
	return Math.abs(value) < 10_000 ? full.format(value) : compact.format(value);
}

export function formatPercent(part: number, whole: number): string {
	if (whole <= 0) return '0%';
	const value = (part / whole) * 100;
	return `${value < 10 && value > 0 ? value.toFixed(1) : Math.round(value)}%`;
}

const dateTime = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const dateOnly = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

export function formatDateTime(iso: string): string {
	return dateTime.format(new Date(iso));
}

export function formatDay(day: string): string {
	return dateOnly.format(new Date(`${day}T00:00:00Z`));
}

export function relativeTime(iso: string, now = Date.now()): string {
	const seconds = Math.round((now - Date.parse(iso)) / 1000);
	if (seconds < 60) return 'just now';
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours} h ago`;
	return `${Math.round(hours / 24)} days ago`;
}

/** Names whose words are acronyms or brands, spelled as people write them. */
const LABELS: Record<string, string> = {
	sso: 'SSO',
	ssoProviders: 'SSO providers',
	githubApp: 'GitHub App',
	pitr: 'Point-in-time recovery',
	deployments30d: 'Deployments, last 30 days',
	dbAutoPromote: 'Database auto-promote',
	mcp: 'MCP',
	orgs: 'Organisations',
	orgNetworks: 'Organisation networks'
};

const ACRONYMS: Record<string, string> = { db: 'DB', sso: 'SSO', mcp: 'MCP', api: 'API', s3: 'S3', oidc: 'OIDC', ip: 'IP', tls: 'TLS', smtp: 'SMTP', iam: 'IAM', ai: 'AI', github: 'GitHub', git: 'Git', pitr: 'PITR', ha: 'HA' };

/** camelCase, snake_case and kebab-case names as words: `nodesOnline` → "Nodes online". */
export function humanize(name: string): string {
	const known = LABELS[name] ?? LABELS[name.toLowerCase().replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())];
	if (known) return known;
	const spaced = name
		.replace(/[_.-]/g, ' ')
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.toLowerCase()
		.split(' ')
		.map((word) => ACRONYMS[word] ?? word)
		.join(' ');
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Titles for the groups the contract defines; any other group is titled from its name. */
export const GROUP_TITLES: Record<string, { title: string; note: string }> = {
	features: { title: 'Features turned on', note: 'Share of reporting installs with each feature flag on' },
	capabilities: { title: 'Services configured', note: 'Share of reporting installs that set each one up' },
	metrics: { title: 'Platform size', note: "From each active install's latest ping" },
	pages: { title: 'Pages opened', note: 'Dashboard pages opened in the 30 days before each ping' }
};

const PAGE_LABELS: Record<string, string> = {
	new: 'New (create menu)',
	project: 'A project',
	function: 'A function',
	database: 'A database',
	'storage-instance': 'A storage instance',
	broker: 'A broker',
	cluster: 'A cluster',
	deployment: 'A deployment',
	node: 'A node',
	'settings.api-keys': 'Settings › API keys',
	'settings.sso': 'Settings › SSO',
	'settings.github': 'Settings › GitHub',
	'settings.high-availability': 'Settings › High availability'
};

/** Which part of the dashboard a page key belongs to. */
export function pageSection(key: string): 'Main menu' | 'Settings' | 'One thing' {
	if (key.startsWith('settings.')) return 'Settings';
	if (['project', 'function', 'database', 'storage-instance', 'broker', 'cluster', 'deployment', 'node'].includes(key)) return 'One thing';
	return 'Main menu';
}

/** A page key as a label. Menu labels change; keys do not, so this is only a reading aid. */
export function pageLabel(key: string): string {
	if (PAGE_LABELS[key]) return PAGE_LABELS[key];
	if (key.startsWith('settings.')) return `Settings › ${humanize(key.slice('settings.'.length))}`;
	return humanize(key);
}
