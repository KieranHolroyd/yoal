import { describe, expect, test } from 'bun:test';
import type { LogRecord } from './log-record.ts';
import { buildTraceWaterfall, recordDurationMs, traceLogQuery, traceViewHref } from './log-trace.ts';

let seq = 0;
function record(partial: Partial<LogRecord> & { ts: number }): LogRecord {
	seq++;
	return {
		id: `lr:${seq}`,
		observedTs: null,
		orgId: 'org_1',
		scope: { kind: 'project', id: 'prj_api' },
		scopeName: 'api',
		stream: null,
		source: 'otlp',
		channel: null,
		severityNumber: 9,
		severity: 'info',
		body: 'line',
		attributes: {},
		resource: {},
		traceId: 't1',
		spanId: null,
		requestId: null,
		patternId: null,
		projectId: 'prj_api',
		deploymentId: null,
		buildId: null,
		jobRunId: null,
		nodeId: null,
		replica: null,
		...partial,
	};
}

describe('trace waterfall', () => {
	test('groups by span, orders by start, and uses stated durations', () => {
		const result = buildTraceWaterfall([
			record({ ts: 1_150, spanId: 'b', body: 'db query done', attributes: { duration_ms: '30', parent_span_id: 'a' } }),
			record({ ts: 1_000, spanId: 'a', body: 'request start' }),
			record({ ts: 1_200, spanId: 'a', body: 'request done', attributes: { duration_ms: '210' } }),
			record({ ts: 1_120, spanId: 'b', body: 'db query', severityNumber: 17, severity: 'error' }),
		]);
		expect(result.records.map((r) => r.ts)).toEqual([1_000, 1_120, 1_150, 1_200]);
		expect(result.spans.map((span) => span.spanId)).toEqual(['a', 'b']);
		const [a, b] = result.spans;
		expect(a!.start).toBe(990);
		expect(a!.end).toBe(1_200);
		expect(a!.durationSource).toBe('attribute');
		expect(a!.depth).toBe(0);
		expect(b!.start).toBe(1_120);
		expect(b!.durationMs).toBe(30);
		expect(b!.depth).toBe(1);
		expect(b!.errors).toBe(1);
		expect(result.durationMs).toBe(210);
		expect(result.services).toEqual(['api']);
	});

	test('records without span ids group by service; edge access lines are their own rows', () => {
		const result = buildTraceWaterfall([
			record({ ts: 100, body: 'worker picked up' }),
			record({ ts: 160, body: 'worker done' }),
			record({ ts: 90, scope: { kind: 'project', id: 'prj_web' }, scopeName: 'web', body: 'render' }),
			record({ ts: 200, source: 'access', requestId: 'req_1', traceId: null, body: 'GET /checkout 200 120ms', attributes: { duration_ms: '120' } }),
		]);
		const labels = result.spans.map((span) => [span.service, span.source, span.durationMs, span.durationSource]);
		expect(labels).toEqual([
			['api', 'access', 120, 'attribute'],
			['web', 'otlp', 0, 'lines'],
			['api', 'otlp', 60, 'lines'],
		]);
		expect(result.start).toBe(80);
		expect(result.end).toBe(200);
	});

	test('an empty trace has no bounds', () => {
		expect(buildTraceWaterfall([])).toEqual({ records: [], spans: [], start: null, end: null, durationMs: 0, services: [] });
	});

	test('parent cycles do not loop', () => {
		const result = buildTraceWaterfall([
			record({ ts: 1, spanId: 'x', attributes: { parent_span_id: 'y' } }),
			record({ ts: 2, spanId: 'y', attributes: { parent_span_id: 'x' } }),
		]);
		expect(result.spans.every((span) => span.depth <= 2)).toBe(true);
	});

	test('durations, queries and links', () => {
		expect(recordDurationMs({ attributes: { duration_ms: '12.5' } })).toBe(12.5);
		expect(recordDurationMs({ attributes: { latency_ms: '7ms' } })).toBe(7);
		expect(recordDurationMs({ attributes: { duration_ms: 'soon' } })).toBeNull();
		expect(traceLogQuery('abc123')).toBe('trace:abc123');
		expect(traceLogQuery('abc', ['r1', 'r1', 'r 2'])).toBe('trace:abc OR (source:access (request:r1 OR request:"r 2"))');
		expect(traceViewHref('a/b', 5)).toBe('/logs/trace/a%2Fb?around=5');
	});
});
