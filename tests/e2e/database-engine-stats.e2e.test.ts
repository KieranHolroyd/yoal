/**
 * Stats for every engine other than Postgres (D524) against the real images: the agent's sampler
 * runs twice around a known workload, on servers started with the helper's own flags and config.
 *
 *   YOAL_E2E_DB_STATS=1 YOAL_E2E_ENGINE=docker bun test --path-ignore-patterns='spikes/**' tests/e2e/database-engine-stats.e2e.test.ts
 *
 * Without `YOAL_E2E_DB_STATS=1` it registers one skipped test, so the root `bun test` stays fast.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { RedisClient, SQL } from 'bun';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseEngineTarget } from '../../apps/agent/src/database-engine-stats.ts';
import { DatabaseStatsSampler } from '../../apps/agent/src/database-stats.ts';
import { renderClickHouseServerConfig, renderClickHouseUsers } from '../../apps/helper/src/clickhouse-config.ts';
import { databaseServerArgs, renderKeyValueConfig } from '../../apps/helper/src/units.ts';
import type { DatabaseMetricBucket } from '../../packages/contracts/src/database.ts';
import { ContainerRuntime, detectEngine, freePort, waitFor } from './lib/containers.ts';

const PASSWORD = 'e2e_password_0123456789';
const USER = 'shop';
const enabled = process.env.YOAL_E2E_DB_STATS === '1';
const engine = enabled ? await detectEngine() : null;

interface Case {
	engine: DatabaseEngineTarget['engine'];
	image: string;
	containerPort: number;
	env?: Record<string, string>;
	command?: string[];
	config?: boolean;
	/** Changes the counters by known amounts; the returned function lets go of its connections. */
	workload(port: number): Promise<() => Promise<void>>;
	expected: Partial<DatabaseMetricBucket>;
	table?: string;
}

const mysqlEnv = (prefix: string) => ({
	[`${prefix}_USER`]: USER,
	[`${prefix}_PASSWORD`]: PASSWORD,
	[`${prefix}_DATABASE`]: USER,
	[`${prefix}_ROOT_PASSWORD`]: PASSWORD,
});

async function mysqlWorkload(port: number): Promise<() => Promise<void>> {
	const sql = new SQL({ adapter: 'mysql', hostname: '127.0.0.1', port, username: USER, password: PASSWORD, database: USER, max: 3, tls: false, allowPublicKeyRetrieval: true } as never);
	const held = await Promise.all([sql.reserve(), sql.reserve(), sql.reserve()]);
	const run = (text: string) => held[0]!.unsafe(text);
	await run('CREATE TABLE items (id INT PRIMARY KEY AUTO_INCREMENT, v VARCHAR(40)) ENGINE=InnoDB');
	await run('BEGIN');
	await run("INSERT INTO items (v) VALUES ('a'), ('b'), ('c')");
	await run('COMMIT');
	await run("UPDATE items SET v = 'z' WHERE id = 1");
	await run('DELETE FROM items WHERE id = 2');
	return async () => {
		for (const connection of held) connection.release();
		await sql.close({ timeout: 0 });
	};
}
const MYSQL_EXPECTED = { connectionsActive: 0, connectionsIdle: 3, connectionsTotal: 3, xactCommit: 1, tupInserted: 3, tupUpdated: 1, tupDeleted: 1, maxConnections: 151 };

async function keyValueWorkload(port: number): Promise<() => Promise<void>> {
	const client = new RedisClient(`redis://${USER}:${PASSWORD}@127.0.0.1:${port}/0`);
	await client.connect();
	for (let i = 0; i < 20; i += 1) await client.send('SET', [`k${i}`, 'v']);
	await client.send('GET', ['k1']);
	await client.send('GET', ['missing']);
	await client.send('LPUSH', ['k1', 'x']).catch(() => undefined);
	return async () => client.close();
}
const KEY_VALUE_EXPECTED = { connectionsTotal: 1, items: 20, blksHit: 1, blksRead: 1, failedQueries: 1, evictedKeys: 0, engineMemoryLimitBytes: 192 * 1024 * 1024 };

