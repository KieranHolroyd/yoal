import { logAlertQuery } from './alerts.ts';
import type { LogSavedQuery } from './log-record.ts';
import { parseLogQuery } from './log-query.ts';
import { logsBuilderFromQuery } from './observability-logs.ts';
import type { PanelDraft } from './observability-templates.ts';

/**
 * "Pin to dashboard" for a saved log query (docs/LOGS.md §7.2, D431). The panel is built from the
 * same `logs` builder JSON the Explorer's own "Add to dashboard" uses, so a pinned query and an
 * added one are indistinguishable:
 *
 * - a `| stats …` query becomes a chart (`logsBuilderFromQuery`: time series when grouped by
 *   `bin()`, else a bar or stat);
 * - a plain filter becomes a Logs panel of the newest matching lines (`logAlertQuery`'s builder);
 * - any other pipe stage (`| patterns`, `| dedup`) cannot be shown on a dashboard and is an error.
 *
 * Scopes are copied as saved. They are a bookmark, never a grant: the panel still reads through
 * each viewer's own log boundary.
 */
export function savedQueryPanelDraft(
	saved: Pick<LogSavedQuery, 'name' | 'q' | 'scopes'>,
	title?: string,
): { ok: true; draft: PanelDraft } | { ok: false; error: string } {
	const parsed = parseLogQuery(saved.q);
	if (!parsed.ok) return { ok: false, error: parsed.error.message };
	const name = (title?.trim() || saved.name).slice(0, 200);
	if (parsed.ast.pipes.length === 0)
		return { ok: true, draft: { title: name, viz: 'logs', size: 'full', query: logAlertQuery({ q: saved.q, scopes: saved.scopes }) } };
	const chart = logsBuilderFromQuery(saved.q, saved.scopes);
	if (!chart.ok) return { ok: false, error: chart.error };
	return { ok: true, draft: { title: name, viz: chart.viz, query: { mode: 'builder', builder: chart.builder } } };
}

/** A saved query's time range as a dashboard time (`now-1h`), for a dashboard made by pinning. */
export function savedQueryDashboardTime(saved: Pick<LogSavedQuery, 'range'>): { from: string; to: string } {
	if ('relative' in saved.range) return { from: `now-${saved.range.relative}`, to: 'now' };
	return { from: new Date(saved.range.from).toISOString(), to: new Date(saved.range.to).toISOString() };
}
