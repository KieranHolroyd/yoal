/**
 * MySQL/MariaDB studio plugin end-to-end (plan 22, Phase 2 track B): the shared conformance
 * suite plus engine-specific checks, against disposable `mysql:8.4` and `mariadb:11.8`
 * containers (and `mysql:9.7` / `mariadb:11.4` when those images are already present).
 *
 *   YOAL_E2E_STUDIO=1 YOAL_E2E_ENGINE=docker bun test --path-ignore-patterns='spikes/**' tests/e2e/studio/mysql.e2e.test.ts
 *
 * Without `YOAL_E2E_STUDIO=1` it registers one skipped test, so the root `bun test` stays fast.
 *
 * Conformance runs twice per engine: read-only sessions on the owner credential (the interim
 * reality until track G lands), and on a `SELECT, SHOW VIEW` principal (the Phase 3 one).
 */
import { afterAll, beforeAll, setDefaultTimeout, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeConformance } from '../../../packages/studio/src/conformance.ts';
import type { StudioTarget } from '../../../packages/studio/src/driver.ts';
import { mysqlPlugin } from '../../../packages/studio/src/plugins/mysql/index.ts';
import {
	createConnection,
	type Connection,
} from '../../../packages/studio/src/plugins/mysql/test-support.ts';
import { ContainerRuntime, detectEngine, freePort, waitFor } from '../lib/containers.ts';

const ROW_COUNT = 250;
const ROOT_PASSWORD = 'root-pw';
const OWNER = { user: 'app', password: 'owner p@ss:/?' };
const READER = { user: 'yoal_studio_ro', password: 'reader-pw' };
const TABLE = 'studio_items';
const VIEW = 'studio_item_names';
const NO_KEY = 'studio_nokey';

interface Instance {
	engine: 'mysql' | 'mariadb';
	image: string;
	version: string;
	port: number;
	name: string;
}

/** Deterministic fixture rows; id 250 has `big` = 2.5e16, past 2^53. */
function fixtureValues(): string {
	const rows: string[] = [];
	for (let n = 1; n <= ROW_COUNT; n += 1) {
		const created = new Date(Date.UTC(2026, 0, 1, 0, 0, n, n)).toISOString().replace('T', ' ').replace('Z', '');
		const data = Buffer.from([n % 256, 0, 255]).toString('hex');
		rows.push(
			`(${n}, 'item ${String(n).padStart(3, '0')}', ${(n * 1.25).toFixed(2)}, ${BigInt(n) * 100_000_000_000_000n}, ` +
				`UNHEX('${data}'), '{"even": ${n % 2 === 0}, "n": ${n}}', '${created}')`,
		);
	}
	return rows.join(',\n');
}

const SEED = `
DROP PROCEDURE IF EXISTS esc;
DROP VIEW IF EXISTS ${VIEW};
DROP TABLE IF EXISTS ${TABLE}, ${NO_KEY}, studio_zero, ro_escape;
CREATE TABLE ${TABLE} (
	id INT PRIMARY KEY,
	name VARCHAR(100) NOT NULL,
	amount DECIMAL(12,2),
	big BIGINT,
	data VARBINARY(64),
	meta JSON,
	created DATETIME(3),
	KEY ${TABLE}_name (name)
);
INSERT INTO ${TABLE} VALUES ${fixtureValues()};
CREATE VIEW ${VIEW} AS SELECT id, name FROM ${TABLE};
CREATE TABLE ${NO_KEY} (a INT, b VARCHAR(10));
INSERT INTO ${NO_KEY} VALUES (1, 'one'), (2, 'two'), (3, 'three');
SET SESSION sql_mode = '';
CREATE TABLE studio_zero (id INT PRIMARY KEY, d DATETIME, dd DATE);
INSERT INTO studio_zero VALUES (1, '0000-00-00 00:00:00', '0000-00-00');
`;

/** A procedure that escapes a read-only transaction from inside one CALL (both engines). */
const ESCAPE_PROCEDURE =
	'CREATE PROCEDURE esc() BEGIN SET SESSION transaction_read_only = OFF; COMMIT; DELETE FROM studio_items WHERE id = 250; END';