async function clickhouse(port: number, query: string): Promise<string> {
	const response = await fetch(`http://127.0.0.1:${port}/?database=${USER}`, {
		method: 'POST',
		body: query,
		headers: { 'X-ClickHouse-User': USER, 'X-ClickHouse-Key': PASSWORD },
	});
	return response.text();
}

const CASES: Case[] = [
	...['8.4', '9.7'].map(
		(version): Case => ({ engine: 'mysql', image: `mysql:${version}`, containerPort: 3306, env: mysqlEnv('MYSQL'), command: databaseServerArgs('mysql', 512).filter((arg) => !arg.startsWith('--datadir')), workload: mysqlWorkload, expected: MYSQL_EXPECTED, table: 'items' }),
	),
	{ engine: 'mariadb', image: 'mariadb:11.8', containerPort: 3306, env: mysqlEnv('MARIADB'), command: databaseServerArgs('mariadb', 512).filter((arg) => !arg.startsWith('--datadir')), workload: mysqlWorkload, expected: MYSQL_EXPECTED, table: 'items' },
	{
		engine: 'mongodb',
		image: 'mongo:8.0',
		containerPort: 27017,
		env: { MONGO_INITDB_ROOT_USERNAME: USER, MONGO_INITDB_ROOT_PASSWORD: PASSWORD, MONGO_INITDB_DATABASE: USER },
		command: ['mongod', '--bind_ip_all', '--wiredTigerCacheSizeGB', '0.25'],
		async workload(port) {
			const { MongoClient } = await import('../../apps/agent/node_modules/mongodb');
			const client = new MongoClient(`mongodb://${USER}:${PASSWORD}@127.0.0.1:${port}/${USER}?authSource=admin`, { directConnection: true });
			const items = client.db(USER).collection<{ a: number; b?: number }>('items');
			await items.insertMany([{ a: 1 }, { a: 2 }, { a: 3 }]);
			await items.updateOne({ a: 1 }, { $set: { b: 1 } });
			await items.deleteOne({ a: 2 });
			await items.find().toArray();
			return () => client.close();
		},
		expected: { items: 2, tupInserted: 3, tupUpdated: 1, tupDeleted: 1, tupReturned: 2, engineMemoryLimitBytes: 256 * 1024 * 1024 },
		table: 'items',
	},
	{ engine: 'valkey', image: 'valkey/valkey:9.1-alpine', containerPort: 6379, config: true, command: ['valkey-server', '/etc/yoal/server.conf'], workload: keyValueWorkload, expected: KEY_VALUE_EXPECTED },
	{ engine: 'redis', image: 'redis:8.10-alpine', containerPort: 6379, config: true, command: ['redis-server', '/etc/yoal/server.conf'], workload: keyValueWorkload, expected: KEY_VALUE_EXPECTED },
	{
		engine: 'clickhouse',
		image: 'clickhouse/clickhouse-server:26.8',
		containerPort: 8123,
		config: true,
		env: { CLICKHOUSE_CONFIG: '/etc/yoal/clickhouse/config.xml', CLICKHOUSE_SKIP_USER_SETUP: '1', CLICKHOUSE_WATCHDOG_ENABLE: '0', CLICKHOUSE_USER: USER, CLICKHOUSE_PASSWORD: PASSWORD, CLICKHOUSE_DB: USER },
		async workload(port) {
			await clickhouse(port, 'CREATE TABLE items (id UInt64) ENGINE = MergeTree ORDER BY id');
			await clickhouse(port, 'INSERT INTO items SELECT number FROM numbers(1000)');
			await clickhouse(port, "SELECT count() FROM items WHERE id > 5 AND 'secret-literal' != ''");
			await clickhouse(port, 'SELECT nope FROM items');
			await clickhouse(port, 'SYSTEM FLUSH LOGS');
			return async () => undefined;
		},
		expected: { items: 1000, failedQueries: 1, maxConnections: 256 },
		table: 'items',
	},
];

