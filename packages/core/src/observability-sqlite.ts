import type { BuilderSpec, DatasetInfo, FieldKind, FieldUnit, Principal, QueryColumn, QueryResult, QueryVariables } from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { CoreError, ValidationError } from './errors.ts';
import { autoInterval, defaultAlias, resolveValue } from './observability-query.ts';

/**
 * Dashboard datasets answered from SQLite instead of the telemetry store (D432), so they work on
 * a light install without ClickHouse:
 *
 * - `app_errors`: app error events from the exact hourly counts (`app_error_hourly`), plus new and
 *   regressed issues by when they happened (docs/APP-ERRORS.md §7). Hourly resolution.
 * - `nodes`: each node's last heartbeat and its reported CPU, memory and data-disk numbers
 *   (`nodes.stats_json`, the same values as `yoal_node_*` in docs/METRICS.md). A snapshot: there is
 *   no history, so a time series is one point at the end of the range. Platform admins only.
 *
 * The builder spec is checked against the catalog below, rows are read with fixed SQL scoped to
 * the caller's org (and, for app errors, the projects the caller can read), and grouping and
 * aggregation happen here in memory: these tables are small and bounded by retention.
 */

export const SQLITE_DATASET_NAMES = ['app_errors', 'nodes'] as const;
export type SqliteDatasetName = (typeof SQLITE_DATASET_NAMES)[number];

export function isSqliteDataset(name: string): name is SqliteDatasetName {
	return (SQLITE_DATASET_NAMES as readonly string[]).includes(name);
}

interface Measure {
	name: string;
	label: string;
	kind: FieldKind;
	unit: FieldUnit;
	description?: string;
	/** Derived measures that count distinct values of a fact field instead of summing one. */
	distinctOf?: string;
}

interface SqliteDatasetDef {
	info: DatasetInfo;
	measures: Measure[];
	/** Minimum bucket width, seconds. */
	minIntervalSeconds: number;
	/** No history: a time series is one point at the end of the range. */
	snapshot: boolean;
}

export const SQLITE_DATASETS: Record<SqliteDatasetName, SqliteDatasetDef> = {
	app_errors: {
		info: {
			name: 'app_errors' as never,
			label: 'App errors',
			description:
				'Errors your apps report to the Errors service (docs/APP-ERRORS.md): events from exact hourly counts, plus new and regressed issues. Works without ClickHouse.',
			measures: [],
			dimensions: [
				{ name: 'project_id', label: 'Project', idOf: 'project' },
				{ name: 'issue_id', label: 'Issue' },
				{ name: 'level', label: 'Level' },
				{ name: 'environment', label: 'Environment' },
				{ name: 'status', label: 'Status' },
			],
			tables: { minute: 'app_error_hourly', hour: 'app_error_hourly' },
		},
		measures: [
			{ name: 'events', label: 'Events', kind: 'counter', unit: 'short' },
			{ name: 'issues', label: 'Issues with events', kind: 'derived', unit: 'short', distinctOf: 'issue_id', description: 'Distinct issues that had events' },
			{ name: 'new_issues', label: 'New issues', kind: 'counter', unit: 'short', description: 'Issues first seen in the bucket' },
			{ name: 'regressions', label: 'Regressions', kind: 'counter', unit: 'short', description: 'Resolved issues that happened again' },
		],
		minIntervalSeconds: 3_600,
		snapshot: false,
	},
	nodes: {
		info: {
			name: 'nodes' as never,
			label: 'Nodes',
			description:
				'Each node’s last heartbeat and its CPU, memory and data-disk use, as last reported (the yoal_node_* series in docs/METRICS.md). Current values only; platform admins.',
			measures: [],
			dimensions: [
				{ name: 'node', label: 'Node' },
				{ name: 'status', label: 'Status' },
				{ name: 'mode', label: 'Mode' },
			],
			tables: { minute: 'nodes', hour: 'nodes' },
		},
		measures: [
			{ name: 'up', label: 'Online', kind: 'gauge', unit: 'none', description: '1 while the node is online' },
			{ name: 'heartbeat_age_seconds', label: 'Since last heartbeat', kind: 'gauge', unit: 'none', description: 'Seconds since the node last checked in' },
			{ name: 'cpu_percent', label: 'CPU', kind: 'gauge', unit: 'percent' },
			{ name: 'load1', label: 'Load (1 min)', kind: 'gauge', unit: 'short' },
			{ name: 'memory_used_bytes', label: 'Memory used', kind: 'gauge', unit: 'bytes' },
			{ name: 'memory_total_bytes', label: 'Memory', kind: 'gauge', unit: 'bytes' },
			{ name: 'disk_used_bytes', label: 'Disk used', kind: 'gauge', unit: 'bytes' },
			{ name: 'disk_free_bytes', label: 'Disk free', kind: 'gauge', unit: 'bytes' },
			{ name: 'disk_total_bytes', label: 'Disk size', kind: 'gauge', unit: 'bytes' },
			{ name: 'disk_used_ratio', label: 'Disk used (share)', kind: 'gauge', unit: 'percentunit' },
			{ name: 'uptime_seconds', label: 'Uptime', kind: 'gauge', unit: 'none' },
		],
		minIntervalSeconds: 60,
		snapshot: true,
	},
};

