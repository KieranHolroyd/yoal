import { describe, expect, test } from 'bun:test';
import type { WorkloadActivation } from '@yoal/contracts';
import {
	buildCallStatements,
	capRow,
	jsonSafe,
	ownerCredentials,
	quoteFunctionName,
	rowsOf,
	runDatabaseCall,
	type CallClient,
	type CallConnectOptions,
	type CallStatement,
	type DatabaseCallTaskInput,
} from './database-call.ts';

/** `database.call` on the node (D286, docs/CRON.md §3.2). */

const input = (overrides: Partial<DatabaseCallTaskInput> = {}): DatabaseCallTaskInput => ({
	engine: 'postgres',
	function: 'public.refresh_stats',
	args: [30, 'daily', null],
	mode: 'select',
	timeoutSeconds: 60,
	resultBytes: 16 * 1024,
	...overrides,
});

const activation = (env: Record<string, string>, monitor?: Partial<NonNullable<WorkloadActivation['monitor']>>): WorkloadActivation =>
	({ workloadId: 'db_1', activationVersion: 'a'.repeat(64), env, files: {}, ...(monitor ? { monitor } : {}) }) as WorkloadActivation;

describe('SQL building', () => {
	test('postgres select: one transaction, statement timeout, optional role, bound arguments', () => {
		const built = buildCallStatements(input({ role: 'reporting' }));
		expect(built.transaction).toBe(true);
		expect(built.statements).toEqual([
			{ text: 'SET LOCAL statement_timeout = 60000', params: [] },
			{ text: 'SET LOCAL ROLE "reporting"', params: [] },
			{ text: 'SELECT "public"."refresh_stats"($1, $2, $3) AS result', params: [30, 'daily', null] },
		]);
	});

	test('postgres call, no schema, no arguments', () => {
		expect(buildCallStatements(input({ function: 'nightly', args: [], mode: 'call' })).statements).toEqual([
			{ text: 'SET LOCAL statement_timeout = 60000', params: [] },
			{ text: 'CALL "nightly"()', params: [] },
		]);
	});

	test('mysql: execution limit for SELECT only, ? placeholders, backticks', () => {
		const select = buildCallStatements(input({ engine: 'mysql', role: undefined, function: 'app.score', args: [1, true] }));
		expect(select).toEqual({
			transaction: false,
			statements: [
				{ text: 'SET SESSION max_execution_time = 60000', params: [] },
				{ text: 'SELECT `app`.`score`(?, ?) AS result', params: [1, true] },
			],
		});
		expect(buildCallStatements(input({ engine: 'mysql', function: 'app.rollup', args: ['x'], mode: 'call' })).statements).toEqual([
			{ text: 'CALL `app`.`rollup`(?)', params: ['x'] },
		]);
	});

	test('mariadb: max_statement_time in seconds covers CALL too', () => {
		expect(buildCallStatements(input({ engine: 'mariadb', function: 'rollup', args: [], mode: 'call', timeoutSeconds: 90 })).statements).toEqual([
			{ text: 'SET SESSION max_statement_time = 90', params: [] },
			{ text: 'CALL `rollup`()', params: [] },
		]);
	});

	test('a role is PostgreSQL only; names that are not plain identifiers are refused', () => {
		expect(() => buildCallStatements(input({ engine: 'mysql', role: 'reporting' }))).toThrow(/PostgreSQL only/);
		expect(() => quoteFunctionName('postgres', 'a"; drop table x; --')).toThrow();
		expect(() => quoteFunctionName('postgres', 'a.b.c')).toThrow();
		expect(() => buildCallStatements(input({ role: 'x"y' }))).toThrow();
		expect(quoteFunctionName('mariadb', 'sch.fn_1$')).toBe('`sch`.`fn_1$`');
	});
});

