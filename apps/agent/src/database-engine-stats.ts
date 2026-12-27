import { RedisClient, SQL } from 'bun';
import type { DatabaseEngine, DatabaseSlowQuery, DatabaseTableStat, WorkloadStatus } from '@yoal/contracts';

/**
 * Stats for the engines other than Postgres (D524, docs/DATABASES.md §5). Each one is asked for its
 * own server counters once a minute over loopback, and its answer is mapped onto the row shape
 * Postgres samples use; `databaseReportedMetrics` in contracts says which figures an engine has.
 *
 * The sampler connects as the database's owner, whose credentials the activation already carries,
 * and keeps them in memory only. A separate monitor account would need a new privileged helper verb
 * on MySQL and MariaDB (the owner cannot create users) and would not survive a restart on
 * Valkey/Redis, where ACL users live in the generated config. Every statement here is a read.
 */

export type SampledEngine = Exclude<DatabaseEngine, 'postgres'>;

/** One running-or-not database the sampler may connect to; provided by the workload runtime. */
export interface DatabaseEngineTarget {
	id: string;
	engine: SampledEngine;
	activationVersion: string;
	/** Loopback host port. */
	port: number;
	status: WorkloadStatus;
	/** Container memory from the helper's status report. */
	memoryBytes?: number;
	credentials: DatabaseEngineCredentials;
}

export interface DatabaseEngineCredentials {
	username: string;
	password: string;
	/** `0` for Valkey/Redis. */
	database: string;
}

/** Gauges of one sample. Connection counts leave the sampler's own connections out. */
export interface EngineGauges {
	sizeBytes: number;
	connectionsActive: number;
	connectionsIdle: number;
	connectionsTotal: number;
	maxConnections: number;
	items: number;
	engineMemoryBytes: number;
	engineMemoryLimitBytes: number;
}

/** Counters since the server started; the sampler turns them into per-minute deltas. */
export const ENGINE_COUNTERS = [
	'xactCommit',
	'xactRollback',
	'tupReturned',
	'tupInserted',
	'tupUpdated',
	'tupDeleted',
	'blksHit',
	'blksRead',
	'deadlocks',
	'queries',
	'slowQueries',
	'failedQueries',
	'networkInBytes',
	'networkOutBytes',
	'evictedKeys',
	'expiredKeys',
] as const;
export type EngineCounterName = (typeof ENGINE_COUNTERS)[number];
export type EngineCounters = Record<EngineCounterName, number>;

export interface EngineSample {
	gauges: EngineGauges;
	counters: EngineCounters;
}

export interface EngineSnapshot {
	tables: DatabaseTableStat[];
	slowQueries?: DatabaseSlowQuery[];
}

/** One short-lived session on a database. */
export interface EngineStatsClient {
	sample(): Promise<EngineSample>;
	/** Largest tables or collections; absent on engines without any. */
	snapshot?(): Promise<EngineSnapshot>;
	close(): Promise<void>;
}

export type EngineStatsConnector = (target: DatabaseEngineTarget) => Promise<EngineStatsClient>;

const HOST = '127.0.0.1';
const CONNECT_TIMEOUT_MS = 5_000;
/** The server gives up on one of our statements after this long. */
const STATEMENT_TIMEOUT_MS = 10_000;
const TABLE_LIMIT = 50;
/** Collections measured per snapshot; each one is its own command. */
const COLLECTION_LIMIT = 200;

export const connectEngineStats: EngineStatsConnector = (target) => {
	switch (target.engine) {
		case 'mysql':
		case 'mariadb':
			return connectMysql(target);
		case 'mongodb':
			return connectMongo(target);
		case 'valkey':
		case 'redis':
			return connectKeyValue(target);
		case 'clickhouse':
			return connectClickHouse(target);
	}
};

// ------------------------------------------------------------------ MySQL and MariaDB

/** Needs no privilege, and answers with the performance schema off. */
const MYSQL_STATUS_SQL = 'SHOW GLOBAL STATUS';
const MYSQL_VARIABLES_SQL =
	"SHOW GLOBAL VARIABLES WHERE Variable_name IN ('max_connections', 'innodb_buffer_pool_size', 'event_scheduler', 'version')";