export function sqliteDatasetCatalog(): DatasetInfo[] {
	return Object.values(SQLITE_DATASETS).map((def) => ({
		...def.info,
		measures: def.measures.map(({ name, label, kind, unit, description }) => ({ name, label, kind, unit, ...(description ? { description } : {}) })),
	}));
}

/** One row of input: when, its dimension values and its measure values. */
export interface DatasetFact {
	ts: number;
	dims: Record<string, string>;
	values: Record<string, number>;
}

/** Check a spec against the catalog. Throws ValidationError with a message an agent can act on. */
export function validateSqliteSpec(spec: BuilderSpec): SqliteDatasetDef {
	if (!isSqliteDataset(spec.dataset)) throw new ValidationError(`Unknown dataset ${spec.dataset}`);
	const def = SQLITE_DATASETS[spec.dataset];
	const dimensions = new Set(def.info.dimensions.map((dimension) => dimension.name));
	const measures = new Set(def.measures.map((measure) => measure.name));
	if (spec.metrics.length === 0 && spec.groupBy.length === 0) throw new ValidationError('Pick at least one metric or group-by field.');
	for (const field of spec.groupBy) if (!dimensions.has(field)) throw new ValidationError(`${field} is not a dimension of ${spec.dataset}.`);
	for (const metric of spec.metrics) if (!measures.has(metric.field)) throw new ValidationError(`${metric.field} is not a measure of ${spec.dataset}.`);
	for (const filter of spec.filters) if (!dimensions.has(filter.field)) throw new ValidationError(`Filters apply to dimensions; ${filter.field} is not one of ${spec.dataset}.`);
	return def;
}

function matches(spec: BuilderSpec, fact: DatasetFact, variables: QueryVariables): boolean {
	for (const filter of spec.filters) {
		const value = resolveValue(filter.value, variables);
		if (value === null) continue;
		const actual = fact.dims[filter.field] ?? '';
		const list = Array.isArray(value) ? value.map(String) : [String(value)];
		switch (filter.op) {
			case 'eq':
			case 'in':
				if (!list.includes(actual)) return false;
				break;
			case 'neq':
			case 'nin':
				if (list.includes(actual)) return false;
				break;
			case 'contains':
				if (!actual.toLowerCase().includes((list[0] ?? '').toLowerCase())) return false;
				break;
			default: {
				const a = Number(actual);
				const b = Number(list[0]);
				const compare = Number.isFinite(a) && Number.isFinite(b) ? a - b : actual.localeCompare(list[0] ?? '');
				if (filter.op === 'gt' && !(compare > 0)) return false;
				if (filter.op === 'gte' && !(compare >= 0)) return false;
				if (filter.op === 'lt' && !(compare < 0)) return false;
				if (filter.op === 'lte' && !(compare <= 0)) return false;
			}
		}
	}
	return true;
}

/**
 * Group and aggregate facts the way the ClickHouse compiler would: a `time` column first for a
 * time series, then the group-by dimensions, then one column per metric. Pure (tested).
 */
