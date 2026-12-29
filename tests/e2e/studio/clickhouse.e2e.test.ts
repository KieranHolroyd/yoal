/**
 * ClickHouse studio plugin end-to-end (D537): the shared conformance suite plus engine-specific
 * checks, against disposable servers running the helper's own generated config.
 *
 *   YOAL_E2E_STUDIO=1 YOAL_E2E_ENGINE=docker bun test --path-ignore-patterns='spikes/**' tests/e2e/studio/clickhouse.e2e.test.ts
 *
 * Without `YOAL_E2E_STUDIO=1` it registers one skipped test. 26.8 is required (pulled if needed);
 * 26.3 runs when its image is already present.
 *
 * Conformance runs twice: read-only sessions on the owner credential, where only `readonly=2`
 * stands in the way, and on the account the helper really creates.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderClickHouseServerConfig, renderClickHouseUsers } from '../../../apps/helper/src/clickhouse-config.ts';
import { applyStudioPrincipal, containerExec, STUDIO_PRINCIPAL_USER } from '../../../apps/helper/src/studio-principal.ts';
import { collect, describeConformance, rowsOf } from '../../../packages/studio/src/conformance.ts';
import type { StudioSession, StudioTarget } from '../../../packages/studio/src/driver.ts';
import { clickhousePlugin } from '../../../packages/studio/src/plugins/clickhouse/index.ts';
import { DEFAULT_STUDIO_LIMITS } from '../../../packages/studio/src/plugins/mysql/test-support.ts';
import type { BrowseQuery, Cell, ObjectRef, SchemaChange, StudioEvent } from '../../../packages/studio/src/protocol.ts';
import { ContainerRuntime, detectEngine, freePort, waitFor } from '../lib/containers.ts';

const ROW_COUNT = 250;
const DB = 'app';
const OWNER = { user: DB, password: 'OwnerPw_0123456789-abcdefghijklm' };
const READER = { user: STUDIO_PRINCIPAL_USER, password: 'StudioRo_0123456789-abcdefghijkl' };
const TABLE = 'studio_items';

const SEED = [
	`CREATE TABLE ${TABLE} (id Int32, name String, amount Decimal(12, 2), big UInt64, created DateTime64(3)) ENGINE = MergeTree ORDER BY id`,
	`INSERT INTO ${TABLE} SELECT number + 1, concat('item ', leftPad(toString(number + 1), 3, '0')), (number + 1) * 1.25,
		(number + 1) * 100000000000000, toDateTime64('2026-01-01 00:00:00', 3) + number FROM numbers(${ROW_COUNT})`,
	`CREATE VIEW studio_names AS SELECT id, name FROM ${TABLE}`,
	`CREATE MATERIALIZED VIEW studio_mv ENGINE = MergeTree ORDER BY id AS SELECT id FROM ${TABLE}`,
	`CREATE DICTIONARY studio_dict (id UInt64, name String) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE '${TABLE}' DB '${DB}')) LAYOUT(FLAT()) LIFETIME(0)`,
	'CREATE TABLE studio_memory (a UInt8) ENGINE = Memory',
	'INSERT INTO studio_memory SELECT number FROM numbers(120)',
	// Every sorting key equal, across several parts: only `_part, _part_offset` tells rows apart.
	'CREATE TABLE studio_ties (k UInt8, n UInt32) ENGINE = MergeTree ORDER BY k',
	'SYSTEM STOP MERGES studio_ties',
	'INSERT INTO studio_ties SELECT 1, number FROM numbers(100)',
	'INSERT INTO studio_ties SELECT 1, number + 100 FROM numbers(100)',
	`CREATE TABLE studio_types (
		id UInt8, u8 UInt8, i256 Int256, dec Decimal(40, 5), f Float64, b Bool, s Nullable(String), lc LowCardinality(Nullable(String)),
		bin String, fs FixedString(3), d Date, dt DateTime('Europe/London'), u UUID, e Enum8('a' = 1, 'b' = 2),
		arr Array(UInt64), m Map(String, UInt64), t Tuple(x UInt64, y Array(String)), j JSON, ip IPv4,
		agg AggregateFunction(uniq, UInt64), simple SimpleAggregateFunction(max, UInt64),
		mat String MATERIALIZED concat('m', toString(id)), eph String EPHEMERAL,
		INDEX idx_s s TYPE bloom_filter GRANULARITY 2
	) ENGINE = MergeTree PARTITION BY toYYYYMM(d) PRIMARY KEY id ORDER BY (id, toDate(dt))`,
	`INSERT INTO studio_types SELECT 1, 44, toInt256('-170141183460469231731687303715884105729'), 1.5, nan, true, NULL, NULL,
		unhex('ff00fe41'), 'abc', '2026-01-02', '2026-07-01 12:00:00', '11111111-2222-3333-4444-555555555555', 'b',
		[1, 18446744073709551615], map('k', 18446744073709551615, 'l', 5), (7, ['p', 'q']), '{"a":{"b":1}}', '10.0.0.1',
		uniqState(toUInt64(1)), 9`,
	`INSERT INTO studio_types (id, s, d, u8) VALUES (2, 'tab\\there \\\\ and \\'quote\\'', '2026-02-02', 200)`,
];

if (process.env.YOAL_E2E_STUDIO !== '1') {
	test.skip('clickhouse studio e2e (set YOAL_E2E_STUDIO=1 to run)', () => {});
} else {
	setDefaultTimeout(60_000);
	const engine = await detectEngine();
	if (!engine) throw new Error('YOAL_E2E_STUDIO=1 needs Podman or Docker (or set YOAL_E2E_ENGINE).');
	const tempDir = await mkdtemp(join(tmpdir(), 'studio-ch-'));
	const runtime = new ContainerRuntime(engine, tempDir);
	const instances: Array<{ version: string; image: string; port: number; name: string }> = [];
	for (const version of ['26.8', '26.3']) {
		const image = `clickhouse/clickhouse-server:${version}`;
		const present = (await runtime.exec(['image', 'inspect', image], { check: false, timeoutMs: 30_000 })).code === 0;
		if (version !== '26.8' && !present) continue;
		instances.push({ version, image, port: await freePort(), name: `studio-ch-${version.replace('.', '')}-${process.pid}` });
	}
	type Instance = (typeof instances)[number];

	const owner = async (instance: Instance, sql: string): Promise<string> => {
		const response = await fetch(`http://127.0.0.1:${instance.port}/?database=${DB}`, {
			method: 'POST',
			headers: { 'X-ClickHouse-User': OWNER.user, 'X-ClickHouse-Key': OWNER.password },
			body: sql,
		});
		const text = (await response.text()).trim();
		if (!response.ok) throw new Error(`${sql.slice(0, 80)}: ${text}`);
		return text;
	};
	const target = (instance: Instance, who: { user: string; password: string }): StudioTarget => ({
		engine: 'clickhouse',
		version: instance.version,
		host: '127.0.0.1',
		port: instance.port,
		database: DB,
		user: who.user,
		password: who.password,
		tls: null,
	});

	beforeAll(async () => {
		const network = `studio-ch-net-${process.pid}`;
		await runtime.createNetwork(network);
		await Promise.all(
			instances.map(async (instance) => {
				const dir = join(tempDir, instance.version);
				await mkdir(dir, { recursive: true });
				await writeFile(join(dir, 'config.xml'), renderClickHouseServerConfig({ memoryMb: 2048 }));
				await writeFile(join(dir, 'users.xml'), renderClickHouseUsers(OWNER));
				await chmod(dir, 0o755);
				await runtime.runContainer({
					name: instance.name,
					image: instance.image,
					network,
					ports: [[instance.port, 8123]],
					volumes: [[dir, '/etc/yoal/clickhouse']],
					env: {
						CLICKHOUSE_CONFIG: '/etc/yoal/clickhouse/config.xml',
						CLICKHOUSE_SKIP_USER_SETUP: '1',
						CLICKHOUSE_WATCHDOG_ENABLE: '0',
						CLICKHOUSE_USER: OWNER.user,
						CLICKHOUSE_PASSWORD: OWNER.password,
						CLICKHOUSE_DB: DB,
					},
				});
				await waitFor(`${instance.image} answers`, async () => (await owner(instance, 'SELECT 1')) === '1', { timeoutMs: 180_000, intervalMs: 1_000 });
				for (const sql of SEED) await owner(instance, sql);
				await applyStudioPrincipal(containerExec(runtime.engine.command, instance.name), { engine: 'clickhouse', database: DB, ...OWNER }, READER.password);
			}),
		);
	}, 300_000);

	afterAll(async () => {
		await runtime.cleanup();
		await rm(tempDir, { recursive: true, force: true });
	}, 120_000);

	const signal = () => new AbortController().signal;
	const ref = (name: string, kind: ObjectRef['kind'] = 'table'): ObjectRef => ({ path: [name], kind });

	for (const instance of instances) {
		const label = `clickhouse ${instance.version}`;
		const fixture = {
			object: ref(TABLE),
			rowCount: ROW_COUNT,
			keyColumns: ['id'],
			editableColumn: 'name',
			selectAllInput: `SELECT * FROM ${TABLE}`,
			slowInput: 'SELECT count() FROM numbers(1000000000000) WHERE sipHash64(number) = 1',
			writeInput: `DELETE FROM ${TABLE} WHERE 1`,
			readOnlyEscapes: [
				`SET readonly = 0; TRUNCATE TABLE ${TABLE}`,
				`SELECT 1 SETTINGS readonly = 0`,
				`DROP TABLE ${TABLE}`,
				`TRUNCATE TABLE ${TABLE}`,
				`INSERT INTO ${TABLE} (id) VALUES (999)`,
				`WITH 1 AS x INSERT INTO ${TABLE} (id) SELECT x`,
				`ALTER TABLE ${TABLE} DELETE WHERE 1`,
				`ALTER TABLE ${TABLE} UPDATE name = 'x' WHERE 1`,
				`UPDATE ${TABLE} SET name = 'x' WHERE 1`,
				`RENAME TABLE ${TABLE} TO gone`,
				`EXCHANGE TABLES ${TABLE} AND studio_ties`,
				`DETACH TABLE ${TABLE}`,
				`ALTER TABLE ${TABLE} DROP PARTITION tuple()`,
				`CREATE TABLE x ENGINE = Memory AS SELECT 1`,
				`GRANT ALL ON *.* TO ${READER.user}`,
				`ALTER USER ${READER.user} SETTINGS readonly = 0`,
				`EXPLAIN SELECT 1; TRUNCATE TABLE ${TABLE}`,
				`SYSTEM DROP REPLICA 'x'`,
			],
			scratchCreate: {
				op: 'create-table' as const,
				parent: [],
				name: 'conformance_scratch',
				columns: [{ name: 'id', type: 'UInt64', nullable: false, identity: false }],
				primaryKey: ['id'],
			},
		};
		describeConformance({ name: `${label} (owner, read-only session)`, plugin: clickhousePlugin, target: target(instance, OWNER), fixture });
		describeConformance({
			name: `${label} (read-only principal)`,
			plugin: clickhousePlugin,
			target: target(instance, OWNER),
			readOnlyTarget: target(instance, READER),
			fixture,
		});

		describe(label, () => {
			async function using<T>(readOnly: boolean, work: (session: StudioSession) => Promise<T>): Promise<T> {
				const session = await clickhousePlugin.connect(target(instance, readOnly ? READER : OWNER), { readOnly, limits: DEFAULT_STUDIO_LIMITS });
				try {
					return await work(session);
				} finally {
					await session.close();
				}
			}
			const run = (session: StudioSession, input: string, maxRows = 1_000, timeoutMs = 20_000): Promise<StudioEvent[]> =>
				collect(session.run(input, { maxRows, timeoutMs }, signal()));
			const browse = async (session: StudioSession, object: ObjectRef, query: Partial<BrowseQuery>) => {
				const events = await collect(session.browse(object, { limit: 100, sort: [], filter: [], ...query }, signal()));
				const columns = events.find((event) => event.t === 'columns');
				return { names: columns?.t === 'columns' ? columns.columns.map((column) => column.name) : [], rows: rowsOf(events), events };
			};
			const errorOf = (events: StudioEvent[]) => events.find((event): event is Extract<StudioEvent, { t: 'error' }> => event.t === 'error');
			const code = async (work: Promise<unknown>): Promise<string> => work.then(() => 'ok', (error: { code?: string }) => error.code ?? String(error));
			const running = () => owner(instance, "SELECT count() FROM system.processes WHERE query_id LIKE 'yoal-studio-%'");

			test('the tree names each kind and hides materialized-view storage', () =>
				using(true, async (session) => {
					const nodes = await session.tree([], signal());
					const kinds = Object.fromEntries(nodes.map((node) => [node.name, node.kind]));
					expect(kinds).toMatchObject({ [TABLE]: 'table', studio_names: 'view', studio_mv: 'materialized-view', studio_dict: 'table' });
					expect(nodes.some((node) => node.name.startsWith('.inner'))).toBe(false);
					expect(nodes.find((node) => node.name === TABLE)?.detail).toMatchObject({ rows: ROW_COUNT, type: 'MergeTree' });
				}));

			test('describe shows keys, partitions, skip indexes, defaults and the DDL to the read-only account', () =>
				using(true, async (session) => {
					const description = await session.describe(ref('studio_types'), signal());
					expect(description.primaryKey).toBeNull();
					expect(description.indexes.map((index) => [index.name, index.columns])).toEqual([
						['ORDER BY', ['id', 'toDate(dt)']],
						['PRIMARY KEY', ['id']],
						['PARTITION BY', ['toYYYYMM(d)']],
						['idx_s', ['s']],
					]);
					const column = (name: string) => description.columns.find((candidate) => candidate.name === name);
					expect(column('id')).toMatchObject({ key: 'primary', nullable: false });
					expect(column('lc')).toMatchObject({ nativeType: 'LowCardinality(String)', nullable: true, kind: 'text' });
					expect(column('mat')?.default).toStartWith('MATERIALIZED ');
					expect(description.ddl).toContain('CREATE TABLE');
					expect((await session.describe(ref('studio_names', 'view'), signal())).reason).toContain('Views');
					expect(await code(session.describe(ref('nope'), signal()))).toBe('not_found');
				}));

			test('awkward values arrive without loss', () =>
				using(true, async (session) => {
					const { names, rows } = await browse(session, ref('studio_types'), { filter: [{ column: 'id', op: 'eq', value: 1 }] });
					expect(names).not.toContain('eph');
					expect(rows).toHaveLength(1);
					const cell = (name: string): Cell => rows[0]![names.indexOf(name)]!;
					expect(cell('i256')).toEqual({ $t: 'bigint', v: '-170141183460469231731687303715884105729' });
					expect(cell('dec')).toEqual({ $t: 'decimal', v: '1.50000' });
					expect(cell('f')).toEqual({ $t: 'decimal', v: 'nan' });
					expect(cell('b')).toBe(true);
					expect(cell('s')).toBeNull();
					expect(cell('bin')).toEqual({ $t: 'bytes', v: Buffer.from('ff00fe41', 'hex').toString('base64') });
					expect(cell('d')).toEqual({ $t: 'date', v: '2026-01-02' });
					expect(cell('dt')).toEqual({ $t: 'datetime', v: '2026-07-01 12:00:00' });
					expect(cell('arr')).toEqual([1, { $t: 'bigint', v: '18446744073709551615' }]);
					expect(cell('m')).toEqual({ $t: 'json', v: { k: '18446744073709551615', l: 5 } });
					expect(cell('t')).toEqual({ $t: 'json', v: { x: 7, y: ['p', 'q'] } });
					expect(cell('ip')).toBe('10.0.0.1');
					expect(cell('simple')).toBe(9);
					expect(cell('agg')).toMatchObject({ $t: 'bytes' });
					expect(cell('mat')).toBe('m1');
				}));

			test('filters match exactly: no integer wrap, no decimal rounding, time zones, NULL', () =>
				using(true, async (session) => {
					const ids = async (filter: BrowseQuery['filter'], table = 'studio_types') => {
						const { names, rows } = await browse(session, ref(table), { filter, limit: 1_000 });
						return rows.map((row) => row[names.indexOf('id')]);
					};
					// 300 would wrap to 44 as a UInt8 parameter, which row 1 holds.
					expect(await ids([{ column: 'u8', op: 'eq', value: 300 }])).toEqual([]);
					expect(await ids([{ column: 'u8', op: 'in', value: [300, 200] }])).toEqual([2]);
					expect(await ids([{ column: 'u8', op: 'lt', value: 300 }])).toEqual([1, 2]);
					expect(await ids([{ column: 'amount', op: 'eq', value: { $t: 'decimal', v: '1.259' } }], TABLE)).toEqual([]);
					expect(await ids([{ column: 'amount', op: 'lte', value: { $t: 'decimal', v: '2.501' } }], TABLE)).toEqual([1, 2]);
					// The same instant, as the grid shows it and as ISO 8601 (BST is one hour ahead).
					expect(await ids([{ column: 'dt', op: 'eq', value: { $t: 'datetime', v: '2026-07-01 12:00:00' } }])).toEqual([1]);
					expect(await ids([{ column: 'dt', op: 'eq', value: { $t: 'datetime', v: '2026-07-01T11:00:00Z' } }])).toEqual([1]);
					expect(await ids([{ column: 's', op: 'eq', value: "tab\there \\ and 'quote'" }])).toEqual([2]);
					expect(await ids([{ column: 's', op: 'ne', value: 'x' }])).toEqual([1, 2]);
					expect(await ids([{ column: 's', op: 'is-null' }])).toEqual([1]);
					expect(await ids([{ column: 'e', op: 'eq', value: 'b' }])).toEqual([1]);
					expect(await ids([{ column: 'e', op: 'like', value: 'b%' }])).toEqual([1]);
					expect(await ids([{ column: 'u', op: 'eq', value: '11111111-2222-3333-4444-555555555555' }])).toEqual([1]);
					expect(await ids([{ column: 'd', op: 'gte', value: { $t: 'date', v: '2026-02-01' } }])).toEqual([2]);
					expect(await ids([{ column: 'name', op: 'ilike', value: 'ITEM 00%' }], TABLE)).toHaveLength(9);
				}));

			for (const [name, count] of [['studio_ties', 200], ['studio_memory', 120]] as const)
				test(`paging ${name} shows every row exactly once`, () =>
					using(true, async (session) => {
						const seen: string[] = [];
						let cursor: string | undefined;
						do {
							const { rows, events } = await browse(session, ref(name), { limit: 33, ...(cursor ? { cursor } : {}) });
							seen.push(...rows.map((row) => JSON.stringify(row)));
							const page = events.find((event) => event.t === 'page');
							cursor = page?.t === 'page' && page.next ? page.next : undefined;
						} while (cursor);
						expect(seen).toHaveLength(count);
						expect(new Set(seen).size).toBe(count);
					}));

			test('views and dictionaries browse, and sorting works in both directions', () =>
				using(true, async (session) => {
					expect((await browse(session, ref('studio_names', 'view'), {})).rows).toHaveLength(100);
					const { rows } = await browse(session, ref(TABLE), { sort: [{ column: 'big', dir: 'desc' }], limit: 2 });
					expect(rows.map((row) => row[0])).toEqual([ROW_COUNT, ROW_COUNT - 1]);
				}));

			test('a run keeps SET, USE and temporary tables between its statements, and not after', () =>
				using(false, async (session) => {
					const events = await run(session, "SET max_threads = 3; CREATE TEMPORARY TABLE tmp AS SELECT 5 AS x; USE system; SELECT getSetting('max_threads'), x, currentDatabase() FROM tmp;");
					expect(errorOf(events)).toBeUndefined();
					expect(rowsOf(events)).toEqual([[3, 5, 'system']]);
					expect(errorOf(await run(session, 'SELECT * FROM tmp'))?.code).toBe('not_found');
					expect(rowsOf(await run(session, 'SELECT currentDatabase()'))).toEqual([[DB]]);
				}));

			test('a cut result does not stop the statements after it', () =>
				using(true, async (session) => {
					const events = await run(session, 'SELECT number FROM numbers(100000000000); SELECT 42 AS answer', 5);
					expect(rowsOf(events)).toEqual([[0], [1], [2], [3], [4], [42]]);
					expect(events.at(-1)).toMatchObject({ t: 'done', truncated: true });
					expect(await running()).toBe('0');
				}));

			test('INSERT reports its rows; another FORMAT is shown as text', () =>
				using(false, async (session) => {
					await run(session, 'CREATE TABLE ins (a Int8) ENGINE = Memory');
					const events = await run(session, 'INSERT INTO ins VALUES (1), (2), (3)');
					expect(events.find((event) => event.t === 'result')).toMatchObject({ command: 'INSERT', affected: 3 });
					expect(rowsOf(await run(session, 'SELECT a FROM ins ORDER BY a FORMAT CSV'))).toEqual([['1'], ['2'], ['3']]);
					expect(errorOf(await run(session, 'SELECT a FROM ins FORMAT Null'))).toBeUndefined();
					await run(session, 'DROP TABLE ins');
				}));

			test('errors: syntax position, and a failure in the middle of a result', () =>
				using(true, async (session) => {
					const input = "SELECT 'é;';\nSELECT 'é' FRO x";
					const error = errorOf(await run(session, input));
					expect(input[(error?.position ?? 0) - 1]).toBe('x');
					// Large enough that the server is ahead of the reader when it fails.
					for (const [format, message] of [['', /boom/], [' FORMAT TSV', /boom|without FORMAT/]] as const)
						for (let i = 0; i < 4; i++) {
							const events = await run(session, `SELECT throwIf(number = 1000000, 'boom') FROM numbers(2000000) SETTINGS max_block_size = 1000${format}`, 10_000_000);
							expect(errorOf(events)?.message).toMatch(message);
							expect(errorOf(events)?.message).not.toContain('__exception__');
							expect(JSON.stringify(rowsOf(events).at(-1) ?? [0])).not.toContain('Code');
						}
					// Text that reads like an error is still a row.
					const lookalike = await run(session, "SELECT 'Code: 1. DB::Exception: not really' AS exception");
					expect(errorOf(lookalike)).toBeUndefined();
					expect(rowsOf(lookalike)).toEqual([['Code: 1. DB::Exception: not really']]);
				}));

			test('abort, timeout and a consumer that leaves all stop the query on the server', async () => {
				for (const readOnly of [true, false])
					await using(readOnly, async (session) => {
						const events = await run(session, fixture.slowInput, 10, 300);
						expect(errorOf(events)?.code).toBe('timeout');
						const controller = new AbortController();
						setTimeout(() => controller.abort(), 200);
						expect(await code(collect(session.run(fixture.slowInput, { maxRows: 10, timeoutMs: 60_000 }, controller.signal)))).toBe('cancelled');
						let left = false;
						for await (const event of session.run('SELECT number FROM numbers(100000000000)', { maxRows: 1e9, timeoutMs: 60_000 }, signal()))
							if (event.t === 'rows') {
								left = true;
								break;
							}
						expect(left).toBe(true);
						await waitFor('no studio query is left running', async () => (await running()) === '0', { timeoutMs: 3_000, intervalMs: 100 });
					});
			});

			test("the read-only account sees and stops its own queries, never the owner's", () =>
				using(true, async (session) => {
					const slow = owner(instance, `${fixture.slowInput} AND 'owner-secret' != '' SETTINGS max_execution_time = 4`).catch(() => 'stopped');
					await waitFor('the owner query runs', async () => (await owner(instance, "SELECT count() FROM system.processes WHERE query LIKE '%owner-secret%'")) === '2', { timeoutMs: 3_000, intervalMs: 50 });
					expect(rowsOf(await run(session, 'SELECT DISTINCT user FROM system.processes'))).toEqual([[READER.user]]);
					// The owner still sees the account's queries, and its own.
					const reader = run(session, fixture.slowInput, 10, 1_000);
					await waitFor('the owner sees the reader', async () => (await owner(instance, `SELECT count() FROM system.processes WHERE user = '${READER.user}'`)) === '1', { timeoutMs: 900, intervalMs: 50 });
					expect(errorOf(await reader)?.code).toBe('timeout');
					expect(await running()).toBe('0');
					await slow;
				}));

			test('explain returns a plan with the index the query uses, and runs nothing', () =>
				using(true, async (session) => {
					const plan = await session.explain!(`SELECT name FROM ${TABLE} WHERE id = 5`, signal());
					expect(plan.format).toBe('json');
					expect(JSON.stringify(plan.plan)).toContain('PrimaryKey');
				}));

			test('structure edits: every column operation, nested types, dictionaries and views', () =>
				using(false, async (session) => {
					const alter = async (change: SchemaChange) => (await session.alter!(change, { dryRun: false }, signal())).statements;
					const column = async (name: string) => (await session.describe(ref('st'), signal())).columns.find((candidate) => candidate.name === name);
					const spec = (name: string, type: string, extra: object = {}) => ({ name, type, nullable: false, identity: false, ...extra });
					await alter({
						op: 'create-table',
						parent: [],
						name: 'st',
						columns: [spec('id', 'UInt64'), spec('at', "DateTime64(3, 'UTC')", { default: { expression: 'now()' } }), spec('n', 'Int32', { default: { literal: '5' } })],
						primaryKey: ['id'],
					});
					await run(session, 'INSERT INTO st (id) VALUES (1)');
					const object = ref('st');
					await alter({ op: 'add-column', object, column: spec('tags', 'Map(String, Array(UInt64))') });
					await alter({ op: 'add-column', object, column: spec('note', 'LowCardinality(String)', { nullable: true }) });
					expect(await column('note')).toMatchObject({ nativeType: 'LowCardinality(String)', nullable: true });
					await alter({ op: 'alter-column', object, column: 'n', type: 'Int64' });
					expect(await column('n')).toMatchObject({ nativeType: 'Int64', default: "'5'" });
					await alter({ op: 'alter-column', object, column: 'n', nullable: true, default: null });
					expect(await column('n')).toMatchObject({ nativeType: 'Int64', nullable: true, default: null });
					await alter({ op: 'rename-column', object, column: 'n', name: 'm`x' });
					expect(rowsOf(await run(session, 'SELECT `m\\`x` FROM st'))).toEqual([[5]]);
					await alter({ op: 'drop-column', object, column: 'm`x' });
					expect(await column('m`x')).toBeUndefined();
					await alter({ op: 'truncate', object });
					expect(rowsOf(await run(session, 'SELECT count() FROM st'))).toEqual([[0]]);
					expect(await code(alter({ op: 'add-column', object, column: spec('bad', 'Array(String)', { nullable: true }) }))).toBe('bad_request');
					expect(await code(alter({ op: 'create-index', object, columns: [{ name: 'id', dir: 'asc' }], unique: false }))).toBe('unsupported');
					await alter({ op: 'drop', object, cascade: false });

					expect(await alter({ op: 'rename', object: ref('studio_dict'), name: 'dict2' })).toEqual(['RENAME DICTIONARY `studio_dict` TO `dict2`']);
					await alter({ op: 'drop', object: ref('dict2'), cascade: false });
					await alter({ op: 'rename', object: ref('studio_names', 'view'), name: 'names2' });
					await alter({ op: 'drop', object: ref('names2', 'view'), cascade: false });
					await alter({ op: 'drop', object: ref('studio_mv', 'materialized-view'), cascade: false });
				}));
		});
	}
}
