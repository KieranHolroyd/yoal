import { describe, expect, test } from 'bun:test';
import { splitStatements } from './split.ts';
import {
	arrayLiteral,
	buildFilters,
	Params,
	quoteIdent,
	type ColumnMeta,
} from './sql.ts';

const texts = (input: string) => splitStatements(input).map((s) => s.text);

describe('splitStatements', () => {
	test('dollar quotes, with and without tags', () => {
		const fn = `create function f() returns int language plpgsql as $$ begin perform 1; return 2; end $$`;
		expect(texts(`${fn}; select 1`)).toEqual([fn, 'select 1']);
		const tagged = `do $body$ begin raise notice '$$;'; end $body$`;
		expect(texts(`${tagged};select 2`)).toEqual([tagged, 'select 2']);
		// $1 is a parameter and a$b$ is an identifier, neither opens a quote.
		expect(texts('select $1; select a$b$c from t; select 3')).toEqual(['select $1', 'select a$b$c from t', 'select 3']);
	});
});

describe('quoteIdent', () => {
	test('always quotes and doubles embedded quotes', () => {
		expect(quoteIdent('users')).toBe('"users"');
		expect(quoteIdent('Mixed Case')).toBe('"Mixed Case"');
		expect(quoteIdent('a"b')).toBe('"a""b"');
		expect(quoteIdent('x"; drop table t; --')).toBe('"x""; drop table t; --"');
	});
});

const col = (name: string, kind: ColumnMeta['kind'], castType: string, nullable = true, extra: Partial<ColumnMeta> = {}): ColumnMeta => ({
	name,
	kind,
	castType,
	typeOid: 0,
	nullable,
	...extra,
});

describe('text parameters', () => {
	test('array literals quote, escape and nest', () => {
		expect(arrayLiteral([1, null, 3], 'number')).toBe('{"1",NULL,"3"}');
		expect(arrayLiteral(['a"b', 'c\\d', '{,}'], 'text')).toBe('{"a\\"b","c\\\\d","{,}"}');
		expect(arrayLiteral([[1, 2], [3, 4]], 'number')).toBe('{{"1","2"},{"3","4"}}');
		expect(arrayLiteral([{ $t: 'bigint', v: '9007199254740993' }], 'bigint')).toBe('{"9007199254740993"}');
		expect(arrayLiteral([], 'text')).toBe('{}');
	});
});

describe('filter SQL', () => {
	const columns = new Map(
		[col('id', 'number', 'integer', false), col('name', 'text', 'text'), col('meta', 'json', 'jsonb'), col('pt', 'unknown', 'point')].map((c) => [c.name, c]),
	);
	const build = (filter: Parameters<typeof buildFilters>[0]) => {
		const params = new Params();
		return { sql: buildFilters(filter, columns, params), params: params.values };
	};

	test('comparisons bind text and cast to the column type', () => {
		expect(build([{ column: 'id', op: 'gte', value: 10 }])).toEqual({ sql: ['"id" >= $1::text::integer'], params: ['10'] });
		expect(build([{ column: 'name', op: 'ne', value: 'x' }])).toEqual({ sql: ['"name" <> $1::text'], params: ['x'] });
	});
});