export function aggregateFacts(
	spec: BuilderSpec,
	facts: readonly DatasetFact[],
	options: { fromMs: number; toMs: number; maxDataPoints: number; variables: QueryVariables },
): QueryResult {
	const started = performance.now();
	const def = validateSqliteSpec(spec);
	const measures = new Map(def.measures.map((measure) => [measure.name, measure]));
	const rangeSeconds = Math.max(1, Math.floor((options.toMs - options.fromMs) / 1000));
	const timeSeries = spec.timeSeries && spec.metrics.length > 0;
	const fixed: Record<string, number> = { '1m': 60, '5m': 300, '15m': 900, '30m': 1_800, '1h': 3_600, '6h': 21_600, '12h': 43_200, '1d': 86_400 };
	let intervalSeconds = spec.interval === 'auto' ? autoInterval(rangeSeconds, options.maxDataPoints, def.minIntervalSeconds) : (fixed[spec.interval] ?? 3_600);
	let notice: string | undefined;
	if (intervalSeconds < def.minIntervalSeconds) {
		intervalSeconds = def.minIntervalSeconds;
		notice = `${def.info.label} are counted per hour, so this panel uses hourly buckets.`;
	}
	if (def.snapshot && timeSeries) notice = `${def.info.label} have no history here; this is the current value.`;
	const step = intervalSeconds * 1000;

	// Facts that carry none of the requested measures (a new-issue marker when only events are
	// asked for) would only add empty groups.
	const wanted = new Set(spec.metrics.map((metric) => measures.get(metric.field)?.distinctOf ? 'events' : metric.field));
	const groups = new Map<string, { time: number | null; dims: string[]; facts: DatasetFact[] }>();
	for (const fact of facts) {
		if (!matches(spec, fact, options.variables)) continue;
		if (wanted.size > 0 && !Object.keys(fact.values).some((name) => wanted.has(name))) continue;
		const time = timeSeries ? (def.snapshot ? Math.floor(options.toMs / step) * step : Math.floor(fact.ts / step) * step) : null;
		const dims = spec.groupBy.map((field) => fact.dims[field] ?? '');
		const key = JSON.stringify([time, dims]);
		let group = groups.get(key);
		if (!group) groups.set(key, (group = { time, dims, facts: [] }));
		group.facts.push(fact);
	}

	const aliases = new Set<string>(['time', ...spec.groupBy]);
	const metricColumns = spec.metrics.map((metric) => {
		const measure = measures.get(metric.field)!;
		const base = metric.alias ?? defaultAlias(metric, measure.kind);
		let alias = base;
		for (let n = 2; aliases.has(alias); n++) alias = `${base}_${n}`;
		aliases.add(alias);
		return { metric, measure, alias };
	});
	const rateSeconds = timeSeries ? intervalSeconds : rangeSeconds;
	const valueOf = (group: { facts: DatasetFact[] }, measure: Measure, agg: BuilderSpec['metrics'][number]['agg']): number | null => {
		if (measure.distinctOf) {
			const seen = new Set<string>();
			for (const fact of group.facts) {
				const value = fact.dims[measure.distinctOf];
				if (value && (fact.values['events'] ?? 0) > 0) seen.add(value);
			}
			return seen.size;
		}
		const points = group.facts.filter((fact) => measure.name in fact.values).map((fact) => ({ ts: fact.ts, value: fact.values[measure.name]! }));
		if (agg === 'count') return points.length;
		if (points.length === 0) return measure.kind === 'counter' ? 0 : null;
		const values = points.map((point) => point.value);
		const sum = values.reduce((total, value) => total + value, 0);
		switch (agg) {
			case 'avg':
				return sum / values.length;
			case 'min':
				return Math.min(...values);
			case 'max':
				return Math.max(...values);
			case 'last':
				return points.reduce((latest, point) => (point.ts >= latest.ts ? point : latest)).value;
			case 'rate':
				return sum / rateSeconds;
			default:
				// Gauges summed across nodes (disk used in total); counters summed over time.
				return sum;
		}
	};

	let rows = [...groups.values()].map((group) => [
		...(timeSeries ? [group.time] : []),
		...group.dims,
		...metricColumns.map(({ measure, metric }) => valueOf(group, measure, metric.agg)),
	]) as Array<Array<string | number | null>>;
	if (timeSeries) rows.sort((a, b) => Number(a[0]) - Number(b[0]) || String(a.slice(1)).localeCompare(String(b.slice(1))));
	else if (spec.orderBy) {
		const index = [...spec.groupBy, ...metricColumns.map((column) => column.alias)].indexOf(spec.orderBy.field);
		if (index >= 0) {
			const sign = spec.orderBy.dir === 'asc' ? 1 : -1;
			rows.sort((a, b) => {
				const x = a[index];
				const y = b[index];
				return typeof x === 'number' && typeof y === 'number' ? (x - y) * sign : String(x ?? '').localeCompare(String(y ?? '')) * sign;
			});
		}
	} else if (metricColumns.length > 0) {
		const index = spec.groupBy.length;
		rows.sort((a, b) => Number(b[index] ?? 0) - Number(a[index] ?? 0));
	}
	if (spec.limit) rows = rows.slice(0, spec.limit);
	const columns: QueryColumn[] = [
		...(timeSeries ? [{ name: 'time', type: "DateTime('UTC')", kind: 'time' as const }] : []),
		...spec.groupBy.map((name) => ({ name, type: 'String', kind: 'string' as const })),
		...metricColumns.map(({ alias }) => ({ name: alias, type: 'Float64', kind: 'number' as const })),
	];
	return {
		columns,
		rows,
		sql: `-- ${def.info.label} (SQLite): ${spec.metrics.map((metric) => `${metric.agg}(${metric.field})`).join(', ') || 'distinct'}${spec.groupBy.length ? ` by ${spec.groupBy.join(', ')}` : ''}`,
		intervalSeconds,
		resolution: null,
		stats: { elapsedMs: Math.round(performance.now() - started), rowsRead: facts.length, bytesRead: 0 },
		truncated: false,
		...(notice ? { notice } : {}),
	};
}

