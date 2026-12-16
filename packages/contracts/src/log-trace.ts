import * as z from 'zod';
import { formatLogScope, logScopeRefSchema, type LogEngine, type LogRecord, type LogScopeRef, type LogWarning } from './log-record.ts';

/**
 * The trace view (docs/LOGS.md §9.3, D430). Every log record that shares a `trace_id`, plus the
 * edge access lines of the requests in it, read through the Logs Explorer as the caller and
 * arranged as a waterfall: one row per span (or per service when the records carry no span id),
 * with a start, an end and a duration where the records say how long something took.
 *
 * Logs are not spans. A row's bar runs from its first line to its last, except when a line says
 * how long the work took (`duration_ms` and friends, below): that line usually ends the work, so
 * the bar runs from `ts - duration` to `ts`. The view says which rule each row used.
 */

/** Trace ids are W3C hex (32 chars) in practice; any short token without spaces is accepted. */
export const logTraceIdSchema = z
	.string()
	.trim()
	.min(1)
	.max(128)
	.regex(/^[A-Za-z0-9_.:-]+$/, 'A trace id is letters, digits and - _ . :');

export const logTraceInputSchema = z.object({
	traceId: logTraceIdSchema,
	/** Bounds, epoch ms. Default: the 24 hours before `to` (now). */
	from: z.number().int().nonnegative().optional(),
	to: z.number().int().nonnegative().optional(),
	/** Narrow to these scopes; empty means everything the caller may read. */
	scopes: z.array(logScopeRefSchema).max(50).default([]),
});
export type LogTraceInput = z.input<typeof logTraceInputSchema>;

/** Most records a trace view loads; a bigger trace is marked `truncated`. */
export const LOG_TRACE_MAX_RECORDS = 1_000;
/** Default lookback when the caller gives no `from`. */
export const LOG_TRACE_DEFAULT_WINDOW_MS = 24 * 3_600_000;

/**
 * Attribute keys read as "this took N milliseconds", in order. `duration_ms` is what edge access
 * lines carry (D248); the rest are common in app JSON logs. Values in seconds are not guessed at.
 */
export const LOG_TRACE_DURATION_KEYS = [
	'duration_ms',
	'http.duration_ms',
	'http.server.duration_ms',
	'elapsed_ms',
	'latency_ms',
	'response_time_ms',
	'took_ms',
] as const;

export type LogTraceDurationSource = 'attribute' | 'lines';

export interface LogTraceSpan {
	/** `span:<id>`, or `service:<scope>` when the records carry no span id. */
	key: string;
	spanId: string | null;
	/** The parent span when a record names one (`parent_span_id` / `parentSpanId` attribute). */
	parentSpanId: string | null;
	/** Nesting level under its parent (0 at the root, or when the parent is unknown). */
	depth: number;
	scope: LogScopeRef;
	/** Display name: the scope's name, `resource.service.name`, or the scope id. */
	service: string;
	/** Edge access lines are their own rows, labelled with the request line. */
	source: LogRecord['source'];
	label: string;
	start: number;
	end: number;
	durationMs: number;
	/** `attribute`: a line said how long the work took; `lines`: first to last line. */
	durationSource: LogTraceDurationSource;
	lines: number;
	errors: number;
	/** Worst severity among the row's lines. */
	severityNumber: number;
	recordIds: string[];
}

export interface LogTraceResult {
	traceId: string;
	/** Every record, oldest first. */
	records: LogRecord[];
	spans: LogTraceSpan[];
	start: number | null;
	end: number | null;
	durationMs: number;
	/** Distinct services (row labels) in first-seen order. */
	services: string[];
	/** More than `LOG_TRACE_MAX_RECORDS` records matched. */
	truncated: boolean;
	from: number;
	to: number;
	engine: LogEngine;
	warnings: LogWarning[];
}

/** Milliseconds a record says its work took, or null. */
export function recordDurationMs(record: Pick<LogRecord, 'attributes'>): number | null {
	for (const key of LOG_TRACE_DURATION_KEYS) {
		const raw = record.attributes[key];
		if (raw === undefined || raw === '') continue;
		const value = Number(String(raw).replace(/ms$/i, '').trim());
		if (Number.isFinite(value) && value >= 0) return value;
	}
	return null;
}

function parentOf(record: Pick<LogRecord, 'attributes'>): string | null {
	const value =
		record.attributes['parent_span_id'] ??
		record.attributes['parentSpanId'] ??
		record.attributes['parent_id'] ??
		record.attributes['otel.parent_span_id'] ??
		null;
	return value && value.trim() ? value.trim() : null;
}

function serviceOf(record: LogRecord): string {
	return record.scopeName ?? record.resource['service.name'] ?? record.scope.id;
}

