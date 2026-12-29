import { describe, expect, test } from 'bun:test';
import { columnTypeSchema, StudioError, type BrowseQuery, type SchemaChange } from '../../protocol.ts';
import { renderAlter, typeSql } from './ddl.ts';
import { ClickHouseError, errorCode, lineChunks, parseException, toStudio } from './http.ts';
import { buildBrowse, encodeCursor, quoteIdent, splitStatements, stringLiteral, syntaxErrorPosition, type ColumnMeta, type TableMeta } from './sql.ts';
import { encodeCell, isNullable, kindOf, parseLine, splitTopLevel, withoutNullable } from './types.ts';

const column = (name: string, type: string, defaultKind = '', defaultExpression = ''): ColumnMeta => ({
	name,
	type,
	kind: kindOf(type),
	nullable: isNullable(type),
	defaultKind,
	defaultExpression,
});
const table: TableMeta = {
	name: 'events',
	engine: 'ReplacingMergeTree',
	sortingKey: 'toDate(at), id',
	columns: [
		column('id', 'UInt8'),
		column('at', "DateTime('Europe/London')"),
		column('amount', 'Decimal(12, 2)'),
		column('note', 'LowCardinality(Nullable(String))'),
		column('tags', 'Array(String)'),
		column('f', 'Float64'),
		column('eph', 'String', 'EPHEMERAL'),
	],
};
const browse = (query: Partial<BrowseQuery>, on = table) => buildBrowse(on, { limit: 100, sort: [], filter: [], ...query });
const refusal = (work: () => unknown): string => {
	try {
		work();
	} catch (error) {
		return (error as StudioError).code;
	}
	return 'accepted';
};

describe('statements', () => {
	test('splits on top-level semicolons only', () => {
		const input = "SELECT ';', `a;b`, \"c;\" -- ; no\n; /* ; */ # ; x\n insert into t values ('it''s; \\'fine\\';');\n;$t$ ; $t$; (WITH 1 AS x SELECT x)";
		const found = splitStatements(input);
		expect(found.map((statement) => statement.keyword)).toEqual(['SELECT', 'INSERT', 'SQL', 'WITH']);
		for (const statement of found) expect(input.slice(statement.offset, statement.offset + statement.text.length)).toBe(statement.text);
		expect(splitStatements(' ;; -- nothing\n')).toEqual([]);
	});

	test('a syntax error position counts characters, not bytes', () => {
		const [, second] = splitStatements("SELECT 1; SELECT 'é' FRO x");
		expect(syntaxErrorPosition(second!, 'Syntax error: failed at position 17 (x): x.')).toBe("SELECT 1; SELECT 'é' FRO x".indexOf('x') + 1);
		expect(syntaxErrorPosition(second!, 'Unknown table')).toBeUndefined();
	});

	test('names and literals are escaped with backslashes', () => {
		expect(quoteIdent('a`b\\c')).toBe('`a\\`b\\\\c`');
		expect(stringLiteral("it's \\")).toBe("'it\\'s \\\\'");
		expect(refusal(() => quoteIdent(''))).toBe('bad_request');
	});
});