const HOUR = 3_600_000;

/**
 * App error facts the caller may read, for `[fromMs, toMs]`.
 *
 * With `prorate` (alerts, D435) each hour's events are scaled by how much of the hour falls in the
 * window, so a 5-minute window over hourly counts is an estimate rather than the whole hour; the
 * current hour's count so far is spread over the part of it that has passed.
 */
export function appErrorFacts(
	ctx: CoreContext,
	principal: Principal,
	fromMs: number,
	toMs: number,
	visibleProjects: Set<string>,
	options: { prorate?: boolean } = {},
): DatasetFact[] {
	const orgWide = ctx.iam.can(principal, 'project:read', { type: 'org' });
	const allowed = (projectId: string): boolean => visibleProjects.has(projectId) || (projectId.startsWith('ext_') && orgWide);
	const facts: DatasetFact[] = [];
	const events = ctx.sqlite
		.query<{ hour: number; n: number; issue_id: string; project_id: string; level: string; environment: string; status: string }, [string, number, number]>(
			`SELECT h.hour AS hour, h.count AS n, i.id AS issue_id, i.project_id AS project_id, i.level AS level, i.environment AS environment, i.status AS status
			 FROM app_error_hourly h JOIN app_error_issues i ON i.id = h.issue_id JOIN app_error_projects p ON p.project_id = i.project_id
			 WHERE p.org_id = ? AND h.hour >= ? AND h.hour <= ?`,
		)
		.all(principal.orgId, Math.floor(fromMs / HOUR) * HOUR, toMs);
	const now = ctx.now();
	for (const row of events) {
		if (!allowed(row.project_id)) continue;
		const n = options.prorate ? row.n * hourShare(row.hour, fromMs, toMs, now) : row.n;
		if (options.prorate && n <= 0) continue;
		facts.push({
			ts: row.hour,
			dims: { project_id: row.project_id, issue_id: row.issue_id, level: row.level, environment: row.environment, status: row.status },
			values: { events: n },
		});
	}
	const issues = ctx.sqlite
		.query<{ id: string; project_id: string; level: string; environment: string; status: string; first_seen_at: number; regressed_at: number | null }, [string, number, number, number, number]>(
			`SELECT i.id, i.project_id, i.level, i.environment, i.status, i.first_seen_at, i.regressed_at
			 FROM app_error_issues i JOIN app_error_projects p ON p.project_id = i.project_id
			 WHERE p.org_id = ? AND ((i.first_seen_at >= ? AND i.first_seen_at <= ?) OR (i.regressed_at >= ? AND i.regressed_at <= ?))`,
		)
		.all(principal.orgId, fromMs, toMs, fromMs, toMs);
	for (const row of issues) {
		if (!allowed(row.project_id)) continue;
		const dims = { project_id: row.project_id, issue_id: row.id, level: row.level, environment: row.environment, status: row.status };
		if (row.first_seen_at >= fromMs && row.first_seen_at <= toMs) facts.push({ ts: row.first_seen_at, dims, values: { new_issues: 1 } });
		if (row.regressed_at !== null && row.regressed_at >= fromMs && row.regressed_at <= toMs) facts.push({ ts: row.regressed_at, dims, values: { regressions: 1 } });
	}
	return facts;
}