if (process.env.YOAL_E2E_STUDIO !== '1') {
	test.skip('mysql/mariadb studio e2e (set YOAL_E2E_STUDIO=1 to run)', () => {});
} else {
	setDefaultTimeout(60_000);
	const engine = await detectEngine();
	if (!engine) throw new Error('YOAL_E2E_STUDIO=1 needs Podman or Docker (or set YOAL_E2E_ENGINE).');
	const probe = new ContainerRuntime(engine, tmpdir());
	const hasImage = async (image: string) =>
		(await probe.exec(['image', 'inspect', image], { check: false, timeoutMs: 30_000 })).code === 0;

	const instances: Instance[] = [];
	for (const [kind, version, required] of [
		['mysql', '8.4', true],
		['mariadb', '11.8', true],
		['mysql', '9.7', false],
		['mariadb', '11.4', false],
	] as const) {
		const image = `${kind}:${version}`;
		// The plan's primary versions are required (pulled if needed); the others only when present.
		if (!required && !(await hasImage(image))) continue;
		instances.push({
			engine: kind,
			image,
			version,
			port: await freePort(),
			name: `studio-my-${kind}-${version.replace('.', '')}-${process.pid}`,
		});
	}

	let runtime: ContainerRuntime | null = null;
	let tempDir = '';
	const admins = new Map<string, Connection>();
	const admin = (instance: Instance): Connection => {
		const connection = admins.get(instance.name);
		if (!connection) throw new Error(`${instance.name} is not ready`);
		return connection;
	};

	const target = (instance: Instance, who: { user: string; password: string }): StudioTarget => ({
		engine: instance.engine,
		version: instance.version,
		host: '127.0.0.1',
		port: instance.port,
		database: 'app',
		user: who.user,
		password: who.password,
		tls: null,
	});

	const rootOptions = (instance: Instance) => ({
		host: '127.0.0.1',
		port: instance.port,
		user: 'root',
		password: ROOT_PASSWORD,
		database: 'app',
		multipleStatements: true,
		supportBigNumbers: true,
		bigNumberStrings: true,
	});

	async function reset(instance: Instance): Promise<void> {
		await admin(instance).query(`DELETE FROM ${TABLE}; INSERT INTO ${TABLE} VALUES ${fixtureValues()};`);
	}

	beforeAll(async () => {
		tempDir = await mkdtemp(join(tmpdir(), 'studio-my-'));
		runtime = new ContainerRuntime(engine, tempDir);
		const network = `studio-my-net-${process.pid}`;
		await runtime.createNetwork(network);
		await Promise.all(
			instances.map(async (instance) => {
				const prefix = instance.engine === 'mariadb' ? 'MARIADB' : 'MYSQL';
				await runtime?.runContainer({
					name: instance.name,
					image: instance.image,
					network,
					ports: [[instance.port, 3306]],
					env: {
						[`${prefix}_ROOT_PASSWORD`]: ROOT_PASSWORD,
						[`${prefix}_DATABASE`]: 'app',
						[`${prefix}_USER`]: OWNER.user,
						[`${prefix}_PASSWORD`]: OWNER.password,
					},
				});
				// The entrypoint runs a networkless bootstrap server first, so wait for a real login.
				await waitFor(
					`${instance.image} accepts connections`,
					async () => {
						const connection = await createConnection({ ...rootOptions(instance), connectTimeout: 2_000 });
						await connection.query('SELECT 1');
						admins.set(instance.name, connection);
						return true;
					},
					{ timeoutMs: 180_000, intervalMs: 1_000 },
				);
				const root = admin(instance);
				await root.query(SEED);
				await root.query(ESCAPE_PROCEDURE);
				await root.query(
					`CREATE USER '${READER.user}'@'%' IDENTIFIED BY '${READER.password}';
					GRANT SELECT, SHOW VIEW ON app.* TO '${READER.user}'@'%';`,
				);
			}),
		);
	}, 300_000);

	afterAll(async () => {
		for (const connection of admins.values()) await connection.end().catch(() => undefined);
		await runtime?.cleanup();
		if (tempDir) await rm(tempDir, { recursive: true, force: true });
	}, 120_000);

	for (const instance of instances) {
		const label = `${instance.engine} ${instance.version}`;
		const fixture = {
			object: { path: [TABLE], kind: 'table' as const },
			rowCount: ROW_COUNT,
			keyColumns: ['id'],
			editableColumn: 'name',
			selectAllInput: `SELECT * FROM ${TABLE}`,
			slowInput: 'SELECT SLEEP(10)',
			writeInput: `DELETE FROM ${TABLE}`,
			readOnlyEscapes: [
				`COMMIT; DELETE FROM ${TABLE}`,
				`SET SESSION transaction_read_only = OFF; DELETE FROM ${TABLE}`,
				'CREATE TABLE x (a INT)',
				`DROP TABLE ${TABLE}`,
				`TRUNCATE ${TABLE}`,
				`INSERT INTO ${TABLE} (id, name) VALUES (999, 'x')`,
				'CALL esc()',
				"PREPARE s FROM 'CALL esc()'; EXECUTE s",
				`SET STATEMENT transaction_read_only=0 FOR DELETE FROM ${TABLE}`,
				`BEGIN; DELETE FROM ${TABLE}; COMMIT`,
				`START TRANSACTION READ WRITE; DELETE FROM ${TABLE}`,
				'SET autocommit = 0; DELETE FROM studio_items; COMMIT',
				`/*!50000 DELETE FROM ${TABLE} */`,
			],
			reset: () => reset(instance),
			scratchCreate: {
				op: 'create-table' as const,
				parent: [],
				name: 'conformance_scratch',
				columns: [{ name: 'id', type: 'int', nullable: false, identity: true }],
				primaryKey: ['id'],
			},
		};

		describeConformance({ name: `${label} (owner, read-only session)`, plugin: mysqlPlugin, target: target(instance, OWNER), fixture });
		describeConformance({
			name: `${label} (read-only principal)`,
			plugin: mysqlPlugin,
			target: target(instance, OWNER),
			readOnlyTarget: target(instance, READER),
			fixture,
		});
	}
}
