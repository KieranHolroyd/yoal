import { describe, expect, test } from 'bun:test';
import type { SQLQueryBindings } from 'bun:sqlite';
import type { LogFieldOp, LogFieldRef, LogQueryNode } from '@yoal/contracts';
import { compileSourceWhere, compileSqliteFilter } from './sqlite-compiler.ts';
import { seedLogFixtures } from './sqlite-fixtures.test-support.ts';
import { SQLITE_LOG_SOURCES } from './sqlite-sources.ts';
import { type LogReadBoundary } from './types.ts';

/**
 * The placeholder parser only yields text nodes, so these tests build ASTs by hand and run the
 * compiled SQL against a seeded hot tail (sqlite-fixtures.test-support.ts).
 */
const sqlite = seedLogFixtures();
const union = SQLITE_LOG_SOURCES.map((source) => source.select).join('\nUNION ALL\n');

function ids(node: LogQueryNode | null): string[] {
	const filter = compileSqliteFilter(node);
	return sqlite
		.query<{ id: string }, SQLQueryBindings[]>(
			`SELECT u.tag || ':' || u.seq AS id FROM (${union}) u WHERE ${filter.sql} ORDER BY u.ts`,
		)
		.all(...(filter.params as SQLQueryBindings[]))
		.map((row) => row.id);
}

const attr = (key: string): LogFieldRef => ({ kind: 'attribute', key });
const field = (ref: LogFieldRef, op: LogFieldOp, value: string | number): LogQueryNode => ({ type: 'field', field: ref, op, value });
const not = (child: LogQueryNode): LogQueryNode => ({ type: 'not', child });

const ALL = ['le:1', 'le:2', 'sle:1', 'le:3', 'pll:1', 'le:4', 'lr:1', 'lr:2', 'le:5', 'le:6'];

describe('sqlite compiler: attributes and resource', () => {
	test('keys outside the safe character set never match instead of reaching SQL', () => {
		expect(ids(field(attr(`x') OR 1=1 --`), 'eq', '1'))).toEqual([]);
		expect(ids(not(field(attr('a"b'), 'eq', '1')))).toEqual(ALL);
	});
});

describe('sqlite compiler: boundary', () => {
	function bounded(boundary: LogReadBoundary): string[] {
		const out: string[] = [];
		for (const source of SQLITE_LOG_SOURCES) {
			const where = compileSourceWhere(source, boundary, { sql: '1', params: [] }, null);
			if (!where) continue;
			out.push(
				...sqlite
					.query<{ id: string }, SQLQueryBindings[]>(`SELECT u.tag || ':' || u.seq AS id FROM (${where.sql}) u`)
					.all(...(where.params as SQLQueryBindings[]))
					.map((row) => row.id),
			);
		}
		return out.sort();
	}

	test('org_id is always ANDed in, even for a scope id that belongs to another org', () => {
		expect(
			bounded({
				orgId: 'org_1',
				scopes: [
					{ kind: 'project', id: 'prj_a' },
					{ kind: 'project', id: 'prj_x' },
				],
				crossOrg: false,
			}),
		).toEqual(['le:1', 'le:2', 'le:3', 'le:4', 'lr:2']);
	});

	test('platform scopes need a cross-org boundary; it never relaxes tenant scopes', () => {
		const scopes = [
			{ kind: 'platform' as const, id: 'node_1' },
			{ kind: 'project' as const, id: 'prj_x' },
		];
		expect(bounded({ orgId: 'org_1', scopes, crossOrg: false })).toEqual([]);
		expect(bounded({ orgId: 'org_1', scopes, crossOrg: true })).toEqual(['lr:1']);
	});

	test('an empty boundary reads nothing', () => {
		expect(bounded({ orgId: 'org_1', scopes: [], crossOrg: true })).toEqual([]);
	});
});
