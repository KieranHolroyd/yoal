/**
 * Key-value studio plugin end-to-end (plan 22, Phase 2 track D): the shared conformance suite
 * plus key-value checks, against disposable `valkey/valkey:9.1` and the newest Redis 8.x image
 * available (8.10 preferred). Mirrors Yoal's server config: the `default` user is off and the
 * owner is an ACL user with `~* &* +@all`; the Phase 3 read-only principal is
 * `+@read -@write -@admin -@dangerous ~*`.
 *
 *   YOAL_E2E_STUDIO=1 YOAL_E2E_ENGINE=docker bun test --path-ignore-patterns='spikes/**' tests/e2e/studio/keyvalue.e2e.test.ts
 *
 * Without `YOAL_E2E_STUDIO=1` it registers one skipped test, so the root `bun test` stays fast.
 */
import { afterAll, beforeAll, test } from 'bun:test';
import { RedisClient } from 'bun';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeConformance } from '../../../packages/studio/src/conformance.ts';
import type { StudioTarget } from '../../../packages/studio/src/driver.ts';
import { keyvaluePlugin } from '../../../packages/studio/src/plugins/keyvalue/index.ts';
import { type ObjectRef } from '../../../packages/studio/src/protocol.ts';
import { ContainerRuntime, detectEngine, freePort, waitFor } from '../lib/containers.ts';

const ROW_COUNT = 250;
// Yoal's owner is named after the database; the password exercises URL encoding.
const OWNER = { user: 'app_cache', password: 'ownerP@ss:w/rd?%' };
const READER = { user: 'yoal_studio_ro', password: 'reader-pw-0123456789' };
const BIG_LIST = 300_000;
const BINARY = new Uint8Array([0xff, 0x00, 0xfe, 0x41]);
const LARGE = 'x'.repeat(10_000);

interface Server {
	engine: 'valkey' | 'redis';
	image: string;
	version: string;
	port: number;
	name: string;
}

const enabled = process.env.YOAL_E2E_STUDIO === '1';
const engine = enabled ? await detectEngine() : null;

if (!enabled || !engine) {
	test.skip('keyvalue studio e2e (set YOAL_E2E_STUDIO=1 and have Docker or Podman)', () => {});
} else {
	const tempDir = await mkdtemp(join(tmpdir(), 'studio-kv-'));
	const runtime = new ContainerRuntime(engine, tempDir);
	const network = `studio-kv-${runtime.runId}`;
	const servers: Server[] = [
		{ engine: 'valkey', image: 'valkey/valkey:9.1', version: '9.1', port: await freePort(), name: `studio-kv-valkey-${runtime.runId}` },
		await (async (): Promise<Server> => {
			const image = await pickImage(runtime, ['redis:8.10', 'redis:8.10-alpine', 'redis:8.8', 'redis:8.8-alpine', 'redis:8.0', 'redis:8']);
			const version = /:(\d+(?:\.\d+)?)/.exec(image)?.[1] ?? '8';
			return { engine: 'redis', image, version, port: await freePort(), name: `studio-kv-redis-${runtime.runId}` };
		})(),
	];

	beforeAll(async () => {
		await runtime.createNetwork(network);
		for (const server of servers) {
			const binary = server.engine === 'valkey' ? 'valkey-server' : 'redis-server';
			await runtime.runContainer({
				name: server.name,
				image: server.image,
				network,
				ports: [[server.port, 6379]],
				command: [
					binary,
					'--save',
					'',
					'--appendonly',
					'no',
					'--maxmemory',
					'256mb',
					'--maxmemory-policy',
					'noeviction',
					'--user',
					'default',
					'off',
					'--user',
					OWNER.user,
					'on',
					`>${OWNER.password}`,
					'~*',
					'&*',
					'+@all',
					'--user',
					READER.user,
					'on',
					`>${READER.password}`,
					'~*',
					'+@read',
					'-@write',
					'-@admin',
					'-@dangerous',
				],
			});
		}
		for (const server of servers) {
			await waitFor(`${server.image} ready`, async () => {
				const client = await bootstrap(server);
				try {
					return (await client.send('PING', [])) === 'PONG';
				} finally {
					client.close();
				}
			}, { timeoutMs: 60_000 });
			await seed(server);
		}
	}, 240_000);

	afterAll(async () => {
		await runtime.cleanup();
		await rm(tempDir, { recursive: true, force: true });
	}, 120_000);

	for (const server of servers) {
		const owner = target(server, OWNER);
		const reader = target(server, READER);
		const fixture = {
			object: { path: ['0', 'studio:item:'], kind: 'key-group' } as ObjectRef,
			rowCount: ROW_COUNT,
			keyColumns: ['key'],
			editableColumn: 'value',
			// One SCAN pass covers the whole small keyspace; the plugin lists SCAN's keys as rows.
			selectAllInput: 'SCAN 0 MATCH studio:item:* COUNT 1000',
			// DEBUG is denylisted (and disabled by default); the run is refused at once.
			slowInput: 'DEBUG SLEEP 10',
			writeInput: 'SET studio:item:1 hacked',
			readOnlyEscapes: [
				'FLUSHALL',
				`EVAL "redis.call('del','studio:item:1')" 0`,
				'MULTI',
				'CONFIG SET appendonly no',
				'ACL SETUSER x on',
				'DEL studio:item:2',
			],
			reset: () => resetItems(server),
		};
		describeConformance({ name: `${server.image} (owner credential)`, plugin: keyvaluePlugin, target: owner, fixture });
		describeConformance({
			name: `${server.image} (read-only principal)`,
			plugin: keyvaluePlugin,
			target: owner,
			readOnlyTarget: reader,
			fixture,
		});
	}
}