/**
 * Arrange a trace's records as a waterfall. Pure: the service reads the records, this lays them
 * out (and is what the tests pin). Records may come in any order.
 */
export function buildTraceWaterfall(input: readonly LogRecord[]): Pick<LogTraceResult, 'records' | 'spans' | 'start' | 'end' | 'durationMs' | 'services'> {
	const records = [...input].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
	interface Row {
		span: LogTraceSpan;
		firstTs: number;
		lastTs: number;
		explicit: { start: number; end: number } | null;
	}
	const rows = new Map<string, Row>();
	for (const record of records) {
		const access = record.source === 'access';
		// An edge access line is its own row (one per request), so the edge's view of the request
		// sits above the app's lines for it.
		const key = access
			? `access:${record.requestId ?? record.id}`
			: record.spanId
				? `span:${record.spanId}`
				: `service:${formatLogScope(record.scope)}:${record.resource['service.name'] ?? ''}`;
		let row = rows.get(key);
		if (!row) {
			const service = serviceOf(record);
			row = {
				span: {
					key,
					spanId: access ? null : record.spanId,
					parentSpanId: null,
					depth: 0,
					scope: record.scope,
					service,
					source: record.source,
					label: access ? `edge · ${record.body.slice(0, 120)}` : record.spanId ? `${service} · ${record.spanId.slice(0, 16)}` : service,
					start: record.ts,
					end: record.ts,
					durationMs: 0,
					durationSource: 'lines',
					lines: 0,
					errors: 0,
					severityNumber: 0,
					recordIds: [],
				},
				firstTs: record.ts,
				lastTs: record.ts,
				explicit: null,
			};
			rows.set(key, row);
		}
		const span = row.span;
		span.lines++;
		span.recordIds.push(record.id);
		if (record.severityNumber >= 17) span.errors++;
		span.severityNumber = Math.max(span.severityNumber, record.severityNumber);
		span.parentSpanId ??= parentOf(record);
		row.firstTs = Math.min(row.firstTs, record.ts);
		row.lastTs = Math.max(row.lastTs, record.ts);
		const took = recordDurationMs(record);
		if (took !== null) {
			// The longest stated duration wins: an outer "request finished in 120ms" covers the
			// inner lines of the same span.
			const start = record.ts - took;
			if (!row.explicit || took > row.explicit.end - row.explicit.start) row.explicit = { start, end: record.ts };
		}
	}
	const spans: LogTraceSpan[] = [];
	for (const row of rows.values()) {
		const span = row.span;
		if (row.explicit) {
			span.start = Math.min(row.explicit.start, row.firstTs);
			span.end = Math.max(row.explicit.end, row.lastTs);
			span.durationSource = 'attribute';
		} else {
			span.start = row.firstTs;
			span.end = row.lastTs;
		}
		span.durationMs = Math.max(0, span.end - span.start);
		spans.push(span);
	}
	// Depth from parent links, when the records name parents (cycles and unknown parents stay at 0).
	const bySpanId = new Map(spans.filter((span) => span.spanId).map((span) => [span.spanId!, span]));
	for (const span of spans) {
		let depth = 0;
		let parent = span.parentSpanId ? bySpanId.get(span.parentSpanId) : undefined;
		const seen = new Set<string>([span.key]);
		while (parent && !seen.has(parent.key) && depth < 32) {
			seen.add(parent.key);
			depth++;
			parent = parent.parentSpanId ? bySpanId.get(parent.parentSpanId) : undefined;
		}
		span.depth = depth;
	}
	spans.sort((a, b) => a.start - b.start || b.durationMs - a.durationMs || a.key.localeCompare(b.key));
	const start = spans.length > 0 ? Math.min(...spans.map((span) => span.start)) : null;
	const end = spans.length > 0 ? Math.max(...spans.map((span) => span.end)) : null;
	const services: string[] = [];
	for (const span of spans) if (!services.includes(span.service)) services.push(span.service);
	return { records, spans, start, end, durationMs: start !== null && end !== null ? end - start : 0, services };
}

/** The log query a trace view runs: its lines, plus the edge access lines of its requests. */
export function traceLogQuery(traceId: string, requestIds: readonly string[] = []): string {
	const quote = (value: string) => (/^[A-Za-z0-9_.\-:]+$/.test(value) ? value : `"${value.replace(/["\\]/g, '\\$&')}"`);
	const trace = `trace:${quote(traceId)}`;
	const requests = [...new Set(requestIds)].slice(0, 20);
	if (requests.length === 0) return trace;
	return `${trace} OR (source:access (${requests.map((id) => `request:${quote(id)}`).join(' OR ')}))`;
}

/** Dashboard path of the trace view. */
export function traceViewHref(traceId: string, around?: number): string {
	const query = around ? `?around=${around}` : '';
	return `/logs/trace/${encodeURIComponent(traceId)}${query}`;
}
