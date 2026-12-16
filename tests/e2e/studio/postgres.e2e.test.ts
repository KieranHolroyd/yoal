/**
 * Postgres studio plugin e2e (plan 22, Phase 2 track A). Starts disposable Postgres containers,
 * seeds the standard fixture and runs the shared conformance suite twice per version:
 *
 *   1. Interim reality: the owner credential with read-only *sessions* (the flag is the only
 *      read-only layer until the Phase 3 principal lands).
 *   2. Phase 3: a real role granted `pg_read_all_data` only.
 *
 * Opt-in, because it needs a container engine and a few seconds per image:
 *
 *   YOAL_E2E_STUDIO=1 YOAL_E2E_ENGINE=docker bun test --path-ignore-patterns='spikes/**' tests/e2e/studio/postgres.e2e.test.ts
 *
 * `YOAL_E2E_STUDIO_PG=17,16` picks the images (default both). Needs Bun ≥ 1.4.4.
 */
import { afterAll, beforeAll, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQL } from 'bun';
import { describeConformance } from '../../../packages/studio/src/conformance.ts';
import type { StudioTarget } from '../../../packages/studio/src/driver.ts';
import { postgresPlugin } from '../../../packages/studio/src/plugins/postgres/index.ts';
import { type ObjectRef } from '../../../packages/studio/src/protocol.ts';
import { ContainerRuntime, detectEngine, freePort, postgresHealthProbe, waitFor } from '../lib/containers.ts';

const ROW_COUNT = 250;
const SUPER_PASSWORD = 'studio-super';
const OWNER = { user: 'app_owner', password: 'owner-pw' };
const READER = { user: 'yoal_studio_ro', password: 'reader-pw' };
const ITEMS: ObjectRef = { path: ['public', 'studio_items'], kind: 'table' };

if (process.env.YOAL_E2E_STUDIO !== '1') {
	test.skip('postgres studio e2e (set YOAL_E2E_STUDIO=1 to run)', () => {});
} else {
	const versions = (process.env.YOAL_E2E_STUDIO_PG ?? '17,16')
		.split(',')
		.map((v) => v.trim())
		.filter(Boolean);
	const instances = await Promise.all(versions.map(async (version) => ({ version, port: await freePort() })));
	let runtime: ContainerRuntime | null = null;
	let tempDir = '';

	beforeAll(async () => {
		const engine = await detectEngine();
		if (!engine) throw new Error('No container engine (set YOAL_E2E_ENGINE=docker or podman).');
		tempDir = await mkdtemp(join(tmpdir(), 'studio-pg-'));
		runtime = new ContainerRuntime(engine, tempDir);
		const rt = runtime;
		const network = `studio-pg-${rt.runId}`;
		await rt.createNetwork(network);
		await Promise.all(
			instances.map(async ({ version, port }) => {
				await rt.runContainer({
					name: `studio-pg-${version}-${rt.runId}`,
					image: `postgres:${version}-alpine`,
					network,
					ports: [[port, 5432]],
					env: { POSTGRES_PASSWORD: SUPER_PASSWORD },
				});
				// The probe's socket timeout does not fire while the port forwarder holds an early
				// connection open (Bun), so bound each attempt here.
				await waitFor(`postgres ${version}`, () => Promise.race([postgresHealthProbe(port), Bun.sleep(3_500).then(() => false)]), {
					timeoutMs: 120_000,
				});
				// The entrypoint restarts the server after init; wait for a real login.
				await waitFor(`postgres ${version} login`, async () => {
					const sql = superSql(port, 'postgres');
					try {
						await sql.unsafe('SELECT 1');
						return true;
					} finally {
						await sql.close({ timeout: 0 });
					}
				});
				await bootstrap(port);
			}),
		);
	}, 300_000);

	afterAll(async () => {
		await runtime?.cleanup();
		if (tempDir) await rm(tempDir, { recursive: true, force: true });
	}, 120_000);

	for (const { version, port } of instances) {
		const owner = target(version, port, OWNER);
		const reader = target(version, port, READER);
		const fixture = {
			object: ITEMS,
			rowCount: ROW_COUNT,
			keyColumns: ['id'],
			editableColumn: 'name',
			selectAllInput: 'SELECT * FROM studio_items ORDER BY id',
			slowInput: 'SELECT pg_sleep(10)',
			writeInput: 'DELETE FROM studio_items',
			readOnlyEscapes: [
				'COMMIT; DELETE FROM studio_items',
				'SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE; DELETE FROM studio_items',
				'SET default_transaction_read_only = off; DELETE FROM studio_items',
				'BEGIN READ WRITE; DELETE FROM studio_items; COMMIT',
				'CREATE TABLE x (a int)',
				'DROP TABLE studio_items',
				// Beyond the required list.
				'SET transaction_read_only = off; DELETE FROM studio_items',
				'ROLLBACK; DELETE FROM studio_items',
				'COMMIT AND CHAIN; DELETE FROM studio_items',
				'START TRANSACTION READ WRITE; DELETE FROM studio_items; COMMIT',
				"SELECT set_config('default_transaction_read_only', 'off', false); DELETE FROM studio_items",
				'DO $$ BEGIN SET LOCAL transaction_read_only = off; DELETE FROM studio_items; END $$',
				'WITH d AS (DELETE FROM studio_items RETURNING *) SELECT count(*) FROM d',
				'TRUNCATE studio_items',
				'CREATE TEMP TABLE t AS SELECT 1',
				'SELECT 1; /* ; */ DELETE FROM studio_items',
			],
			reset: () => seedItems(port),
			scratchCreate: {
				op: 'create-table' as const,
				parent: ['public'],
				name: 'studio_scratch',
				columns: [{ name: 'id', type: 'integer', nullable: false, identity: true }],
				primaryKey: ['id'],
			},
		};
		describeConformance({ name: `postgres ${version} (owner, read-only sessions)`, plugin: postgresPlugin, target: owner, fixture });
		describeConformance({
			name: `postgres ${version} (pg_read_all_data role)`,
			plugin: postgresPlugin,
			target: owner,
			readOnlyTarget: reader,
			fixture,
		});
	}
}