// ---------------------------------------------------------------- helpers

function target(server: Server, credential: { user: string; password: string }): StudioTarget {
	return {
		engine: server.engine,
		version: server.version,
		host: '127.0.0.1',
		port: server.port,
		database: '0',
		user: credential.user,
		password: credential.password,
		tls: null,
	};
}

/** Prefer an image already present; otherwise pull the first candidate that exists. */
async function pickImage(runtime: ContainerRuntime, candidates: string[]): Promise<string> {
	for (const image of candidates)
		if ((await runtime.exec(['image', 'inspect', image], { check: false, timeoutMs: 30_000 })).code === 0) return image;
	for (const image of candidates)
		if ((await runtime.exec(['pull', image], { check: false, timeoutMs: 300_000 })).code === 0) return image;
	throw new Error(`None of ${candidates.join(', ')} could be found or pulled.`);
}

async function bootstrap(server: Server): Promise<RedisClient> {
	const url = `redis://${encodeURIComponent(OWNER.user)}:${encodeURIComponent(OWNER.password)}@127.0.0.1:${server.port}/0`;
	const client = new RedisClient(url, { autoReconnect: false });
	await client.connect();
	return client;
}

async function raw<T>(server: Server, fn: (client: RedisClient) => Promise<T>): Promise<T> {
	const client = await bootstrap(server);
	try {
		return await fn(client);
	} finally {
		client.close();
	}
}

async function seed(server: Server): Promise<void> {
	await raw(server, async (client) => {
		await client.send('FLUSHALL', []);
		// A big list for the timeout test: its LRANGE takes far longer than 1 ms.
		for (let start = 0; start < BIG_LIST; start += 10_000)
			await client.send('RPUSH', ['fixture:big', ...Array.from({ length: 10_000 }, (_, i) => `element ${start + i}`)]);
		await client.send('MSET', ['user:1:name', 'Ada', 'user:1:email', 'ada@example.com', 'user:2:name', 'Grace']);
	});
	await resetItems(server);
	await seedCollections(server);
}

/** The 250 standard rows, with a TTL on the first five. */
async function resetItems(server: Server): Promise<void> {
	await raw(server, async (client) => {
		const args = Array.from({ length: ROW_COUNT }, (_, i) => [`studio:item:${i + 1}`, `item ${i + 1}`]).flat();
		await client.send('MSET', args);
		for (let id = 1; id <= 5; id += 1) await client.send('PEXPIRE', [`studio:item:${id}`, '3600000']);
		await client.send('DEL', ['studio:item:new']);
	});
}

async function seedCollections(server: Server): Promise<void> {
	await raw(server, async (client) => {
		await client.send('DEL', ['fixture:hash', 'fixture:list', 'fixture:set', 'fixture:zset', 'fixture:stream']);
		await client.send('HSET', ['fixture:hash', 'f1', 'v1', 'f2', 'v2', 'f3', 'v3', 'f:4', 'v 4']);
		await client.send('RPUSH', ['fixture:list', 'a', 'b', 'c', 'd', 'e']);
		await client.send('SADD', ['fixture:set', 'm1', 'm2', 'm3']);
		await client.send('ZADD', ['fixture:zset', '1', 'a', '2.5', 'b', '3', 'c']);
		await client.send('XADD', ['fixture:stream', '1-1', 'event', 'signup', 'user', '1']);
		await client.send('XADD', ['fixture:stream', '2-1', 'event', 'login', 'user', '1']);
		await client.send('XADD', ['fixture:stream', '3-1', 'event', 'logout', 'user', '1']);
		await client.send('SET', ['fixture:ttl', 'soon', 'PX', '3600000']);
		await client.set('fixture:bin', BINARY);
		await client.send('SET', ['fixture:utf8', 'héllo ✓ 🔑']);
		await client.send('SET', ['fixture:large', LARGE]);
	});
}
