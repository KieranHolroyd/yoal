import { describe, expect, test } from 'bun:test';
import {
	buildUpdate,
	filterSql,
	quoteIdent,
	readOnlyRefusal,
	splitStatements,
	type ColumnMeta,
	type TableMeta,
} from './sql.ts';

const col = (name: string, kind: ColumnMeta['kind'], extra: Partial<ColumnMeta> = {}): ColumnMeta => ({
	name,
	kind,
	nativeType: kind,
	nullable: true,
	unsigned: false,
	generated: false,
	autoIncrement: false,
	...extra,
});

const items: TableMeta = {
	name: 'studio_items',
	view: false,
	primaryKey: ['id'],
	columns: [
		col('id', 'number', { nullable: false }),
		col('name', 'text', { nullable: false }),
		col('amount', 'decimal'),
		col('big', 'bigint'),
		col('data', 'bytes'),
		col('meta', 'json'),
		col('created', 'datetime'),
		col('gen', 'number', { generated: true }),
	],
};

describe('quoteIdent', () => {
	test('backtick-quotes and doubles backticks', () => {
		expect(quoteIdent('users')).toBe('`users`');
		expect(quoteIdent('we`ird')).toBe('`we``ird`');
		expect(quoteIdent('a`; DROP TABLE x; --')).toBe('`a``; DROP TABLE x; --`');
	});
});

describe('splitStatements', () => {
	const texts = (input: string) => splitStatements(input).map((s) => s.text);
	test('ignores semicolons in strings, identifiers and comments', () => {
		expect(texts(`SELECT 'a;b', "c;d", \`e;f\`; SELECT 2`)).toEqual([`SELECT 'a;b', "c;d", \`e;f\``, 'SELECT 2']);
		expect(texts('SELECT 1 -- x; y\n; SELECT 2')).toEqual(['SELECT 1 -- x; y', 'SELECT 2']);
		expect(texts('SELECT 1 # x; y\n; SELECT 2')).toEqual(['SELECT 1 # x; y', 'SELECT 2']);
		expect(texts('SELECT /* a; b */ 1; SELECT 2')).toEqual(['SELECT /* a; b */ 1', 'SELECT 2']);
	});
});

describe('readOnlyRefusal', () => {
	const refusal = (sql: string) => {
		const [statement] = splitStatements(sql);
		if (!statement) throw new Error('no statement');
		return readOnlyRefusal(statement);
	};
	test('refuses the escape classes', () => {
		for (const sql of [
			'COMMIT',
			'BEGIN',
			'START TRANSACTION READ WRITE',
			'ROLLBACK',
			'SAVEPOINT a',
			"XA START 'x'",
			'CALL esc()',
			"PREPARE s FROM 'DELETE FROM t'",
			'EXECUTE s',
			"EXECUTE IMMEDIATE 'CALL esc()'",
			'SET SESSION transaction_read_only = OFF',
			'SET @@session.tx_read_only = 0',
			'set session transaction read write',
			'SET autocommit = 0',
			'SET STATEMENT transaction_read_only=0 FOR CREATE TABLE y (a INT)',
			'SET STATEMENT max_statement_time=1 FOR SELECT 1',
			"SET PASSWORD = 'x'",
			'BEGIN NOT ATOMIC COMMIT',
			'IF 1 THEN SELECT 1',
			'lbl: LOOP',
			'/*!50000 CALL esc() */',
			'SELECT 1 /*M!100100 , 2 */',
			"SELECT * FROM t INTO OUTFILE '/tmp/x'",
			"SELECT 1 INTO DUMPFILE '/tmp/x'",
			'ANALYZE TABLE t',
		])
			expect(refusal(sql), sql).not.toBeNull();
	});
});

describe('filters', () => {
	test('each operator is parameterised and quoted', () => {
		expect(filterSql(items, { column: 'name', op: 'eq', value: 'x' }, 'mysql')).toEqual({ sql: '`name` <=> ?', params: ['x'] });
		expect(filterSql(items, { column: 'name', op: 'eq', value: null }, 'mysql')).toEqual({ sql: '`name` IS NULL', params: [] });
		expect(filterSql(items, { column: 'name', op: 'ne', value: 'x' }, 'mysql')).toEqual({
			sql: 'NOT (`name` <=> ?)',
			params: ['x'],
		});
		expect(filterSql(items, { column: 'id', op: 'gte', value: 5 }, 'mysql')).toEqual({ sql: '`id` >= ?', params: [5] });
		expect(filterSql(items, { column: 'name', op: 'like', value: 'a%' }, 'mysql')).toEqual({
			sql: '`name` LIKE ?',
			params: ['a%'],
		});
		expect(filterSql(items, { column: 'name', op: 'ilike', value: 'A%' }, 'mysql')).toEqual({
			sql: 'LOWER(`name`) LIKE LOWER(?)',
			params: ['A%'],
		});
		expect(filterSql(items, { column: 'id', op: 'in', value: [1, 2] }, 'mysql')).toEqual({
			sql: '`id` IN (?, ?)',
			params: [1, 2],
		});
		expect(filterSql(items, { column: 'id', op: 'in', value: [] }, 'mysql')).toEqual({ sql: '0 = 1', params: [] });
		expect(filterSql(items, { column: 'big', op: 'is-null' }, 'mysql')).toEqual({ sql: '`big` IS NULL', params: [] });
		expect(filterSql(items, { column: 'big', op: 'not-null' }, 'mysql')).toEqual({ sql: '`big` IS NOT NULL', params: [] });
	});
});

describe('apply SQL', () => {
	test('update matches the key and the null-safe original', () => {
		expect(
			buildUpdate(items, { key: { id: 1 }, values: { name: 'new', amount: { $t: 'decimal', v: '1.50' } }, original: { name: 'old', big: null } }, 'mysql'),
		).toEqual({
			sql: 'UPDATE `studio_items` SET `name` = ?, `amount` = ? WHERE `id` = ? AND `name` <=> ? AND `big` IS NULL',
			params: ['new', { typed: 'DECIMAL', value: '1.50' }, 1, 'old'],
		});
	});
});
