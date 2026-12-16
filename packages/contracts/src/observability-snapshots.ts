import * as z from 'zod';
import type { LogRecord } from './log-record.ts';
import { queryVariablesSchema, type DashboardPanel, type ObservabilitySchema, type QueryResult } from './observability.ts';

/**
 * Dashboard snapshots (D433): a frozen copy of what a dashboard's panels showed, reachable by an
 * expiring, revocable link that needs no account, so a graph can go into an incident channel
 * without giving anyone access to the org.
 *
 * The server runs every panel's query once, as the person creating the snapshot and with their
 * boundary, and stores the results. Opening the link never runs a query and never reads live
 * data. The token is shown once; only its SHA-256 is stored.
 */

export const dashboardSnapshotLifetimes = ['1h', '24h', '7d', '30d'] as const;
export type DashboardSnapshotLifetime = (typeof dashboardSnapshotLifetimes)[number];

export const DASHBOARD_SNAPSHOT_LIFETIME_MS: Record<DashboardSnapshotLifetime, number> = {
	'1h': 3_600_000,
	'24h': 86_400_000,
	'7d': 7 * 86_400_000,
	'30d': 30 * 86_400_000,
};

/** Rows kept per panel, and lines per Logs panel. */
export const DASHBOARD_SNAPSHOT_MAX_ROWS = 2_000;
export const DASHBOARD_SNAPSHOT_MAX_LOG_LINES = 100;
/** Stored data per snapshot, bytes of JSON. */
export const DASHBOARD_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
/** Live (unrevoked, unexpired) snapshots per dashboard. */
export const DASHBOARD_SNAPSHOT_MAX_LIVE = 50;

export const dashboardSnapshotCreateSchema = z.object({
	/** Panels to freeze; empty or absent means every panel. */
	panelIds: z.array(z.string().min(1).max(64)).max(100).default([]),
	/** Absolute ISO bounds the client resolved (`now-6h` → timestamps), as for a query. */
	range: z.object({ from: z.string().max(64), to: z.string().max(64) }),
	variables: queryVariablesSchema.default({}),
	expiresIn: z.enum(dashboardSnapshotLifetimes).default('24h'),
	/** A title for the shared page; defaults to the dashboard's. */
	title: z.string().trim().max(200).optional(),
});
export type DashboardSnapshotCreateInput = z.input<typeof dashboardSnapshotCreateSchema>;

/** One frozen panel. `result` for charts, `records` for Logs panels, `text` for text panels. */
export interface DashboardSnapshotPanel {
	panel: DashboardPanel;
	result?: QueryResult;
	records?: LogRecord[];
	/** Markdown with variables already substituted. */
	text?: string;
	/** The query failed when the snapshot was taken. */
	error?: string;
}

/** What the share link shows (no ids, no org name, no author). */
export interface DashboardSnapshotView {
	title: string;
	createdAt: string;
	expiresAt: string;
	range: { from: string; to: string };
	panels: DashboardSnapshotPanel[];
	/** Display names for id dimensions in the frozen results. */
	names: ObservabilitySchema['names'];
}

/** A snapshot as its dashboard's editors see it (never the token). */
export interface DashboardSnapshotSummary {
	id: string;
	dashboardId: string;
	title: string;
	panelCount: number;
	createdBy: string | null;
	createdByName: string | null;
	createdAt: string;
	expiresAt: string;
	revokedAt: string | null;
	status: 'live' | 'expired' | 'revoked';
	views: number;
	lastViewedAt: string | null;
}

/** Answer to a create: the only time the link is ever returned. */
export interface DashboardSnapshotCreated {
	snapshot: DashboardSnapshotSummary;
	url: string;
}

export function dashboardSnapshotPath(token: string): string {
	return `/share/dashboards/${encodeURIComponent(token)}`;
}

/**
 * `$name` / `${name}` in panel titles and text panels, replaced by the variables' values (joined
 * with `, `; the "All" marker reads as All). The same rule as the dashboard page's.
 */
export function interpolateDashboardText(text: string, values: Record<string, string | string[]>): string {
	if (!text.includes('$')) return text;
	return text.replace(/\$\{([a-z][a-z0-9_]*)\}|\$([a-z][a-z0-9_]*)/g, (match, braced: string | undefined, bare: string | undefined) => {
		const value = values[(braced ?? bare)!];
		if (value === undefined) return match;
		const list = Array.isArray(value) ? value : [value];
		return list.includes('$__all') ? 'All' : list.join(', ');
	});
}

/** Keep only the display names for ids that appear in the frozen results (a link shows no more). */
export function snapshotNames(
	panels: ReadonlyArray<Pick<DashboardSnapshotPanel, 'result'>>,
	names: ObservabilitySchema['names'],
): ObservabilitySchema['names'] {
	const seen = new Set<string>();
	for (const panel of panels) for (const row of panel.result?.rows ?? []) for (const cell of row) if (typeof cell === 'string') seen.add(cell);
	const pick = (map: Record<string, string>) => Object.fromEntries(Object.entries(map).filter(([id]) => seen.has(id)));
	return { project: pick(names.project), database: pick(names.database), storage: pick(names.storage), broker: pick(names.broker) };
}