describe('browse', () => {
	test('orders by the sorting key, then by the physical row', () => {
		const plan = browse({ cursor: encodeCursor(200) });
		expect(plan.sql).toBe(
			'SELECT `id`, `at`, `amount`, `note`, `tags`, `f` FROM `events` ORDER BY toDate(at), id, _part, _part_offset LIMIT 101 OFFSET 200',
		);
		expect(browse({ sort: [{ column: 'f', dir: 'desc' }] }).sql).toContain('ORDER BY `f` DESC, _part, _part_offset');
	});

	test('other engines are read by one thread instead of being sorted', () => {
		const plan = browse({}, { ...table, engine: 'Memory', sortingKey: '' });
		expect(plan.sql).not.toContain('ORDER BY');
		expect(plan.settings).toEqual({ max_threads: '1' });
	});

	test('numbers are sent wider than the column, so they never wrap or lose digits', () => {
		const plan = browse({
			filter: [
				{ column: 'id', op: 'eq', value: 300 },
				{ column: 'amount', op: 'gt', value: { $t: 'decimal', v: '1.259' } },
			],
		});
		expect(plan.sql).toContain('`id` = {p0:Int256} AND `amount` > {p1:Decimal(76, 3)}');
		expect(plan.params).toEqual({ p0: '300', p1: '1.259' });
		expect(refusal(() => browse({ filter: [{ column: 'id', op: 'eq', value: '1 OR 1' }] }))).toBe('bad_request');
	});

	test('dates keep the column zone, NULLs count as different, text parameters are escaped', () => {
		const plan = browse({
			filter: [
				{ column: 'at', op: 'gte', value: { $t: 'datetime', v: '2026-07-01 12:00:00' } },
				{ column: 'note', op: 'ne', value: 'a\tb\\' },
				{ column: 'tags', op: 'like', value: '%x%' },
			],
		});
		expect(plan.sql).toContain("`at` >= parseDateTime64BestEffort({p0:String}, 9, 'Europe/London')");
		expect(plan.sql).toContain('(`note` != {p1:String} OR `note` IS NULL)');
		expect(plan.sql).toContain('toString(`tags`) LIKE {p2:String}');
		expect(plan.params['p1']).toBe('a\\tb\\\\');
	});

	test('unknown columns and bad cursors are refused', () => {
		expect(refusal(() => browse({ sort: [{ column: 'nope', dir: 'asc' }] }))).toBe('bad_request');
		expect(refusal(() => browse({ cursor: 'zzz' }))).toBe('bad_request');
	});
});

describe('types', () => {
	test('nested type names', () => {
		expect(splitTopLevel("a Enum8('x,(' = 1), Map(String, Array(UInt8))")).toEqual(["a Enum8('x,(' = 1)", 'Map(String, Array(UInt8))']);
		expect(kindOf('LowCardinality(Nullable(String))')).toBe('text');
		expect(kindOf('SimpleAggregateFunction(sum, Nullable(UInt64))')).toBe('bigint');
		expect(kindOf('Nested(a UInt8)')).toBe('json');
		expect(withoutNullable('LowCardinality(Nullable(String))')).toBe('LowCardinality(String)');
		expect(withoutNullable('Array(Nullable(String))')).toBe('Array(Nullable(String))');
	});

	test('values keep every digit and every byte', () => {
		expect(encodeCell('UInt64', '18446744073709551615')).toEqual({ $t: 'bigint', v: '18446744073709551615' });
		expect(encodeCell('Float64', 'nan')).toEqual({ $t: 'decimal', v: 'nan' });
		expect(encodeCell('Nullable(String)', null)).toBeNull();
		expect(encodeCell('Tuple(a UInt64, `b c` Array(UInt64))', { a: '7', 'b c': ['18446744073709551615'] })).toEqual({
			$t: 'json',
			v: { a: 7, 'b c': ['18446744073709551615'] },
		});
		const line = parseLine(Buffer.concat([Buffer.from('{"row":["é","'), Buffer.from([0xff, 0x00 + 0x41]), Buffer.from('"]}')])) as { row: unknown[] };
		expect(line.row[0]).toBe('é');
		expect(line.row[1]).toEqual(new Uint8Array([0xff, 0x41]));
	});
});

