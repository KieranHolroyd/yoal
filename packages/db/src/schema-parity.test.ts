import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { checkSchemaParity, compareSchema } from './schema-parity.ts';

describe('migrations match schema.ts (D492)', () => {
	test('every schema.ts table and column is created by the migrations, with the same type and flags', () => {
		const report = checkSchemaParity();
		expect(report.tables).toBeGreaterThan(100);
		expect(report.errors).toEqual([]);
	});

	test('reports a column that schema.ts declares but no migration creates', () => {
		const sqlite = new Database(':memory:');
		sqlite.run('CREATE TABLE nodes (id TEXT PRIMARY KEY)');
		const report = compareSchema(sqlite);
		expect(report.errors).toContain('column nodes.name is in schema.ts but no migration creates it');
		expect(report.errors.some((error) => error.startsWith('table ') && error.includes('no migration creates it'))).toBe(true);
		sqlite.close();
	});
});