if (!enabled || !engine) {
	test.skip('database engine stats e2e (set YOAL_E2E_DB_STATS=1 and have Docker or Podman)', () => {});
} else {
	const dir = await mkdtemp(join(tmpdir(), 'yoal-db-stats-'));
	const runtime = new ContainerRuntime(engine, dir);
	const network = `yoal-db-stats-${runtime.runId}`;
	const targets: DatabaseEngineTarget[] = await Promise.all(
		CASES.map(async (item, index) => ({
			id: `db_${index}_${item.engine}`,
			engine: item.engine,
			activationVersion: 'a',
			port: await freePort(),
			status: 'running' as const,
			credentials: { username: USER, password: PASSWORD, database: item.engine === 'valkey' || item.engine === 'redis' ? '0' : USER },
		})),
	);
	const logs: string[] = [];
	let clock = Date.parse('2026-12-27T10:00:00.000Z');
	const make = () =>
		new DatabaseStatsSampler({
			source: { databaseTargets: () => [], databaseEngineTargets: () => targets, forgetOwnerPassword: () => undefined },
			now: () => clock,
			snapshotEvery: 1,
			log: (_level, message) => logs.push(message),
		});
	const sampler = make();

	beforeAll(async () => {
		await Bun.write(join(dir, 'server.conf'), renderKeyValueConfig({ user: USER, password: PASSWORD, memoryMb: 256 }));
		await Bun.write(join(dir, 'clickhouse/config.xml'), renderClickHouseServerConfig({ memoryMb: 2048 }));
		await Bun.write(join(dir, 'clickhouse/users.xml'), renderClickHouseUsers({ user: USER, password: PASSWORD }));
		// The images run as their own users; the files hold only this run's throwaway password.
		for (const path of ['.', 'clickhouse']) await chmod(join(dir, path), 0o755);
		await runtime.createNetwork(network);
		await Promise.all(
			CASES.map((item, index) =>
				runtime.runContainer({
					name: `yoal-db-stats-${index}-${runtime.runId}`,
					image: item.image,
					network,
					ports: [[targets[index]!.port, item.containerPort]],
					...(item.env ? { env: item.env } : {}),
					...(item.command ? { command: item.command } : {}),
					...(item.config ? { volumes: [[dir, '/etc/yoal']] as Array<[string, string]> } : {}),
				}),
			),
		);
		// Ready is "the sampler itself can log in", so this also covers connecting.
		await waitFor(
			'every engine to answer a sample',
			async () => {
				const probe = make();
				await probe.sample();
				return probe.pending().databases.every((bucket) => bucket.up);
			},
			{ timeoutMs: 120_000, intervalMs: 1_000 },
		);
		logs.length = 0;
		await sampler.sample();
		const release = await Promise.all(CASES.map((item, index) => item.workload(targets[index]!.port)));
		clock += 60_000;
		await sampler.sample();
		for (const close of release) await close();
	}, 300_000);

	afterAll(async () => {
		await runtime.cleanup();
		await rm(dir, { recursive: true, force: true });
	});

	for (const [index, item] of CASES.entries()) {
		test(`${item.image} reports its workload`, () => {
			const { databases, databaseSnapshots } = sampler.pending();
			const [baseline, bucket] = databases.filter((entry) => entry.databaseId === targets[index]!.id);
			expect(baseline).toMatchObject({ up: true, queries: 0, networkInBytes: 0 });
			expect(bucket).toMatchObject({ up: true, ...item.expected });
			for (const key of ['sizeBytes', 'queries', 'networkInBytes', 'networkOutBytes', 'engineMemoryBytes', 'engineMemoryLimitBytes', 'maxConnections'] as const)
				expect({ key, positive: bucket![key] > 0 }).toEqual({ key, positive: true });

			const snapshot = databaseSnapshots.find((entry) => entry.databaseId === targets[index]!.id);
			if (item.table) expect(snapshot?.tables).toMatchObject([{ schema: USER, name: item.table }]);
			else expect(snapshot).toBeUndefined();
			if (item.engine === 'clickhouse') {
				const statements = snapshot!.slowQueries!.map((query) => query.query).join('\n');
				expect(statements).toContain('SELECT count() FROM items WHERE');
				expect(statements).not.toContain('secret-literal');
				expect(statements).not.toContain('system.events');
			}
		});
	}

	test('nothing was logged and no password left the sampler', () => {
		expect(logs).toEqual([]);
		expect(JSON.stringify(sampler.pending())).not.toContain(PASSWORD);
	});
}