/** The share of an hour bucket's events that fell in `[fromMs, toMs]`, assuming they were spread evenly. */
export function hourShare(hour: number, fromMs: number, toMs: number, now: number): number {
	const end = Math.min(hour + HOUR, Math.max(now, hour + 1));
	const span = end - hour;
	const overlap = Math.min(end, toMs) - Math.max(hour, fromMs);
	return overlap <= 0 ? 0 : Math.min(1, overlap / span);
}

function parseStats(json: string | null): Record<string, unknown> {
	if (!json) return {};
	try {
		const value = JSON.parse(json) as unknown;
		return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/** One fact per node, as of `now`. */
export function nodeFacts(ctx: CoreContext, now: number): DatasetFact[] {
	return ctx.sqlite
		.query<{ name: string; mode: string; status: string; last_heartbeat_at: number | null; stats_json: string | null }, []>(
			'SELECT name, mode, status, last_heartbeat_at, stats_json FROM nodes ORDER BY name',
		)
		.all()
		.map((node) => {
			const stats = parseStats(node.stats_json);
			const num = (key: string): number | undefined => (typeof stats[key] === 'number' && Number.isFinite(stats[key]) ? (stats[key] as number) : undefined);
			const values: Record<string, number> = { up: node.status === 'online' ? 1 : 0 };
			if (node.last_heartbeat_at !== null) values.heartbeat_age_seconds = Math.max(0, Math.round((now - node.last_heartbeat_at) / 1000));
			const set = (name: string, value: number | undefined) => {
				if (value !== undefined) values[name] = value;
			};
			set('cpu_percent', num('cpuPercent'));
			set('load1', num('load1'));
			set('memory_used_bytes', num('memoryBytes'));
			set('memory_total_bytes', num('memoryTotalBytes'));
			set('disk_used_bytes', num('diskUsedBytes'));
			set('disk_free_bytes', num('diskFreeBytes'));
			set('disk_total_bytes', num('diskTotalBytes'));
			set('uptime_seconds', num('uptimeSeconds'));
			const used = num('diskUsedBytes');
			const total = num('diskTotalBytes');
			if (used !== undefined && total) values.disk_used_ratio = used / total;
			return { ts: now, dims: { node: node.name, status: node.status, mode: node.mode }, values };
		});
}

/** Run a SQLite dataset spec for a dashboard panel (or an alert) as `principal`. */
export function runSqliteDatasetQuery(
	ctx: CoreContext,
	principal: Principal,
	spec: BuilderSpec,
	range: { fromMs: number; toMs: number; maxDataPoints: number; variables: QueryVariables },
	visibleProjects: Set<string>,
): QueryResult {
	validateSqliteSpec(spec);
	let facts: DatasetFact[];
	if (spec.dataset === 'nodes') {
		if (!ctx.platformIam.canView(principal))
			throw new CoreError('forbidden', 'Node metrics are for platform admins: they describe the whole platform, not your organisation.', 403);
		facts = nodeFacts(ctx, ctx.now());
	} else facts = appErrorFacts(ctx, principal, range.fromMs, range.toMs, visibleProjects);
	return aggregateFacts(spec, facts, range);
}