describe('credentials and results', () => {
	test('owner credentials come from the engine env names, else the monitor block', () => {
		expect(ownerCredentials('postgres', activation({ POSTGRES_USER: 'app', POSTGRES_PASSWORD: 'pw', POSTGRES_DB: 'appdb' }))).toEqual({
			username: 'app',
			password: 'pw',
			database: 'appdb',
		});
		expect(ownerCredentials('mariadb', activation({ MARIADB_USER: 'm', MARIADB_PASSWORD: 'p', MARIADB_DATABASE: 'd' }))).toEqual({ username: 'm', password: 'p', database: 'd' });
		expect(ownerCredentials('postgres', activation({}, { ownerUser: 'o', ownerPassword: 'q', databaseName: 'n' }))).toEqual({ username: 'o', password: 'q', database: 'n' });
		expect(() => ownerCredentials('mysql', activation({}))).toThrow(/no owner credentials/);
	});

	test('rows are JSON-safe', () => {
		expect(
			jsonSafe({ big: 12345678901234567890n, bytes: new Uint8Array([1, 2, 3]), at: new Date('2026-12-01T00:00:00Z'), nested: { list: [1n, 'a'] }, nan: Number.NaN }),
		).toEqual({ big: '12345678901234567890', bytes: 'AQID', at: '2026-12-01T00:00:00.000Z', nested: { list: ['1', 'a'] }, nan: 'NaN' });
	});

	test('the first row is cut to the byte limit; 0 keeps nothing', () => {
		expect(capRow({ result: 42 }, 100)).toEqual({ row: { result: 42 }, truncated: false });
		expect(capRow({ result: 42 }, 0)).toEqual({ row: null, truncated: false });
		const cut = capRow({ id: 1, text: 'x'.repeat(500), more: 'y' }, 64);
		expect(cut.truncated).toBe(true);
		expect(cut.row!.id).toBe(1);
		expect(String(cut.row!.text).length).toBeLessThan(64);
		expect(cut.row!.more).toBeUndefined();
		expect(JSON.stringify(cut.row).length).toBeLessThanOrEqual(64);
	});

	test('rows from nested MySQL CALL result sets', () => {
		expect(rowsOf([[{ a: 1 }, { a: 2 }], { affectedRows: 0 }])).toEqual([{ a: 1 }, { a: 2 }]);
		expect(rowsOf([{ result: 1 }])).toEqual([{ result: 1 }]);
		expect(rowsOf(undefined)).toEqual([]);
	});
});

describe('runDatabaseCall', () => {
	function fakeConnector(behaviour: (statements: CallStatement[]) => Promise<unknown>) {
		const seen: { options?: CallConnectOptions; statements?: CallStatement[]; transaction?: boolean; closed: number } = { closed: 0 };
		const connect = (options: CallConnectOptions): CallClient => {
			seen.options = options;
			return {
				run: async (statements, { transaction }) => {
					seen.statements = statements;
					seen.transaction = transaction;
					return behaviour(statements);
				},
				close: async () => {
					seen.closed += 1;
				},
			};
		};
		return { seen, connect };
	}

	test('connects over loopback as the owner and returns the first row', async () => {
		const { seen, connect } = fakeConnector(async () => [{ result: 7n }]);
		const result = await runDatabaseCall(input(), { port: 15432, activation: activation({ POSTGRES_USER: 'app', POSTGRES_PASSWORD: 'pw', POSTGRES_DB: 'appdb' }), connect });
		expect(result).toMatchObject({ rowCount: 1, row: { result: '7' }, truncated: false });
		expect(seen.options).toEqual({ adapter: 'postgres', hostname: '127.0.0.1', port: 15432, username: 'app', password: 'pw', database: 'appdb' });
		expect(seen.transaction).toBe(true);
		expect(seen.closed).toBe(1);
	});

	test('mysql and mariadb use the mysql adapter', async () => {
		const { seen, connect } = fakeConnector(async () => []);
		await runDatabaseCall(input({ engine: 'mariadb', mode: 'call' }), { port: 13306, activation: activation({ MARIADB_USER: 'm', MARIADB_PASSWORD: 'p', MARIADB_DATABASE: 'd' }), connect });
		expect(seen.options?.adapter).toBe('mysql');
		expect(seen.transaction).toBe(false);
	});

	test('a call that outlives its timeout is cut off and the connection closed', async () => {
		const { seen, connect } = fakeConnector(() => new Promise(() => undefined));
		const started = Date.now();
		await expect(
			runDatabaseCall(input({ timeoutSeconds: 0.05 }), { port: 1, activation: activation({ POSTGRES_USER: 'a', POSTGRES_PASSWORD: 'b', POSTGRES_DB: 'c' }), connect }),
		).rejects.toThrow(/timed out/);
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(seen.closed).toBe(1);
	});

	test('the driver error comes back as is', async () => {
		const { connect } = fakeConnector(async () => {
			throw new Error('function public.refresh_stats(integer, text, unknown) does not exist');
		});
		await expect(
			runDatabaseCall(input(), { port: 1, activation: activation({ POSTGRES_USER: 'a', POSTGRES_PASSWORD: 'b', POSTGRES_DB: 'c' }), connect }),
		).rejects.toThrow(/does not exist/);
	});
});
