import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { migrate } from '@yoal/db';
import { ORG_PURGE_CHILD_TABLES, ORG_PURGE_KEPT, ORG_PURGE_NOT_ORG_SCOPED, ORG_PURGE_TABLES } from './org-purge-manifest.ts';

/**
 * The org purge must not leave a tenant's rows behind (docs/ORGANISATIONS.md O9). Every table the
 * migrations create is classified exactly once; a new table fails here until it is.
 */
describe('org purge manifest', () => {
	const sqlite = new Database(':memory:');
	migrate(sqlite);
	const tables = sqlite
		.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'sqlite_sequence' ORDER BY name")
		.all()
		.map((row) => row.name);
	const columns = (table: string) =>
		new Set(sqlite.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name));

	test('every table is classified exactly once', () => {
		const classified = [
			...ORG_PURGE_TABLES,
			...ORG_PURGE_KEPT,
			...ORG_PURGE_CHILD_TABLES.map((child) => child.table),
			...ORG_PURGE_NOT_ORG_SCOPED,
		];
		const counts = new Map<string, number>();
		for (const table of classified) counts.set(table, (counts.get(table) ?? 0) + 1);
		expect([...counts].filter(([, n]) => n > 1).map(([table]) => table)).toEqual([]);
		expect(tables.filter((table) => !counts.has(table))).toEqual([]);
		expect(classified.filter((table) => !tables.includes(table))).toEqual([]);
	});

	test('every org-swept table has org_id, and every org_id table is swept or kept', () => {
		for (const table of ORG_PURGE_TABLES) expect({ table, orgId: columns(table).has('org_id') }).toEqual({ table, orgId: true });
		const kept = new Set<string>([...ORG_PURGE_TABLES, ...ORG_PURGE_KEPT]);
		expect(tables.filter((table) => columns(table).has('org_id') && !kept.has(table))).toEqual([]);
	});

	test('child tables key by a column that exists, under a parent that is swept', () => {
		for (const child of ORG_PURGE_CHILD_TABLES) {
			expect({ child: child.table, column: columns(child.table).has(child.column) }).toEqual({ child: child.table, column: true });
			expect((ORG_PURGE_TABLES as readonly string[]).includes(child.parent)).toBe(true);
		}
	});
});