const MYSQL_SIZE_SQL = `SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS size_bytes, COALESCE(SUM(TABLE_ROWS), 0) AS row_estimate
FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'`;
const MYSQL_TABLES_SQL = `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, COALESCE(TABLE_ROWS, 0) AS row_estimate,
	COALESCE(DATA_LENGTH + INDEX_LENGTH, 0) AS total_bytes
FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
ORDER BY total_bytes DESC, TABLE_NAME LIMIT ${TABLE_LIMIT}`;

type Row = Record<string, unknown>;

async function connectMysql(target: DatabaseEngineTarget): Promise<EngineStatsClient> {
	const sql = new SQL({
		adapter: 'mysql',
		hostname: HOST,
		port: target.port,
		username: target.credentials.username,
		password: target.credentials.password,
		database: target.credentials.database,
		max: 1,
		connectionTimeout: CONNECT_TIMEOUT_MS / 1_000,
		idleTimeout: 30,
		maxLifetime: 0,
		tls: false,
		// See `bunCallConnector`: caching_sha2_password needs the server key on a first plaintext login.
		allowPublicKeyRetrieval: true,
	} as never);
	const rows = async (text: string): Promise<Row[]> => [...((await sql.unsafe(text)) as unknown as Row[])];
	return {
		async sample() {
			// Each server refuses the other's variable. MySQL also caches table sizes for a day by default.
			await rows(
				target.engine === 'mariadb'
					? `SET SESSION max_statement_time = ${STATEMENT_TIMEOUT_MS / 1_000}`
					: `SET SESSION max_execution_time = ${STATEMENT_TIMEOUT_MS}, SESSION information_schema_stats_expiry = 0`,
			);
			const status = await rows(MYSQL_STATUS_SQL);
			const variables = await rows(MYSQL_VARIABLES_SQL);
			const [size] = await rows(MYSQL_SIZE_SQL);
			return readMysql(nameValues(status), nameValues(variables), size ?? {});
		},
		async snapshot() {
			return {
				tables: (await rows(MYSQL_TABLES_SQL)).map((row) =>
					tableStat(row.table_schema, row.table_name, row.row_estimate, row.total_bytes),
				),
			};
		},
		async close() {
			await sql.close({ timeout: 0 });
		},
	};
}

function nameValues(rows: Row[]): Map<string, string> {
	return new Map(rows.map((row) => [String(row.Variable_name), String(row.Value)]));
}

export function readMysql(status: ReadonlyMap<string, string>, variables: ReadonlyMap<string, string>, size: Row): EngineSample {
	const n = (name: string): number => count(status.get(name));
	// MariaDB dropped the Innodb_rows_* counters; its handler counters leave temporary tables out.
	const rows = (innodb: string, fallback: string): number => (status.has(innodb) ? n(innodb) : n(fallback));
	const total = Math.max(0, n('Threads_connected') - 1);
	// Our own thread is running, and MySQL counts its event scheduler (not a connection) as well.
	const mariadb = /mariadb/i.test(variables.get('version') ?? '');
	const own = !mariadb && variables.get('event_scheduler') === 'ON' ? 2 : 1;
	const active = Math.min(total, Math.max(0, n('Threads_running') - own));
	const requests = n('Innodb_buffer_pool_read_requests');
	const reads = n('Innodb_buffer_pool_reads');
	return {
		gauges: {
			sizeBytes: count(size.size_bytes),
			connectionsActive: active,
			connectionsIdle: total - active,
			connectionsTotal: total,
			maxConnections: count(variables.get('max_connections')),
			items: count(size.row_estimate),
			engineMemoryBytes: n('Innodb_buffer_pool_bytes_data'),
			engineMemoryLimitBytes: count(variables.get('innodb_buffer_pool_size')),
		},
		counters: counters({
			xactCommit: n('Com_commit'),
			xactRollback: n('Com_rollback'),
			tupReturned: rows('Innodb_rows_read', 'Rows_read'),
			tupInserted: rows('Innodb_rows_inserted', 'Handler_write'),
			tupUpdated: rows('Innodb_rows_updated', 'Handler_update'),
			tupDeleted: rows('Innodb_rows_deleted', 'Handler_delete'),
			blksHit: Math.max(0, requests - reads),
			blksRead: reads,
			deadlocks: n('Innodb_deadlocks'),
			queries: n('Questions'),
			slowQueries: n('Slow_queries'),
			networkInBytes: n('Bytes_received'),
			networkOutBytes: n('Bytes_sent'),
		}),
	};
}

// ------------------------------------------------------------------ MongoDB

/** The driver's topology monitor and the one pooled connection. */
const MONGO_OWN_CONNECTIONS = 2;

