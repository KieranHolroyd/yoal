import type { Database } from 'bun:sqlite';
import type {
	TelemetryInterval,
	TimeInput,
	TrafficBreakdownRow,
	TrafficReport,
	TrafficSeriesPoint,
	TrafficTopEntry,
	TrafficTotals,
} from './telemetry.ts';

/**
 * Traffic estimated from edge `access` records in `log_records`, for installs without ClickHouse
 * (D438, docs/METRICS.md).
 *
 * The edge ships every response outside 2xx/3xx and a sample of 2xx/3xx at the route's
 * `edgeSampleRate` (D248, D251), so a 2xx/3xx line counts `1 / rate` requests and everything else
 * counts once. Latency percentiles are weighted the same way. Referrers are not in access records,
 * so `topReferrers` is always empty. The answer is an estimate: a rate changed inside the range is
 * read at today's value, and log retention or quotas can drop lines.
 */

export interface AccessTrafficQuery {
	/** Projects to read; an empty list matches nothing. */
	projectIds: string[];
	/**
	 * The org that owns `projectIds`. Lets the query use `log_records_org_ts_idx` (org, ts) instead
	 * of scanning every org's lines in the window; omit it and the query is unscoped.
	 */
	orgId?: string;
	/** Only this host (the `site:<host>` stream). */
	host?: string;
	from: TimeInput;
	to: TimeInput;
	interval: TelemetryInterval;
	/** How many paths to return (default 10). */
	topLimit?: number;
}

export interface AccessTrafficResult {
	report: TrafficReport;
	/** Access lines read (before weighting). */
	lines: number;
	/** True when the row cap cut off the oldest lines in the range. */
	truncated: boolean;
}

/** Rows read for one estimate; past this the oldest lines in the range are left out. */
export const MAX_ACCESS_TRAFFIC_ROWS = 200_000;
const MAX_SERIES_POINTS = 20_000;

interface Group {
	requests: number;
	bytes: number;
	status2xx: number;
	status3xx: number;
	status4xx: number;
	status5xx: number;
	/** [durationMs, weight] pairs for weighted percentiles. */
	durations: [number, number][];
}

function group(): Group {
	return { requests: 0, bytes: 0, status2xx: 0, status3xx: 0, status4xx: 0, status5xx: 0, durations: [] };
}

function toMs(value: TimeInput): number {
	const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
	if (!Number.isFinite(ms)) throw new Error(`Invalid timestamp: ${String(value)}`);
	return ms;
}

/** The smallest duration whose cumulative weight reaches `q` of the total. */
export function weightedPercentile(values: [number, number][], q: number): number {
	return weightedPercentiles(values, [q])[0]!;
}

/** Several quantiles of one list, sorting it once. Same results as `weightedPercentile` per quantile. */
function weightedPercentiles(values: [number, number][], quantiles: readonly number[]): number[] {
	if (values.length === 0) return quantiles.map(() => 0);
	const sorted = [...values].sort((a, b) => a[0] - b[0]);
	const total = sorted.reduce((sum, [, weight]) => sum + weight, 0);
	if (total <= 0) return quantiles.map(() => 0);
	return quantiles.map((q) => {
		const target = q * total;
		let seen = 0;
		for (const [value, weight] of sorted) {
			seen += weight;
			if (seen >= target) return value;
		}
		return sorted[sorted.length - 1]![0];
	});
}

function add(target: Group, status: number, weight: number, bytes: number, duration: number): void {
	target.requests += weight;
	target.bytes += bytes * weight;
	if (status >= 200 && status < 300) target.status2xx += weight;
	else if (status >= 300 && status < 400) target.status3xx += weight;
	else if (status >= 400 && status < 500) target.status4xx += weight;
	else if (status >= 500 && status < 600) target.status5xx += weight;
	target.durations.push([duration, weight]);
}

function totals(value: Group): TrafficTotals {
	const [durationP50Ms, durationP95Ms] = weightedPercentiles(value.durations, [0.5, 0.95]);
	return {
		requests: Math.round(value.requests),
		bytes: Math.round(value.bytes),
		status2xx: Math.round(value.status2xx),
		status3xx: Math.round(value.status3xx),
		status4xx: Math.round(value.status4xx),
		status5xx: Math.round(value.status5xx),
		durationP50Ms: durationP50Ms!,
		durationP95Ms: durationP95Ms!,
	};
}

function breakdown(map: Map<string, Group>): TrafficBreakdownRow[] {
	return [...map.entries()]
		.map(([key, value]) => {
			return {
				key,
				requests: Math.round(value.requests),
				bytes: Math.round(value.bytes),
				status4xx: Math.round(value.status4xx),
				status5xx: Math.round(value.status5xx),
				durationP95Ms: weightedPercentile(value.durations, 0.95),
			};
		})
		.sort((a, b) => b.requests - a.requests);
}