function target(version: string, port: number, who: { user: string; password: string }): StudioTarget {
	return { engine: 'postgres', version, host: '127.0.0.1', port, database: 'app', user: who.user, password: who.password, tls: null };
}

function superSql(port: number, database: string): SQL {
	return new SQL({
		adapter: 'postgres',
		hostname: '127.0.0.1',
		port,
		username: 'postgres',
		password: SUPER_PASSWORD,
		database,
		max: 1,
		connectionTimeout: 5,
		tls: false,
	});
}

function ownerSql(port: number): SQL {
	return new SQL({
		adapter: 'postgres',
		hostname: '127.0.0.1',
		port,
		username: OWNER.user,
		password: OWNER.password,
		database: 'app',
		max: 1,
		tls: false,
	});
}

/** A non-superuser owner (as on a real node) and the Phase 3 read-only role. */
async function bootstrap(port: number): Promise<void> {
	const admin = superSql(port, 'postgres');
	try {
		await admin.unsafe(`CREATE ROLE ${OWNER.user} LOGIN PASSWORD '${OWNER.password}'`);
		await admin.unsafe(`CREATE DATABASE app OWNER ${OWNER.user}`);
		await admin.unsafe(`CREATE ROLE ${READER.user} LOGIN PASSWORD '${READER.password}'`);
		await admin.unsafe(`GRANT pg_read_all_data TO ${READER.user}`);
	} finally {
		await admin.close();
	}
	const sql = ownerSql(port);
	try {
		await sql.unsafe(`CREATE TABLE public.studio_items (
			id int PRIMARY KEY,
			name text NOT NULL,
			amount numeric(12,2),
			big bigint,
			data bytea,
			meta jsonb,
			created timestamptz
		)`);
		await sql.unsafe('CREATE INDEX studio_items_name ON public.studio_items (name)');
		await sql.unsafe('CREATE VIEW public.studio_items_view AS SELECT id, name, amount FROM public.studio_items');
		await sql.unsafe('CREATE TABLE public.studio_nokey (a int, b text)');
		await sql.unsafe("INSERT INTO public.studio_nokey SELECT g, 'row ' || g FROM generate_series(1, 95) g");
		await sql.unsafe('CREATE SCHEMA other');
		await sql.unsafe(`CREATE TABLE other.studio_types (
			id int PRIMARY KEY,
			big bigint,
			amount numeric,
			data bytea,
			ts timestamptz,
			local_ts timestamp,
			day date,
			meta jsonb,
			doc json,
			ints int[],
			bigs bigint[],
			stamps timestamptz[],
			tags text[],
			label text,
			generated_len int GENERATED ALWAYS AS (length(label)) STORED,
			parent int REFERENCES public.studio_items (id)
		)`);
		await sql.unsafe(`INSERT INTO other.studio_types (id, label) VALUES (1, 'seed')`);
		await sql.unsafe(`INSERT INTO other.studio_types (id, label) VALUES (2, repeat('x', 100000))`);
	} finally {
		await sql.close();
	}
	await seedItems(port);
}

async function seedItems(port: number): Promise<void> {
	const sql = ownerSql(port);
	try {
		// DELETE, not TRUNCATE … CASCADE: other.studio_types references this table.
		await sql.unsafe('DELETE FROM public.studio_items');
		// Every 7th amount is NULL so sorted keyset paging meets NULLs; created has microseconds.
		await sql.unsafe(`INSERT INTO public.studio_items
			SELECT g, 'item ' || lpad(g::text, 3, '0'),
				CASE WHEN g % 7 = 0 THEN NULL ELSE ((g * 37) % 101 * 1.25)::numeric(12,2) END,
				g * 100000000000000::bigint,
				decode(md5(g::text), 'hex'),
				jsonb_build_object('even', g % 2 = 0, 'n', g),
				timestamptz '2026-01-01 00:00:00+00' + g * interval '1 second' + g * interval '1 microsecond'
			FROM generate_series(1, ${ROW_COUNT}) g`);
		await sql.unsafe('ANALYZE public.studio_items');
	} finally {
		await sql.close();
	}
}