describe('errors', () => {
	test('an exception is found as text and inside JSON output', () => {
		const text = "Code: 395. DB::Exception: boom: 'x'. (SOME_NAME) (version 26.8.1.1 (official build))";
		for (const body of [text, `{"meta":[]}\n${JSON.stringify({ exception: text })}\n`, `{\n\t"data": [],\n\t"exception": ${JSON.stringify(text)}\n}\n`, `${text}\r\n286 abcdef\r\n__exception__\r\n`])
			expect(parseException(body)).toMatchObject({ code: 395, message: "boom: 'x'. (SOME_NAME)" });
		expect(parseException('<html>')).toBeNull();
	});

	test('codes map to studio errors', () => {
		expect([errorCode(164, true), errorCode(497, true), errorCode(497, false), errorCode(60, true), errorCode(62, true)]).toEqual(['read_only', 'read_only', 'forbidden', 'not_found', 'engine_error']);
		expect(toStudio(new ClickHouseError(62, 'bad'), true).message).toBe('Code 62: bad');
	});

	test('lines are joined across chunks', async () => {
		const chunks = ['{"a"', ':1}\n{"b":2}\n', '{"c"', ':3', '}'].map((part) => new TextEncoder().encode(part));
		const lines: string[] = [];
		for await (const group of lineChunks(new ReadableStream({ start: (c) => { for (const chunk of chunks) c.enqueue(chunk); c.close(); } }))) lines.push(...group.map((line) => Buffer.from(line).toString()));
		expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
	});
});

describe('structure edits', () => {
	const object = { path: ['t'], kind: 'table' as const };
	const spec = (name: string, type: string, extra: object = {}) => ({ name, type, nullable: false, identity: false, ...extra });
	const create = (primaryKey: string[], columns = [spec('id', 'UInt64'), spec('at', 'DateTime', { default: { expression: 'now()' } })]): SchemaChange => ({ op: 'create-table', parent: [], name: 't', columns, primaryKey });

	test('create-table makes a MergeTree ordered by the key', () => {
		expect(renderAlter(create(['id']))).toEqual(['CREATE TABLE `t` (\n  `id` UInt64,\n  `at` DateTime DEFAULT now()\n)\nENGINE = MergeTree\nORDER BY (`id`)']);
		expect(renderAlter(create([]))[0]).toEndWith('ORDER BY tuple()');
		expect(refusal(() => renderAlter(create(['id'], [spec('id', 'UInt64', { nullable: true })])))).toBe('bad_request');
		expect(refusal(() => renderAlter(create(['id'], [spec('id', 'UInt64', { identity: true })])))).toBe('bad_request');
	});

	test('nullability goes where ClickHouse wants it', () => {
		expect(typeSql('Int32', true)).toBe('Nullable(Int32)');
		expect(typeSql('LowCardinality(String)', true)).toBe('LowCardinality(Nullable(String))');
		expect(typeSql('Nullable(Int32)', false)).toBe('Int32');
		expect(refusal(() => typeSql('Array(String)', true))).toBe('bad_request');
		expect(refusal(() => typeSql('Int32) ENGINE = URL(', false))).toBe('bad_request');
	});

	test('alter-column drops the default first, and leaves computed columns alone', () => {
		const change = { op: 'alter-column', object, column: 'n', nullable: true, default: null } as SchemaChange;
		expect(renderAlter(change, { column: column('n', 'Int32', 'DEFAULT', '5') })).toEqual(['ALTER TABLE `t` MODIFY COLUMN `n` REMOVE DEFAULT', 'ALTER TABLE `t` MODIFY COLUMN `n` Nullable(Int32)']);
		expect(refusal(() => renderAlter(change, { column: column('n', 'Int32', 'ALIAS', 'id') }))).toBe('bad_request');
	});

	test('the protocol takes nested types and still refuses anything that is not one', () => {
		for (const type of ['Map(String, Array(UInt64))', "DateTime64(3, 'UTC')", 'LowCardinality(Nullable(String))', "Enum8('a' = 1, 'b' = -2)", 'Tuple(a UInt8, b String)', 'varchar(255)', 'integer[]', "enum('a','b')"])
			expect(columnTypeSchema.safeParse(type).success).toBe(true);
		for (const type of ['String; DROP TABLE t', 'String)', 'Array(String', 'String -- x', 'String DEFAULT 1, x Int8', "Enum8('a' = sleep(1))", 'Array(String) CODEC(ZSTD)', 'Array(/* */String)', ''])
			expect(columnTypeSchema.safeParse(type).success).toBe(false);
	});
});
