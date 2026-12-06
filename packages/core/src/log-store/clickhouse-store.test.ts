import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { LogPipeStage, LogQueryNode } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import { LogIndexer } from '../log-indexer.ts';
import type { TelemetryStore } from '../telemetry.ts';
import { disposeTelemetryStore, hasClickHouse, testTelemetryStore } from '../test-clickhouse.ts';
import { ClickHouseLogStore } from './clickhouse-store.ts';
import type { LogReadBoundary, LogStoreRead } from './types.ts';

const boundary: LogReadBoundary = { orgId: 'org_1', scopes: [{ kind: 'project', id: 'prj_1' }], crossOrg: false };




// ------------------------------------------------------------------------------- real server

describe.skipIf(!hasClickHouse)('ClickHouseLogStore against ClickHouse', () => {
	let telemetry: TelemetryStore;
	let sqlite: Database;
	let store: ClickHouseLogStore;
	const NOW = Date.now();
	const scope = boundary;
	const r = (filter: LogQueryNode | null, pipes: LogPipeStage[] = [], b = scope): LogStoreRead => ({
		boundary: b,
		ast: { filter, pipes },
		from: NOW - 3_600_000,
		to: NOW + 1_000,
	});
	const ids = async (filter: LogQueryNode | null) =>
		(await store.search(r(filter), { limit: 100, order: 'asc' })).records.map((record) => record.id);

	beforeAll(async () => {
		telemetry = testTelemetryStore();
		expect(await telemetry.logsReady()).toBe(true);
		sqlite = createDb({ path: ':memory:' }).sqlite;
		sqlite.run('PRAGMA foreign_keys = OFF');
		sqlite.run(`INSERT INTO projects (id, org_id, slug, name, created_by, created_at, updated_at) VALUES ('prj_1', 'org_1', 'api', 'API', 'u', 1, 1)`);
		const lines: Array<[string, string, string]> = [
			['org_1', 'prj_1', '{"level":"error","msg":"upstream Timeout after 30000ms","http":{"status":502,"route":"/v1/orders"},"request_id":"r1"}'],
			['org_1', 'prj_1', 'GET /health 200 3ms'],
			['org_1', 'prj_1', 'level=warn msg="retrying payment-svc" attempt=3 duration_ms=120'],
			['org_1', 'prj_1', 'connection reset by peer'],
			['org_1', 'prj_1', 'UpstreamTimeout is one token'],
			['org_2', 'prj_2', 'upstream timeout in another org'],
		];
		lines.forEach(([org, project, message], index) =>
			sqlite.run(
				`INSERT INTO log_events (org_id, project_id, deployment_id, node_id, source, stream, level, message, ts) VALUES (?, ?, 'dep_1', 'node_1', 'runtime', 'stdout', 'info', ?, ?)`,
				[org, project, message, NOW - (lines.length - index) * 1_000],
			),
		);
		const indexer = new LogIndexer({ sqlite, config: { features: {} } as never, now: () => Date.now() }, telemetry, {
			miner: { patternFor: (_scope, body) => ({ id: body.startsWith('GET') ? 'aa' : 'bb', template: body.startsWith('GET') ? 'GET <PATH> <NUM> <DUR>' : '<*>' }) },
		});
		expect((await indexer.tick()).indexed).toBe(6);
		// A replay of the same range is dropped by its dedup token.
		sqlite.run(`UPDATE log_index_cursors SET cursor = 0 WHERE source_table = 'log_events'`);
		await indexer.tick();
		store = new ClickHouseLogStore(telemetry);
	});

	afterAll(async () => {
		await disposeTelemetryStore(telemetry);
	});

	test('the body index serves token and substring search, case-insensitively', async () => {
		// `text` on 26.x with the lower() preprocessor; `tokenbf` where the server rejects it.
		expect(['text', 'tokenbf']).toContain(telemetry.logsTextIndex!);
		expect(await ids({ type: 'text', value: 'TIMEOUT', phrase: false })).toEqual(['le:1']);
		expect(await ids({ type: 'text', value: 'connection RESET', phrase: true })).toEqual(['le:4']);
		expect(await ids({ type: 'text', value: 'upstreamtimeout', phrase: true })).toEqual(['le:5']);
	});

	test('another org is invisible, even with the same query', async () => {
		const other = { orgId: 'org_2', scopes: [{ kind: 'project' as const, id: 'prj_1' }], crossOrg: false };
		expect((await store.search(r(null, [], other), { limit: 10, order: 'desc' })).records).toEqual([]);
		expect(await store.get(other, 'le:1')).toBeNull();
		const mine = { orgId: 'org_1', scopes: [{ kind: 'project' as const, id: 'prj_2' }], crossOrg: false };
		expect((await store.search(r(null, [], mine), { limit: 10, order: 'desc' })).records).toEqual([]);
	});
});

describe.skipIf(!hasClickHouse)('sentinel-org records in ClickHouse', () => {
	let telemetry: TelemetryStore;
	const NOW = Date.now();
	const scopes = [
		{ kind: 'platform' as const, id: 'node_1' },
		{ kind: 'edge' as const, id: 'node_1' },
	];
	const read = (b: LogReadBoundary): LogStoreRead => ({ boundary: b, ast: { filter: null, pipes: [] }, from: NOW - 60_000, to: NOW + 1_000 });

	beforeAll(async () => {
		telemetry = testTelemetryStore();
		expect(await telemetry.logsReady()).toBe(true);
		const { sqlite } = createDb({ path: ':memory:' });
		// What `appendRecords` writes for a platform unit and for a host no project serves.
		for (const [kind, stream, body] of [
			['platform', 'unit:yoal-agent', 'agent restarted'],
			['edge', 'site:stray.example', 'GET / 404 1ms'],
		] as const)
			sqlite.run(
				`INSERT INTO log_records (org_id, scope_kind, scope_id, stream, source, severity_number, body, ts, observed_ts)
				 VALUES ('platform', ?, 'node_1', ?, 'platform', 9, ?, ?, ?)`,
				[kind, stream, body, NOW - 1_000, NOW - 1_000],
			);
		const indexer = new LogIndexer({ sqlite, config: { features: {} } as never, now: () => Date.now() }, telemetry, {});
		expect((await indexer.tick()).indexed).toBe(2);
	});

	afterAll(async () => {
		await disposeTelemetryStore(telemetry);
	});

	test('a cross-org (platform admin) boundary reads them; a tenant boundary never does', async () => {
		const store = new ClickHouseLogStore(telemetry);
		const admin = await store.search(read({ orgId: 'org_1', scopes, crossOrg: true }), { limit: 10, order: 'asc' });
		expect(admin.records.map((record) => [record.scope.kind, record.orgId])).toEqual([
			['platform', 'platform'],
			['edge', 'platform'],
		]);
		expect(await store.get({ orgId: 'org_1', scopes, crossOrg: true }, admin.records[1]!.id)).not.toBeNull();
		const tenant = { orgId: 'org_1', scopes, crossOrg: false };
		expect((await store.search(read(tenant), { limit: 10, order: 'asc' })).records).toEqual([]);
		expect(await store.get(tenant, admin.records[0]!.id)).toBeNull();
		expect((await store.histogram(read(tenant), { buckets: 10 })).total).toBe(0);
	});
});
