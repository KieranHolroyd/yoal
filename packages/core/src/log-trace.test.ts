import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

/** The trace view (D430) through the Explorer's read path: tenancy, edge lines and ordering. */
const dir = mkdtempSync(join(tmpdir(), 'yoal-log-trace-'));
const opened = createDb({ path: ':memory:' });
const clock = Date.parse('2026-12-15T10:00:00Z');
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
	},
});
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
const stranger = buildPrincipal({ kind: 'user', userId: 'user_9', orgId: 'org_2', role: 'owner' });
let projectId = '';

function insert(row: { org?: string; project?: string; source?: string; body: string; ts: number; trace?: string | null; span?: string | null; request?: string | null; attributes?: Record<string, string> }): void {
	opened.sqlite.run(
		`INSERT INTO log_records (org_id, scope_kind, scope_id, source, severity_number, body, attributes, trace_id, span_id, request_id, project_id, ts, observed_ts)
		 VALUES (?, 'project', ?, ?, 9, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[
			row.org ?? 'org_1',
			row.project ?? projectId,
			row.source ?? 'otlp',
			row.body,
			JSON.stringify(row.attributes ?? {}),
			row.trace ?? null,
			row.span ?? null,
			row.request ?? null,
			row.project ?? projectId,
			row.ts,
			row.ts,
		],
	);
}

beforeAll(async () => {
	await core.projects.create(owner, { name: 'shop', slug: 'shop', runtime: 'static', placement: 'edge', productionAccess: 'public', previewAccess: 'platform' });
	projectId = core.projects.requireRow(owner, 'shop').id;
	insert({ body: 'checkout start', ts: clock - 5_000, trace: 'tr_1', span: 's1', request: 'req_1' });
	insert({ body: 'charge card', ts: clock - 4_900, trace: 'tr_1', span: 's2', attributes: { duration_ms: '80', parent_span_id: 's1' } });
	insert({ body: 'checkout done', ts: clock - 4_700, trace: 'tr_1', span: 's1', attributes: { duration_ms: '300' } });
	insert({ body: 'GET /checkout 200 310ms', source: 'access', ts: clock - 4_690, request: 'req_1', attributes: { duration_ms: '310' } });
	insert({ body: 'unrelated', ts: clock - 4_000, trace: 'tr_2' });
});

afterAll(() => {
	core.logExplorer.tailBus.closeAll();
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('LogExplorerService.trace', () => {
	test('loads every line of the trace and the edge line of its request, oldest first', async () => {
		const trace = await core.logExplorer.trace(owner, { traceId: 'tr_1' });
		expect(trace.records.map((record) => record.body)).toEqual(['checkout start', 'charge card', 'checkout done', 'GET /checkout 200 310ms']);
		expect(trace.spans.map((span) => [span.spanId, span.source, span.durationMs])).toEqual([
			[null, 'access', 310],
			['s1', 'otlp', 300],
			['s2', 'otlp', 80],
		]);
		expect(trace.spans.find((span) => span.spanId === 's2')!.depth).toBe(1);
		expect(trace.services).toEqual(['shop']);
		expect(trace.truncated).toBe(false);
		expect(trace.engine).toBe('sqlite');
	});

	test('another org sees nothing', async () => {
		const trace = await core.logExplorer.trace(stranger, { traceId: 'tr_1' });
		expect(trace.records).toEqual([]);
		expect(trace.spans).toEqual([]);
	});

	test('a bad trace id is a validation error', async () => {
		await expect(core.logExplorer.trace(owner, { traceId: 'has space' })).rejects.toThrow();
	});
});
