import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { databaseEngineRegistry, databaseEngines, databaseMetricBucketSchema, databaseReportedMetrics } from '@yoal/contracts';
import { dbMetricsColumnsSql, DB_COLUMNS, DB_COUNTERS, DB_GAUGES } from './database-metrics-sql.ts';
import { createCore, type Core } from './index.ts';
import { MetricsExporter } from './metrics-export.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';
import { disposeTelemetryStore, hasClickHouse, testTelemetryStore } from './test-clickhouse.ts';
import type { ScrapeSamples } from './telemetry.ts';

/** Metrics for engines other than Postgres (D524): credentials, export and the table upgrade. */

const dir = mkdtempSync(join(tmpdir(), 'yoal-engine-metrics-'));
const opened = createDb({ path: ':memory:' });
const clock = Date.parse('2026-12-27T10:00:00Z');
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
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('engine metrics (D524)', () => {
	test('every stored figure is reported by some engine, and every reported one is stored', () => {
		const stored = new Set<string>([...DB_GAUGES, ...DB_COUNTERS].map(([, key]) => key));
		const reported = new Set<string>(databaseEngines.flatMap((engine) => [...databaseReportedMetrics(engine)]));
		expect([...reported].sort()).toEqual([...stored].sort());
		const schema = Object.keys(databaseMetricBucketSchema.shape).filter((key) => key !== 'databaseId' && key !== 'bucket');
		expect(schema.sort()).toEqual([...stored].sort());
		for (const engine of databaseEngines) expect(databaseEngineRegistry[engine].capabilities.metrics).toBe(true);
		expect(databaseReportedMetrics('oracle').size).toBe(0);
	});

	test('another engine gets metrics without a monitor role or its credentials', () => {
		const joined = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'edge').token, name: 'edge' });
		const db = core.databases.create(owner, { name: 'cache', engine: 'valkey' });
		expect(db.capabilities).toMatchObject({ metrics: true, monitorRole: false, tableStats: false });
		const activation = core.databases.activation(joined.nodeId, db.id);
		// An agent from before D524 would log in to Valkey as if it were Postgres and report it down.
		expect(activation.monitor).toBeUndefined();
		expect(activation.env.VALKEY_PASSWORD).toBeString();
		expect(core.databases.listCredentials(owner, 'cache').map((item) => item.role)).toEqual(['owner']);
		expect(() => core.databases.rotateCredentials(owner, 'cache', { role: 'monitor' })).toThrow(/monitor role is not available/);
	});

	test('the export leaves out figures the engine does not have', async () => {
		const id = core.databases.get(owner, 'cache').id;
		const samples: ScrapeSamples = {
			traffic: [],
			storage: [],
			brokers: [],
			brokerCounters: [],
			databases: [{ id, values: { up: 1, connections_total: 3, items: 51, engine_memory_bytes: 10, engine_memory_limit_bytes: 100 } }],
			databaseCounters: [{ id, values: { queries: 61, evicted_keys: 2, blks_hit: 7 } }],
		};
		core.ctx.telemetry = { ready: async () => true, scrapeSamples: async () => samples } as never;
		const text = await core.metricsExport.render(owner, MetricsExporter.scopeFromPath(['databases']));
		core.ctx.telemetry = undefined as never;
		const labels = `database="cache",database_id="${id}"`;
		expect(text).toContain(`yoal_database_items{${labels}} 51`);
		expect(text).toContain(`yoal_database_queries_1h{${labels}} 61`);
		expect(text).toContain(`yoal_database_evicted_keys_1h{${labels}} 2`);
		for (const name of ['transactions_1h', 'tuples_1h', 'deadlocks_1h', 'pooler_up', 'temp_bytes_1h']) expect(text).not.toContain(`yoal_database_${name}{`);
	});

	test('the upgrade statement names only the added columns', () => {
		const sql = dbMetricsColumnsSql('yoal', 'db_metrics_1m');
		expect(sql.match(/ADD COLUMN IF NOT EXISTS/g)).toHaveLength(10);
		expect(sql).not.toContain('xact_commit');
	});

	test.skipIf(!hasClickHouse)('tables from an earlier release gain the columns, keep their rows and roll up', async () => {
		const at = Date.parse('2026-12-27T08:10:00Z');
		const store = testTelemetryStore({ now: () => clock });
		const internals = store as unknown as { ready(): Promise<boolean>; database: string };
		try {
			expect(await store.ready()).toBe(true);
			const { url, user, password } = clickhouse();
			const exec = async (query: string) => {
				const response = await fetch(url, { method: 'POST', body: query, headers: { 'X-ClickHouse-User': user, 'X-ClickHouse-Key': password } });
				if (!response.ok) throw new Error(await response.text());
				return response.text();
			};
			// Take both tables back to the shape they had before D524, with one row in the old shape.
			const added = dbMetricsColumnsSql('x', 'y').match(/(?<=IF NOT EXISTS )\w+/g)!;
			await exec(`DROP VIEW ${internals.database}.db_metrics_hourly`);
			for (const table of ['db_metrics_1m', 'db_metrics_1h'])
				await exec(`ALTER TABLE ${internals.database}.${table} ${added.map((name) => `DROP COLUMN ${name}`).join(', ')}`);
			await exec(`INSERT INTO ${internals.database}.db_metrics_1m (database_id, bucket, up, xact_commit, version) VALUES ('db_old', '2026-12-27 08:05:00', 1, 9, 1)`);

			const upgraded = testTelemetryStore({ now: () => clock, clickhouse: { url, user, password, database: internals.database } });
			try {
				expect(await upgraded.ready()).toBe(true);
				const bucket = (minute: number, queries: number) =>
					databaseMetricBucketSchema.parse({ databaseId: 'db_new', bucket: new Date(at + minute * 60_000).toISOString(), up: true, items: 50 + minute, queries, engineMemoryLimitBytes: 100 });
				await upgraded.ingestDatabaseMetrics([bucket(0, 5), bucket(1, 7)]);
				const query = (databaseId: string, interval: '1m' | '1h') => upgraded.queryDatabaseMetrics({ databaseId, from: at - 3_600_000, to: at + 3_600_000, interval });
				expect(await query('db_old', '1m')).toMatchObject([{ up: 1, xactCommit: 9, queries: 0, items: 0 }]);
				expect(await query('db_new', '1m')).toMatchObject([{ queries: 5, items: 50 }, { queries: 7, items: 51 }]);
				await upgraded.rollupHourly();
				expect(await query('db_new', '1h')).toMatchObject([{ up: 1, queries: 12, items: 51, engineMemoryLimitBytes: 100 }]);
				const hourly = await exec(`SELECT queries, items FROM ${internals.database}.db_metrics_hourly WHERE database_id = 'db_new' FORMAT TSV`);
				expect(hourly.trim()).toBe('12\t51');
				expect(DB_COLUMNS).toContain('expired_keys');
			} finally {
				await upgraded.close();
			}
		} finally {
			await disposeTelemetryStore(store);
		}
	});
});

/** The server `testTelemetryStore` uses. */
function clickhouse(): { url: string; user: string; password: string } {
	const url = process.env.YOAL_TEST_CLICKHOUSE_URL;
	return {
		url: url ?? 'http://127.0.0.1:18123',
		user: process.env.YOAL_TEST_CLICKHOUSE_USER ?? (url ? 'default' : 'yoal'),
		password: process.env.YOAL_TEST_CLICKHOUSE_PASSWORD ?? (url ? '' : 'yoal-dev'),
	};
}