async function connectMongo(target: DatabaseEngineTarget): Promise<EngineStatsClient> {
	// Loaded on first use: only nodes that run MongoDB pay for the driver.
	const { MongoClient } = await import('mongodb');
	const { username, password, database } = target.credentials;
	const client = new MongoClient(
		`mongodb://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${HOST}:${target.port}/${encodeURIComponent(database)}?authSource=admin`,
		{
			appName: 'yoal-stats',
			directConnection: true,
			maxPoolSize: 1,
			serverMonitoringMode: 'poll',
			serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS,
			connectTimeoutMS: CONNECT_TIMEOUT_MS,
			retryReads: false,
		},
	);
	try {
		await client.connect();
	} catch (error) {
		await client.close().catch(() => undefined);
		throw error;
	}
	const db = client.db(database);
	return {
		async sample() {
			const status = await db.admin().command({ serverStatus: 1, repl: 0, tcmalloc: 0, locks: 0, maxTimeMS: STATEMENT_TIMEOUT_MS });
			const stats = await db.command({ dbStats: 1, maxTimeMS: STATEMENT_TIMEOUT_MS });
			return readMongo(status, stats);
		},
		async snapshot() {
			const collections = (await db.listCollections({}, { nameOnly: true, maxTimeMS: STATEMENT_TIMEOUT_MS }).toArray())
				.filter((info) => info.type === 'collection' && !info.name.startsWith('system.'))
				.slice(0, COLLECTION_LIMIT);
			const tables: DatabaseTableStat[] = [];
			for (const { name } of collections) {
				const [row] = await db
					.collection(name)
					.aggregate([{ $collStats: { storageStats: {} } }, { $project: { 'storageStats.count': 1, 'storageStats.totalSize': 1 } }], {
						maxTimeMS: STATEMENT_TIMEOUT_MS,
					})
					.toArray();
				if (row) tables.push(tableStat(database, name, row.storageStats?.count, row.storageStats?.totalSize));
			}
			return { tables: tables.sort((a, b) => b.totalBytes - a.totalBytes || a.name.localeCompare(b.name)).slice(0, TABLE_LIMIT) };
		},
		async close() {
			await client.close();
		},
	};
}

export function readMongo(status: Row, stats: Row): EngineSample {
	const at = (...path: string[]): number => {
		let value: unknown = status;
		for (const key of path) value = (value as Row | undefined)?.[key];
		return count(value);
	};
	const cache = (name: string): number => at('wiredTiger', 'cache', name);
	const total = Math.max(0, at('connections', 'current') - MONGO_OWN_CONNECTIONS);
	const active = Math.min(total, Math.max(0, at('connections', 'active') - 1));
	const requested = cache('pages requested from the cache');
	const read = cache('pages read into cache');
	return {
		gauges: {
			sizeBytes: count(stats.totalSize),
			connectionsActive: active,
			connectionsIdle: total - active,
			connectionsTotal: total,
			maxConnections: at('connections', 'current') + at('connections', 'available'),
			items: count(stats.objects),
			engineMemoryBytes: cache('bytes currently in the cache'),
			engineMemoryLimitBytes: cache('maximum bytes configured'),
		},
		counters: counters({
			tupReturned: at('metrics', 'document', 'returned'),
			tupInserted: at('metrics', 'document', 'inserted'),
			tupUpdated: at('metrics', 'document', 'updated'),
			tupDeleted: at('metrics', 'document', 'deleted'),
			blksHit: Math.max(0, requested - read),
			blksRead: read,
			queries: ['insert', 'query', 'update', 'delete', 'getmore', 'command'].reduce((sum, op) => sum + at('opcounters', op), 0),
			networkInBytes: at('network', 'bytesIn'),
			networkOutBytes: at('network', 'bytesOut'),
		}),
	};
}

// ------------------------------------------------------------------ Valkey and Redis

async function connectKeyValue(target: DatabaseEngineTarget): Promise<EngineStatsClient> {
	const { username, password } = target.credentials;
	const client = new RedisClient(`redis://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${HOST}:${target.port}/0`, {
		connectionTimeout: CONNECT_TIMEOUT_MS,
		autoReconnect: false,
		maxRetries: 0,
	});
	try {
		await client.connect();
	} catch (error) {
		client.close();
		throw error;
	}
	return {
		async sample() {
			const info = String(await client.send('INFO', []));
			// Entries hold the command's arguments, which are user data: only the newest id is read.
			const slowest = await client.send('SLOWLOG', ['GET', '1']);
			return readKeyValue(info, slowest);
		},
		async close() {
			client.close();
		},
	};
}

