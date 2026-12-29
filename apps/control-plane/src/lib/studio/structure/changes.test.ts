import { describe, expect, test } from 'bun:test';
import { sqlKeywords } from '../completion.js';
import { quoteIdent, selectStatement } from '../grid/browse.js';
import { columnEditChanges, columnSpec, commonTypes, editDraft, emptyColumn, hasIdentity, starterColumns, tableChange, typeError } from './changes.js';

describe('ClickHouse structure forms (D537)', () => {
	test('a new table starts with a plain key and NOT NULL columns', () => {
		const columns = starterColumns('clickhouse');
		expect(columns).toEqual([expect.objectContaining({ name: 'id', type: 'UInt64', nullable: false, identity: false })]);
		expect(tableChange({ parent: [], name: 't', columns, primaryKey: ['id'] }).ok).toBe(true);
		expect(emptyColumn('clickhouse').nullable).toBe(false);
		expect(emptyColumn('postgres').nullable).toBe(true);
		expect(hasIdentity('clickhouse')).toBe(false);
		expect(starterColumns('postgres')[0]).toMatchObject({ type: 'bigint', identity: true });
	});

	test('every suggested type is accepted by the form', () => {
		for (const dialect of ['postgres', 'mysql', 'mariadb', 'clickhouse'] as const)
			for (const type of commonTypes(dialect)) expect([type, typeError(type)]).toEqual([type, null]);
		expect(typeError('String; DROP TABLE t')).not.toBeNull();
		expect(columnSpec({ ...emptyColumn('clickhouse'), name: 'm', type: 'Map(String, Array(UInt64))' }).ok).toBe(true);
	});

	test('an edit sees a change inside quotes, not one of case or spacing', () => {
		const object = { path: ['t'], kind: 'table' as const };
		const column = { name: 'e', nativeType: "Enum8('a' = 1)", kind: 'enum' as const, nullable: false };
		const edit = (type: string) => columnEditChanges(object, column, { ...editDraft(column), type });
		expect(edit("enum8('a'  = 1)")).toEqual({ ok: true, value: [] });
		expect(edit("Enum8('A' = 1)")).toMatchObject({ ok: true, value: [{ op: 'alter-column', type: "Enum8('A' = 1)" }] });
	});
});

describe('SQL per dialect', () => {
	test('identifiers are quoted the way each engine reads them', () => {
		expect(quoteIdent('a`b\\', 'clickhouse')).toBe('`a\\`b\\\\`');
		expect(quoteIdent('a`b', 'mysql')).toBe('`a``b`');
		expect(selectStatement(['public', 'a"b'], 'postgres')).toBe('SELECT * FROM "public"."a""b" LIMIT 100');
	});

	test('ClickHouse completion leaves out what the engine does not have', () => {
		const words = sqlKeywords('clickhouse');
		expect(words).toContain('PREWHERE');
		for (const word of ['BEGIN', 'FOREIGN KEY', 'CREATE INDEX']) {
			expect(words).not.toContain(word);
			expect(sqlKeywords('postgres')).toContain(word);
		}
	});
});
