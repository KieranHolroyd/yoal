import { describe, expect, test } from 'bun:test';
import { databaseEngines, databaseReportedMetrics } from '@yoal/contracts';
import {
	counters,
	readClickHouse,
	readKeyValue,
	readMongo,
	readMysql,
	type DatabaseEngineTarget,
	type EngineSample,
	type EngineStatsClient,
	type SampledEngine,
} from './database-engine-stats.ts';
import { DatabaseStatsSampler } from './database-stats.ts';

const map = (values: Record<string, string>) => new Map(Object.entries(values));

const MYSQL_STATUS = {
	Threads_connected: '4',
	Threads_running: '3',
	Com_commit: '5',
	Com_rollback: '1',
	Questions: '90',
	Slow_queries: '2',
	Bytes_received: '1000',
	Bytes_sent: '2000',
	Innodb_buffer_pool_read_requests: '100',
	Innodb_buffer_pool_reads: '10',
	Innodb_buffer_pool_bytes_data: '4784128',
	Handler_write: '23',
	Handler_update: '342',
	Handler_delete: '9',
};

describe('engine samples (D524)', () => {
	test('MySQL reads InnoDB row counters and discounts its event scheduler thread', () => {
		const sample = readMysql(
			map({ ...MYSQL_STATUS, Innodb_rows_read: '8', Innodb_rows_inserted: '3', Innodb_rows_updated: '1', Innodb_rows_deleted: '1' }),
			map({ max_connections: '151', innodb_buffer_pool_size: '268435456', event_scheduler: 'ON', version: '8.4.13' }),
			{ size_bytes: '16384', row_estimate: '2' },
		);
		expect(sample.gauges).toEqual({
			sizeBytes: 16_384,
			connectionsActive: 1,
			connectionsIdle: 2,
			connectionsTotal: 3,
			maxConnections: 151,
			items: 2,
			engineMemoryBytes: 4_784_128,
			engineMemoryLimitBytes: 268_435_456,
		});
		expect(sample.counters).toMatchObject({
			tupReturned: 8,
			tupInserted: 3,
			tupUpdated: 1,
			tupDeleted: 1,
			blksHit: 90,
			blksRead: 10,
			queries: 90,
			slowQueries: 2,
			deadlocks: 0,
		});
	});

	test('MariaDB falls back to handler counters and reports deadlocks', () => {
		const sample = readMysql(
			map({ ...MYSQL_STATUS, Rows_read: '15', Innodb_deadlocks: '4' }),
			map({ max_connections: '151', event_scheduler: 'ON', version: '11.8.10-MariaDB-ubu2404' }),
			{},
		);
		expect(sample.gauges).toMatchObject({ connectionsActive: 2, connectionsIdle: 1, sizeBytes: 0 });
		expect(sample.counters).toMatchObject({ tupReturned: 15, tupInserted: 23, tupUpdated: 342, tupDeleted: 9, deadlocks: 4 });
	});

	test('MongoDB sums the operation counters and tolerates missing sections', () => {
		const sample = readMongo(
			{
				connections: { current: 5, available: 8_187, active: 2 },
				network: { bytesIn: 1_783n, bytesOut: 1_352 },
				opcounters: { insert: 3, query: 2, update: 1, delete: 1, getmore: 0, command: 6 },
				metrics: { document: { deleted: 1, inserted: 3, returned: 2, updated: 1 } },
				wiredTiger: { cache: { 'bytes currently in the cache': 60_770, 'maximum bytes configured': 268_435_456, 'pages read into cache': 27, 'pages requested from the cache': 205 } },
			},
			{ totalSize: 8_192, objects: 2 },
		);
		expect(sample.gauges).toMatchObject({ connectionsActive: 1, connectionsIdle: 2, connectionsTotal: 3, maxConnections: 8_192, items: 2, sizeBytes: 8_192 });
		expect(sample.counters).toMatchObject({ queries: 13, blksHit: 178, blksRead: 27, networkInBytes: 1_783, tupInserted: 3 });
		expect(readMongo({}, {}).counters).toEqual(counters());
	});

	test('Valkey and Redis sum keys across logical databases and count slow commands by id', () => {
		const info = '# Clients\r\nconnected_clients:3\r\nmaxclients:10000\r\nused_memory:1083160\r\nmaxmemory:201326592\r\naof_current_size:96\r\nkeyspace_hits:7\r\nkeyspace_misses:3\r\ntotal_commands_processed:50\r\ntotal_error_replies:1\r\nevicted_keys:2\r\nexpired_keys:4\r\ndb0:keys=10,expires=1,avg_ttl=0\r\ndb3:keys=5,expires=0,avg_ttl=0\r\ndb0_distrib_strings_sizes:1=1\r\n';
		const sample = readKeyValue(info, [[41, 1_700_000_000, 12_000, ['SET', 'customer:1', 'secret']]]);
		expect(sample.gauges).toMatchObject({ items: 15, connectionsTotal: 2, sizeBytes: 96, engineMemoryLimitBytes: 201_326_592 });
		expect(sample.counters).toMatchObject({ blksHit: 7, blksRead: 3, queries: 50, slowQueries: 42, failedQueries: 1, evictedKeys: 2, expiredKeys: 4 });
		expect(readKeyValue(info, []).counters.slowQueries).toBe(0);
	});

	test('ClickHouse treats an event that never happened as zero', () => {
		const sample = readClickHouse([
			{ kind: 'event', name: 'Query', value: 9 },
			{ kind: 'event', name: 'InsertedRows', value: 100 },
			{ kind: 'metric', name: 'Query', value: 2 },
			{ kind: 'metric', name: 'HTTPConnection', value: 4 },
			{ kind: 'setting', name: 'max_connections', value: 256 },
			{ kind: 'table', name: 'bytes', value: 879_797 },
			{ kind: 'table', name: 'rows', value: 100_000 },
		]);
		expect(sample.gauges).toMatchObject({ connectionsActive: 1, connectionsIdle: 2, maxConnections: 256, items: 100_000, sizeBytes: 879_797 });
		expect(sample.counters).toMatchObject({ queries: 9, tupInserted: 100, failedQueries: 0, blksHit: 0 });
	});

	test('no engine fills a figure it is not said to report', () => {
		// Every input is non-zero, so a counter that stays 0 has no source on that engine.
		const everything = new Proxy({}, { get: () => 7 }) as Record<string, unknown>;
		const deep = { connections: everything, network: everything, opcounters: everything, metrics: { document: everything }, wiredTiger: { cache: everything } };
		const samples: Array<[SampledEngine, EngineSample]> = [
			['mongodb', readMongo(deep, everything)],
			['redis', readKeyValue('keyspace_hits:1\nkeyspace_misses:1\ntotal_commands_processed:1\ntotal_error_replies:1\ntotal_net_input_bytes:1\ntotal_net_output_bytes:1\nevicted_keys:1\nexpired_keys:1', [[1]])],
		];
		for (const [engine, sample] of samples) {
			const reported = databaseReportedMetrics(engine);
			for (const [name, value] of Object.entries(sample.counters))
				if (value > 0) expect({ engine, name, reported: reported.has(name as never) }).toEqual({ engine, name, reported: true });
		}
		for (const engine of databaseEngines) expect(databaseReportedMetrics(engine).has('up')).toBe(true);
	});
});

