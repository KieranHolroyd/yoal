import { describe, expect, test } from 'bun:test';
import type { LogPipeStage, LogQueryNode } from '@yoal/contracts';
import {
	SqlParams,
	boundarySql,
	compileBuiltinFacets,
	compileBuiltinSparklines,
	compileContext,
	compileCount,
	compileGet,
	compileHistogram,
	compileMapFacets,
	compileMapKeys,
	compileMapSparklines,
	compileSearch,
	compileTable,
	escapeParamString,
	filterSql,
	type ClickHouseCompileOptions,
	type CompiledLogQuery,
} from './clickhouse-compiler.ts';
import type { LogReadBoundary, LogStoreRead } from './types.ts';

const boundary: LogReadBoundary = { orgId: 'org_1', scopes: [{ kind: 'project', id: 'prj_1' }], crossOrg: false };
const TEXT: ClickHouseCompileOptions = { textIndex: 'text' };
const NONE: ClickHouseCompileOptions = { textIndex: null };

function read(filter: LogQueryNode | null = null, pipes: LogPipeStage[] = [], scope = boundary): LogStoreRead {
	return { boundary: scope, ast: { filter, pipes }, from: 1_000, to: 2_000 };
}

function frag(node: LogQueryNode, options: ClickHouseCompileOptions = TEXT): { sql: string; params: Record<string, unknown> } {
	const params = new SqlParams();
	return { sql: filterSql(node, params, options), params: params.values };
}


const field = (name: string, op: 'eq' | 'wildcard' | 'regex' | 'gt' | 'gte' | 'lt' | 'lte', value: string | number): LogQueryNode => ({
	type: 'field',
	field: name.startsWith('@')
		? { kind: 'attribute', key: name.slice(1) }
		: name.startsWith('resource.')
			? { kind: 'resource', key: name.slice(9) }
			: { kind: 'builtin', name: name as never },
	op,
	value,
});

/** Every statement must carry the tenancy clause with this org and scope as parameters. */
function expectTenancy(compiled: CompiledLogQuery, org = 'org_1', scope = 'prj_1'): void {
	expect(compiled.sql).toMatch(/org_id = \{p\d+:String\}/);
	expect(compiled.sql).toMatch(/scope_id IN \{p\d+:Array\(String\)\}/);
	const values = Object.values(compiled.params);
	expect(values).toContain(org);
	expect(values).toContainEqual([scope]);
}

describe('tenancy', () => {
	test('an empty boundary is nothing, never everything', () => {
		expect(boundarySql({ orgId: 'org_1', scopes: [], crossOrg: true }, new SqlParams())).toBe('0');
		expect(compileSearch(read(null, [], { orgId: 'org_1', scopes: [], crossOrg: false }), { limit: 10, order: 'desc' }, TEXT).sql).toContain('WHERE 0 AND');
	});

	test('cross-org reads drop the org only for platform and edge scopes', () => {
		const params = new SqlParams();
		const sql = boundarySql(
			{
				orgId: 'org_1',
				scopes: [
					{ kind: 'platform', id: 'node_1' },
					{ kind: 'project', id: 'p' },
					{ kind: 'edge', id: 'e' },
				],
				crossOrg: true,
			},
			params,
		);
		expect(sql).toBe(
			'((org_id = {p0:String} AND ((scope_kind = {p1:String} AND scope_id IN {p2:Array(String)}))) OR ((scope_kind = {p3:String} AND scope_id IN {p4:Array(String)}) OR (scope_kind = {p5:String} AND scope_id IN {p6:Array(String)})))',
		);
		expect(params.values.p1).toBe('project');
		expect(params.values.p3).toBe('platform');
		expect(params.values.p5).toBe('edge');
		// Without crossOrg, platform scopes stay inside the org.
		const scoped = new SqlParams();
		expect(boundarySql({ orgId: 'o', scopes: [{ kind: 'platform', id: 'n' }], crossOrg: false }, scoped)).toBe(
			'(org_id = {p0:String} AND ((scope_kind = {p1:String} AND scope_id IN {p2:Array(String)})))',
		);
	});

	test('every compiled statement carries the boundary', () => {
		const r = read({ type: 'text', value: 'x', phrase: false }, [{ type: 'patterns' }]);
		const anchor = { ts: 1_500, id: 'le:1', scopeKind: 'project', scopeId: 'prj_1', stream: 'deployment:d' };
		const statements: CompiledLogQuery[] = [
			compileSearch(r, { limit: 10, order: 'desc' }, TEXT),
			compileGet(boundary, 'le:1'),
			compileContext(boundary, anchor, 'before', 5),
			compileContext(boundary, anchor, 'after', 5),
			compileHistogram(r, 60_000, TEXT),
			compileCount(r, TEXT),
			compileBuiltinFacets(r, ['level', 'service'], 5, TEXT),
			compileBuiltinSparklines(r, ['level'], 60_000, TEXT),
			compileMapKeys(r, 'attributes', 30, TEXT),
			compileMapFacets(r, 'attributes', ['http.status'], 5, TEXT),
			compileMapSparklines(r, 'resource', ['host.name'], 60_000, TEXT),
			compileTable(r, TEXT),
			compileTable(read(null, [{ type: 'stats', aggregations: [{ fn: 'count', alias: 'count' }], by: [] }]), TEXT),
			compileTable(read(null, [{ type: 'dedup', field: { kind: 'builtin', name: 'body' } }]), TEXT),
		];
		for (const statement of statements) expectTenancy(statement);
		// The patterns join reads log_patterns under the same boundary.
		expect(compileTable(r, TEXT).sql.match(/org_id = /g)).toHaveLength(2);
	});

	test('user text never reaches the SQL', () => {
		const evil = "x' OR 1=1 --";
		const compiled = compileSearch(
			read({
				type: 'and',
				children: [
					{ type: 'text', value: evil, phrase: true },
					field('@' + evil, 'eq', evil),
					field('deployment', 'wildcard', evil),
					field('body', 'regex', evil),
				],
			}),
			{ limit: 10, order: 'desc' },
			TEXT,
		);
		expect(compiled.sql).not.toContain('OR 1=1');
		expect(compiled.sql).not.toContain("'x");
	});
});

describe('filters', () => {
	test('phrases and punctuated words are substrings; LIKE metacharacters are literal', () => {
		expect(frag({ type: 'text', value: 'connection reset', phrase: true })).toEqual({ sql: 'body ILIKE {p0:String}', params: { p0: '%connection reset%' } });
		expect(frag({ type: 'text', value: '100%_done*', phrase: false })).toEqual({ sql: 'body ILIKE {p0:String}', params: { p0: '%100\\\\%\\\\_done*%' } });
		expect(frag({ type: 'text', value: 'a.b', phrase: false }, NONE).sql).toBe('positionCaseInsensitive(body, {p0:String}) > 0');
	});

	test('string parameters are escaped for the HTTP param format', () => {
		expect(escapeParamString('a\tb\\c\nd')).toBe('a\\tb\\\\c\\nd');
		expect(frag(field('@k', 'eq', 'tab\there')).params.p1).toBe('tab\\there');
	});

	test('eq folds the value with ASCII-only lower, like the column (non-ASCII letters are not folded)', () => {
		expect(Object.values(frag(field('@user', 'eq', 'Émile')).params)).toEqual(['user', 'Émile']);
		expect(Object.values(frag(field('@user', 'eq', 'ABC-Def')).params)).toEqual(['user', 'abc-def']);
	});
});