export function readKeyValue(info: string, slowlog: unknown): EngineSample {
	const fields = new Map<string, string>();
	let keys = 0;
	for (const line of info.split(/\r?\n/)) {
		const colon = line.indexOf(':');
		if (colon <= 0 || line.startsWith('#')) continue;
		const name = line.slice(0, colon);
		const value = line.slice(colon + 1);
		fields.set(name, value);
		if (/^db\d+$/.test(name)) keys += count(/(?:^|,)keys=(\d+)/.exec(value)?.[1]);
	}
	const n = (name: string): number => count(fields.get(name));
	// Ids count up from 0 for as long as the server runs, so the newest one is the running total.
	const newest = Array.isArray(slowlog) && Array.isArray(slowlog[0]) ? slowlog[0][0] : undefined;
	return {
		gauges: {
			// The append-only file is what a managed instance keeps on disk.
			sizeBytes: n('aof_current_size'),
			connectionsActive: 0,
			connectionsIdle: 0,
			connectionsTotal: Math.max(0, n('connected_clients') - 1),
			maxConnections: n('maxclients'),
			items: keys,
			engineMemoryBytes: n('used_memory'),
			engineMemoryLimitBytes: n('maxmemory'),
		},
		counters: counters({
			blksHit: n('keyspace_hits'),
			blksRead: n('keyspace_misses'),
			queries: n('total_commands_processed'),
			slowQueries: newest === undefined ? 0 : count(newest) + 1,
			failedQueries: n('total_error_replies'),
			networkInBytes: n('total_net_input_bytes'),
			networkOutBytes: n('total_net_output_bytes'),
			evictedKeys: n('evicted_keys'),
			expiredKeys: n('expired_keys'),
		}),
	};
}

// ------------------------------------------------------------------ ClickHouse

const CLICKHOUSE_VALUES_SQL = `SELECT 'event' AS kind, event AS name, toFloat64(value) AS value FROM system.events
WHERE event IN ('Query', 'FailedQuery', 'SelectedRows', 'InsertedRows', 'MarkCacheHits', 'MarkCacheMisses', 'NetworkReceiveBytes', 'NetworkSendBytes')
UNION ALL
SELECT 'metric', metric, toFloat64(value) FROM system.metrics WHERE metric IN ('Query', 'HTTPConnection', 'TCPConnection', 'MemoryTracking')
UNION ALL
SELECT 'setting', name, toFloat64OrZero(value) FROM system.server_settings WHERE name IN ('max_connections', 'max_server_memory_usage')
UNION ALL
SELECT 'table', 'bytes', toFloat64(sum(total_bytes)) FROM system.tables WHERE database = currentDatabase()
UNION ALL
SELECT 'table', 'rows', toFloat64(sum(total_rows)) FROM system.tables WHERE database = currentDatabase()`;
const CLICKHOUSE_TABLES_SQL = `SELECT database AS table_schema, name AS table_name, toFloat64(ifNull(total_rows, 0)) AS row_count,
	toFloat64(ifNull(total_bytes, 0)) AS size_bytes
FROM system.tables WHERE database = currentDatabase() AND total_bytes IS NOT NULL
ORDER BY size_bytes DESC, table_name LIMIT ${TABLE_LIMIT}`;
/** `normalizeQuery` replaces literals with `?`, so no values leave the database. */
const CLICKHOUSE_SLOW_SQL = `SELECT toString(normalized_query_hash) AS query_id, any(normalizeQuery(query)) AS statement,
	toFloat64(count()) AS calls, toFloat64(sum(query_duration_ms)) AS total_ms, toFloat64(avg(query_duration_ms)) AS mean_ms,
	toFloat64(sum(if(result_rows > 0, result_rows, written_rows))) AS row_count
FROM system.query_log
WHERE event_date >= today() - 1 AND event_time >= now() - INTERVAL 1 DAY AND type != 'QueryStart' AND is_initial_query
GROUP BY normalized_query_hash ORDER BY total_ms DESC LIMIT ${TABLE_LIMIT}`;