const PASSWORD = 'owner-secret-1';
const target = (overrides: Partial<DatabaseEngineTarget> = {}): DatabaseEngineTarget => ({
	id: 'db_1',
	engine: 'valkey',
	activationVersion: 'a',
	port: 16_379,
	status: 'running',
	memoryBytes: 512,
	credentials: { username: 'cache', password: PASSWORD, database: '0' },
	...overrides,
});

const gauges = { sizeBytes: 1, connectionsActive: 0, connectionsIdle: 0, connectionsTotal: 2, maxConnections: 100, items: 3, engineMemoryBytes: 4, engineMemoryLimitBytes: 5 };

function sampler(targets: DatabaseEngineTarget[], connectEngine: (target: DatabaseEngineTarget) => Promise<EngineStatsClient>, engineTimeoutMs = 1_000) {
	let now = Date.parse('2026-12-27T10:00:00.000Z');
	const logs: string[] = [];
	const instance = new DatabaseStatsSampler({
		source: { databaseTargets: () => [], databaseEngineTargets: () => targets, forgetOwnerPassword: () => undefined },
		connectEngine,
		engineTimeoutMs,
		now: () => now,
		log: (_level, message) => logs.push(message),
	});
	return { instance, logs, tick: () => (now += 60_000) };
}

describe('DatabaseStatsSampler with other engines (D524)', () => {
	test('sends deltas: zero first, then the difference, then the raw value after a restart', async () => {
		const queries = [100, 130, 20];
		let closed = 0;
		const f = sampler([target()], async () => ({
			sample: async () => ({ gauges, counters: counters({ queries: queries.shift()! }) }),
			close: async () => void closed++,
		}));
		for (let i = 0; i < 3; i += 1) {
			await f.instance.sample();
			f.tick();
		}
		const { databases, databaseSnapshots } = f.instance.pending();
		expect(databases.map((bucket) => bucket.queries)).toEqual([0, 30, 20]);
		expect(databases[0]).toMatchObject({ up: true, items: 3, connectionsTotal: 2, memoryBytes: 512, tupFetched: 0, poolerUp: 0 });
		expect(databaseSnapshots).toEqual([]);
		expect(closed).toBe(3);
	});

	test('a failure records the database as down, keeps the password out of the log, and spares the others', async () => {
		const f = sampler([target(), target({ id: 'db_2' })], async ({ id }) => {
			if (id === 'db_1') throw new Error(`login failed with ${PASSWORD}`);
			return { sample: async () => ({ gauges, counters: counters() }), close: async () => undefined };
		});
		await f.instance.sample();
		expect(f.instance.pending().databases.map((bucket) => [bucket.databaseId, bucket.up])).toEqual([['db_1', false], ['db_2', true]]);
		expect(f.logs.join()).toContain('login failed with ***');
		expect(f.logs.join()).not.toContain(PASSWORD);
	});

	test('a server that never answers is given up on, and its late connection is closed', async () => {
		let closed = false;
		const f = sampler(
			[target()],
			async () => {
				await Bun.sleep(40);
				return { sample: () => new Promise(() => undefined), close: async () => void (closed = true) };
			},
			10,
		);
		await f.instance.sample();
		expect(f.instance.pending().databases[0]).toMatchObject({ up: false });
		await Bun.sleep(60);
		expect(closed).toBe(true);
	});

	test('a failed snapshot keeps the sample and is retried on the next one', async () => {
		let attempts = 0;
		const f = sampler([target({ engine: 'mysql' })], async () => ({
			sample: async () => ({ gauges, counters: counters() }),
			snapshot: async () => {
				attempts += 1;
				if (attempts === 1) throw new Error('timeout');
				return { tables: [] };
			},
			close: async () => undefined,
		}));
		await f.instance.sample();
		await f.instance.sample();
		expect(f.instance.pending().databases.every((bucket) => bucket.up)).toBe(true);
		expect(f.instance.pending().databaseSnapshots).toHaveLength(1);
	});

	test('a stopped database is not connected to', async () => {
		const f = sampler([target({ status: 'stopped' })], async () => {
			throw new Error('must not connect');
		});
		await f.instance.sample();
		expect(f.instance.pending().databases[0]).toMatchObject({ up: false });
		expect(f.logs).toEqual([]);
	});
});
