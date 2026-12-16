import {
	DASHBOARD_SNAPSHOT_LIFETIME_MS,
	DASHBOARD_SNAPSHOT_MAX_BYTES,
	DASHBOARD_SNAPSHOT_MAX_LIVE,
	DASHBOARD_SNAPSHOT_MAX_LOG_LINES,
	DASHBOARD_SNAPSHOT_MAX_ROWS,
	builderLogsOf,
	dashboardSnapshotCreateSchema,
	dashboardSnapshotPath,
	interpolateDashboardText,
	logsBuilderOf,
	snapshotNames,
	type DashboardPanel,
	type DashboardSnapshotCreated,
	type DashboardSnapshotCreateInput,
	type DashboardSnapshotPanel,
	type DashboardSnapshotSummary,
	type DashboardSnapshotView,
	type ObservabilitySchema,
	type Principal,
	type QueryResult,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { CoreError, NotFoundError, ValidationError } from './errors.ts';
import type { ObservabilityService } from './observability.ts';
import { newId, parseJson, randomToken, sha256Hex } from './util.ts';

/**
 * Dashboard snapshots (D433): the panels' data frozen at one moment, behind an expiring,
 * revocable link that needs no account.
 *
 * Every query runs once, as the person taking the snapshot (their project boundary, their log
 * access), and the results are stored. Opening the link reads only the stored JSON. Only the
 * token's SHA-256 is kept, so the link is shown once. Rows are deleted 7 days after they expire or
 * are revoked; until then their editors still see them listed as expired/revoked.
 */

const PURGE_AFTER_MS = 7 * 86_400_000;

interface SnapshotRow {
	id: string;
	org_id: string;
	dashboard_id: string;
	title: string;
	token_hash: string;
	data_json: string;
	panel_count: number;
	range_from: number;
	range_to: number;
	created_by: string | null;
	created_at: number;
	expires_at: number;
	revoked_at: number | null;
	revoked_by: string | null;
	views: number;
	last_viewed_at: number | null;
}

/** What is stored: the view without its timestamps (those come from the row). */
type StoredSnapshot = Pick<DashboardSnapshotView, 'range' | 'panels' | 'names'>;

/** Points per series for a frozen panel: roughly a point per 25 px of the panel's width. */
function snapshotPoints(panel: DashboardPanel): number {
	return Math.max(50, Math.min(1_000, panel.gridPos.w * 60));
}

function capResult(result: QueryResult): QueryResult {
	if (result.rows.length <= DASHBOARD_SNAPSHOT_MAX_ROWS) return result;
	return {
		...result,
		rows: result.rows.slice(0, DASHBOARD_SNAPSHOT_MAX_ROWS),
		truncated: true,
		notice: `The snapshot keeps the first ${DASHBOARD_SNAPSHOT_MAX_ROWS} rows.`,
	};
}

export class DashboardSnapshotService {
	constructor(
		private readonly ctx: CoreContext,
		private readonly observability: ObservabilityService,
	) {}

	#status(row: Pick<SnapshotRow, 'revoked_at' | 'expires_at'>, now: number): DashboardSnapshotSummary['status'] {
		if (row.revoked_at !== null) return 'revoked';
		return row.expires_at <= now ? 'expired' : 'live';
	}

	#summary(row: SnapshotRow, names: Map<string, string>, now: number): DashboardSnapshotSummary {
		return {
			id: row.id,
			dashboardId: row.dashboard_id,
			title: row.title,
			panelCount: row.panel_count,
			createdBy: row.created_by,
			createdByName: row.created_by ? (names.get(row.created_by) ?? null) : null,
			createdAt: new Date(row.created_at).toISOString(),
			expiresAt: new Date(row.expires_at).toISOString(),
			revokedAt: row.revoked_at === null ? null : new Date(row.revoked_at).toISOString(),
			status: this.#status(row, now),
			views: row.views,
			lastViewedAt: row.last_viewed_at === null ? null : new Date(row.last_viewed_at).toISOString(),
		};
	}

	#userNames(ids: Array<string | null>): Map<string, string> {
		const unique = [...new Set(ids.filter((id): id is string => id !== null))];
		if (unique.length === 0) return new Map();
		try {
			const rows = this.ctx.sqlite
				.query<{ id: string; name: string }, string[]>(`SELECT id, name FROM "user" WHERE id IN (${unique.map(() => '?').join(', ')})`)
				.all(...unique);
			return new Map(rows.map((row) => [row.id, row.name]));
		} catch {
			return new Map();
		}
	}

	/** Drop rows a week past their expiry or revocation. Cheap; runs on create and list. */
	purge(now = this.ctx.now()): number {
		return this.ctx.sqlite.run(
			`DELETE FROM observability_dashboard_snapshots WHERE COALESCE(revoked_at, expires_at) < ? OR expires_at < ?`,
			[now - PURGE_AFTER_MS, now - PURGE_AFTER_MS],
		).changes;
	}

	/** The dashboard, checked for edit rights: a snapshot publishes its data, so it needs them. */
	#editable(principal: Principal, dashboardId: string) {
		const dashboard = this.observability.get(principal, dashboardId);
		if (!dashboard.canEdit)
			throw new CoreError('forbidden', 'Only the dashboard’s author or an org owner/admin can share snapshots of it.', 403);
		return dashboard;
	}

	async create(principal: Principal, dashboardId: string, raw: DashboardSnapshotCreateInput): Promise<DashboardSnapshotCreated> {
		const input = dashboardSnapshotCreateSchema.parse(raw);
		const dashboard = this.#editable(principal, dashboardId);
		const now = this.ctx.now();
		this.purge(now);
		const live =
			this.ctx.sqlite
				.query<{ n: number }, [string, string, number]>(
					`SELECT COUNT(*) AS n FROM observability_dashboard_snapshots WHERE org_id = ? AND dashboard_id = ? AND revoked_at IS NULL AND expires_at > ?`,
				)
				.get(principal.orgId, dashboard.id, now)?.n ?? 0;
		if (live >= DASHBOARD_SNAPSHOT_MAX_LIVE)
			throw new ValidationError(`This dashboard already has ${live} live snapshot links. Revoke some first.`);

		const fromMs = Date.parse(input.range.from);
		const toMs = Date.parse(input.range.to);
		if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs)
			throw new ValidationError('range.from and range.to must be ISO timestamps, from before to.');

		const wanted = new Set(input.panelIds);
		const panels = dashboard.spec.panels.filter((panel) => wanted.size === 0 || wanted.has(panel.id));
		if (panels.length === 0) throw new ValidationError('None of those panels are on this dashboard.');

		const frozen: DashboardSnapshotPanel[] = [];
		for (const source of panels) {
			const panel: DashboardPanel = { ...source, title: interpolateDashboardText(source.title, input.variables) };
			if (panel.viz === 'text') {
				frozen.push({ panel, text: interpolateDashboardText(String(panel.options?.text ?? ''), input.variables) });
				continue;
			}
			try {
				if (panel.viz === 'logs') {
					const builder = logsBuilderOf(panel.query);
					if (!builder) {
						frozen.push({ panel, error: 'A Logs panel needs a log query.' });
						continue;
					}
					const logs = builderLogsOf(builder);
					const page = await this.ctx.logExplorer.search(principal, {
						q: logs.q,
						scopes: logs.scopes,
						from: Math.floor(fromMs),
						to: Math.floor(toMs),
						limit: DASHBOARD_SNAPSHOT_MAX_LOG_LINES,
						order: 'desc',
					});
					frozen.push({ panel, records: page.records.slice(0, DASHBOARD_SNAPSHOT_MAX_LOG_LINES) });
					continue;
				}
				if (!panel.query) {
					frozen.push({ panel, error: 'This panel has no query.' });
					continue;
				}
				const result = await this.observability.query(principal, {
					query: panel.query,
					range: input.range,
					maxDataPoints: snapshotPoints(panel),
					variables: input.variables,
				});
				frozen.push({ panel, result: capResult({ ...result, sql: '' }) });
			} catch (error) {
				frozen.push({ panel, error: error instanceof Error ? error.message : 'The query failed.' });
			}
		}

		const allNames: ObservabilitySchema['names'] = (await this.observability.schema(principal)).names;
		const stored: StoredSnapshot = {
			range: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() },
			panels: frozen,
			names: snapshotNames(frozen, allNames),
		};
		const json = JSON.stringify(stored);
		if (Buffer.byteLength(json) > DASHBOARD_SNAPSHOT_MAX_BYTES)
			throw new ValidationError(
				`The snapshot would be ${(Buffer.byteLength(json) / 1_048_576).toFixed(1)} MiB; the limit is ${DASHBOARD_SNAPSHOT_MAX_BYTES / 1_048_576} MiB. Pick fewer panels or a shorter range.`,
			);

		const id = newId('snap_');
		const token = randomToken(32);
		const title = input.title?.trim() || dashboard.title;
		const expiresAt = now + DASHBOARD_SNAPSHOT_LIFETIME_MS[input.expiresIn];
		this.ctx.sqlite.run(
			`INSERT INTO observability_dashboard_snapshots
				(id, org_id, dashboard_id, title, token_hash, data_json, panel_count, range_from, range_to, created_by, created_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[id, principal.orgId, dashboard.id, title, sha256Hex(token), json, frozen.length, fromMs, toMs, principal.userId, now, expiresAt],
		);
		this.ctx.audit.record({
			principal,
			action: 'dashboard.snapshot_create',
			resource: 'dashboard',
			resourceId: dashboard.id,
			args: { snapshot: id, panels: frozen.length, expiresIn: input.expiresIn },
			result: 'ok',
		});
		const row = this.#row(principal, dashboard.id, id);
		return {
			snapshot: this.#summary(row, this.#userNames([row.created_by]), now),
			url: `${this.ctx.config.platformOrigin.replace(/\/$/, '')}${dashboardSnapshotPath(token)}`,
		};
	}

	#row(principal: Principal, dashboardId: string, id: string): SnapshotRow {
		const row = this.ctx.sqlite
			.query<SnapshotRow, [string, string, string]>(
				`SELECT * FROM observability_dashboard_snapshots WHERE org_id = ? AND dashboard_id = ? AND id = ?`,
			)
			.get(principal.orgId, dashboardId, id);
		if (!row) throw new NotFoundError('Snapshot');
		return row;
	}

	list(principal: Principal, dashboardId: string): DashboardSnapshotSummary[] {
		const dashboard = this.#editable(principal, dashboardId);
		const now = this.ctx.now();
		this.purge(now);
		const rows = this.ctx.sqlite
			.query<SnapshotRow, [string, string]>(
				`SELECT * FROM observability_dashboard_snapshots WHERE org_id = ? AND dashboard_id = ? ORDER BY created_at DESC`,
			)
			.all(principal.orgId, dashboard.id);
		const names = this.#userNames(rows.map((row) => row.created_by));
		return rows.map((row) => this.#summary(row, names, now));
	}

	revoke(principal: Principal, dashboardId: string, id: string): DashboardSnapshotSummary {
		const dashboard = this.#editable(principal, dashboardId);
		const row = this.#row(principal, dashboard.id, id);
		const now = this.ctx.now();
		if (row.revoked_at === null) {
			this.ctx.sqlite.run(`UPDATE observability_dashboard_snapshots SET revoked_at = ?, revoked_by = ? WHERE id = ?`, [now, principal.userId, id]);
			this.ctx.audit.record({
				principal,
				action: 'dashboard.snapshot_revoke',
				resource: 'dashboard',
				resourceId: dashboard.id,
				args: { snapshot: id },
				result: 'ok',
			});
		}
		const updated = this.#row(principal, dashboard.id, id);
		return this.#summary(updated, this.#userNames([updated.created_by]), now);
	}

	/**
	 * Open a share link. No principal: the token is the capability. Refuses expired and revoked
	 * links with 410 (the same answer for both, so a link's history is not disclosed), and an
	 * unknown token with 404. Counts the view.
	 */
	view(token: string): DashboardSnapshotView {
		if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) throw new NotFoundError('Snapshot');
		const row = this.ctx.sqlite
			.query<SnapshotRow, [string]>(`SELECT * FROM observability_dashboard_snapshots WHERE token_hash = ?`)
			.get(sha256Hex(token));
		if (!row) throw new NotFoundError('Snapshot');
		const now = this.ctx.now();
		if (this.#status(row, now) !== 'live') throw new CoreError('gone', 'This snapshot link has expired or was revoked.', 410);
		if (!this.ctx.orgs.isActive(row.org_id)) throw new CoreError('gone', 'This snapshot link has expired or was revoked.', 410);
		this.ctx.sqlite.run(`UPDATE observability_dashboard_snapshots SET views = views + 1, last_viewed_at = ? WHERE id = ?`, [now, row.id]);
		const stored = parseJson<StoredSnapshot>(row.data_json, {
			range: { from: new Date(row.range_from).toISOString(), to: new Date(row.range_to).toISOString() },
			panels: [],
			names: { project: {}, database: {}, storage: {}, broker: {} },
		});
		return {
			title: row.title,
			createdAt: new Date(row.created_at).toISOString(),
			expiresAt: new Date(row.expires_at).toISOString(),
			range: stored.range,
			panels: stored.panels,
			names: stored.names,
		};
	}
}