async function connectClickHouse(target: DatabaseEngineTarget): Promise<EngineStatsClient> {
	const { username, password, database } = target.credentials;
	const params = new URLSearchParams({
		database,
		default_format: 'JSON',
		// Our own reads stay out of the owner's query log, and out of its way.
		log_queries: '0',
		max_execution_time: String(STATEMENT_TIMEOUT_MS / 1_000),
		max_threads: '1',
		max_memory_usage: String(256 * 1024 * 1024),
	});
	const rows = async (query: string): Promise<Row[]> => {
		const response = await fetch(`http://${HOST}:${target.port}/?${params}`, {
			method: 'POST',
			body: query,
			headers: { 'X-ClickHouse-User': username, 'X-ClickHouse-Key': password },
			signal: AbortSignal.timeout(STATEMENT_TIMEOUT_MS + CONNECT_TIMEOUT_MS),
		});
		const text = await response.text();
		if (!response.ok) throw new Error(`ClickHouse answered ${response.status}: ${text.slice(0, 300)}`);
		return (JSON.parse(text) as { data: Row[] }).data;
	};
	return {
		async sample() {
			return readClickHouse(await rows(CLICKHOUSE_VALUES_SQL));
		},
		async snapshot() {
			const tables = (await rows(CLICKHOUSE_TABLES_SQL)).map((row) =>
				tableStat(row.table_schema, row.table_name, row.row_count, row.size_bytes),
			);
			let slow: Row[];
			try {
				slow = await rows(CLICKHOUSE_SLOW_SQL);
			} catch (error) {
				// The server creates the log with its first flush, so a new database has none yet.
				if (!(error instanceof Error && error.message.includes('UNKNOWN_TABLE'))) throw error;
				slow = [];
			}
			return { tables, slowQueries: slow.map(readClickHouseQuery).filter((query) => query.query.length > 0) };
		},
		async close() {},
	};
}

export function readClickHouse(rows: Row[]): EngineSample {
	const values = new Map(rows.map((row) => [`${row.kind}:${row.name}`, count(row.value)]));
	const n = (key: string): number => values.get(key) ?? 0;
	const total = Math.max(0, n('metric:HTTPConnection') + n('metric:TCPConnection') - 1);
	const active = Math.min(total, Math.max(0, n('metric:Query') - 1));
	return {
		gauges: {
			sizeBytes: n('table:bytes'),
			connectionsActive: active,
			connectionsIdle: total - active,
			connectionsTotal: total,
			maxConnections: n('setting:max_connections'),
			items: n('table:rows'),
			engineMemoryBytes: n('metric:MemoryTracking'),
			engineMemoryLimitBytes: n('setting:max_server_memory_usage'),
		},
		counters: counters({
			tupReturned: n('event:SelectedRows'),
			tupInserted: n('event:InsertedRows'),
			blksHit: n('event:MarkCacheHits'),
			blksRead: n('event:MarkCacheMisses'),
			queries: n('event:Query'),
			failedQueries: n('event:FailedQuery'),
			networkInBytes: n('event:NetworkReceiveBytes'),
			networkOutBytes: n('event:NetworkSendBytes'),
		}),
	};
}

function readClickHouseQuery(row: Row): DatabaseSlowQuery {
	return {
		queryId: String(row.query_id ?? '').slice(0, 40),
		query: String(row.statement ?? '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 2_000),
		calls: count(row.calls),
		totalMs: Math.max(0, Number(row.total_ms) || 0),
		meanMs: Math.max(0, Number(row.mean_ms) || 0),
		rows: count(row.row_count),
		sharedBlocks: 0,
		tempBlocks: 0,
	};
}

// ------------------------------------------------------------------ shared

export function counters(values: Partial<EngineCounters> = {}): EngineCounters {
	return Object.fromEntries(ENGINE_COUNTERS.map((name) => [name, values[name] ?? 0])) as EngineCounters;
}

/** Scans and vacuum times are Postgres figures; surfaces leave those columns out elsewhere. */
function tableStat(schema: unknown, name: unknown, rows: unknown, totalBytes: unknown): DatabaseTableStat {
	return {
		schema: String(schema ?? '').slice(0, 128),
		name: String(name ?? '').slice(0, 128),
		rows: count(rows),
		totalBytes: count(totalBytes),
		seqScans: 0,
		idxScans: 0,
		lastAutovacuum: null,
		lastAutoanalyze: null,
	};
}

/** A non-negative integer from a number, bigint, numeric string or BSON Long. */
function count(value: unknown): number {
	const number = Number(value ?? 0);
	return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}