/**
 * Build a traffic report from access lines. `sampleRate(projectId)` is the 2xx/3xx share the edge
 * ships for that project; a rate of 0 means no 2xx/3xx lines exist, so none are counted.
 */
export function trafficFromAccessLogs(
	sqlite: Database,
	query: AccessTrafficQuery,
	sampleRate: (projectId: string) => number,
): AccessTrafficResult {
	const empty: TrafficReport = {
		totals: totals(group()),
		series: [],
		hosts: [],
		projects: [],
		topPaths: [],
		topReferrers: [],
	};
	const fromMs = toMs(query.from);
	const toMsValue = toMs(query.to);
	if (query.projectIds.length === 0 || toMsValue < fromMs) return { report: empty, lines: 0, truncated: false };

	const where = ["source = 'access'", "scope_kind = 'project'", 'ts >= ?', 'ts <= ?', 'project_id IN (SELECT value FROM json_each(?))'];
	const params: (string | number)[] = [fromMs, toMsValue, JSON.stringify(query.projectIds)];
	if (query.orgId !== undefined) {
		// Lines ingested without an org carry '' and still belong to these projects.
		where.unshift("org_id IN (?, '')");
		params.unshift(query.orgId);
	}
	if (query.host) {
		where.push('stream = ?');
		params.push(`site:${query.host}`);
	}
	const rows = sqlite
		.query<{ ts: number; project_id: string; stream: string | null; status: unknown; duration: unknown; bytes: unknown; path: unknown }, (string | number)[]>(
			`SELECT ts, project_id, stream,
			   json_extract(attributes, '$."http.status"') AS status,
			   json_extract(attributes, '$.duration_ms') AS duration,
			   json_extract(attributes, '$.bytes') AS bytes,
			   json_extract(attributes, '$."http.path"') AS path
			 FROM log_records WHERE ${where.join(' AND ')}
			 ORDER BY ts DESC LIMIT ${MAX_ACCESS_TRAFFIC_ROWS}`,
		)
		.all(...params);
	if (rows.length === 0) return { report: empty, lines: 0, truncated: false };

	const step = query.interval === '1h' ? 3_600_000 : 60_000;
	const rates = new Map<string, number>();
	const all = group();
	const byBucket = new Map<number, Group>();
	const byHost = new Map<string, Group>();
	const byProject = new Map<string, Group>();
	const paths = new Map<string, number>();

	for (const row of rows) {
		const status = Math.trunc(Number(row.status) || 0);
		let rate = rates.get(row.project_id);
		if (rate === undefined) {
			rate = sampleRate(row.project_id);
			rates.set(row.project_id, rate);
		}
		const sampled = status >= 200 && status < 400;
		// A 2xx/3xx line under a zero rate cannot exist; if one does (the rate changed), count it once.
		const weight = sampled && rate > 0 && rate < 1 ? 1 / rate : 1;
		const bytes = Math.max(0, Number(row.bytes) || 0);
		const duration = Math.max(0, Number(row.duration) || 0);
		const bucket = Math.floor(row.ts / step) * step;
		add(all, status, weight, bytes, duration);
		add(byBucket.get(bucket) ?? byBucket.set(bucket, group()).get(bucket)!, status, weight, bytes, duration);
		const host = row.stream?.startsWith('site:') ? row.stream.slice(5) : (row.stream ?? 'unknown');
		add(byHost.get(host) ?? byHost.set(host, group()).get(host)!, status, weight, bytes, duration);
		add(byProject.get(row.project_id) ?? byProject.set(row.project_id, group()).get(row.project_id)!, status, weight, bytes, duration);
		if (typeof row.path === 'string' && row.path) paths.set(row.path, (paths.get(row.path) ?? 0) + weight);
	}

	const start = Math.floor(fromMs / step) * step;
	const end = Math.floor(toMsValue / step) * step;
	const count = Math.floor((end - start) / step) + 1;
	let series: TrafficSeriesPoint[];
	if (count > MAX_SERIES_POINTS) {
		series = [...byBucket.entries()].sort(([a], [b]) => a - b).map(([ms, value]) => ({ bucket: new Date(ms).toISOString(), ...totals(value) }));
	} else {
		series = [];
		for (let index = 0; index < count; index++) {
			const ms = start + index * step;
			series.push({ bucket: new Date(ms).toISOString(), ...totals(byBucket.get(ms) ?? group()) });
		}
	}
	const topLimit = Math.min(Math.max(query.topLimit ?? 10, 1), 100);
	const topPaths: TrafficTopEntry[] = [...paths.entries()]
		.map(([key, value]) => ({ key, count: Math.round(value) }))
		.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
		.slice(0, topLimit);

	return {
		report: {
			totals: totals(all),
			series,
			hosts: breakdown(byHost),
			projects: breakdown(byProject),
			topPaths,
			topReferrers: [],
		},
		lines: rows.length,
		truncated: rows.length >= MAX_ACCESS_TRAFFIC_ROWS,
	};
}
