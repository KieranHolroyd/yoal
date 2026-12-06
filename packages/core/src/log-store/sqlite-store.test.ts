import { describe, expect, test } from 'bun:test';
import type { LogQueryAst, LogQueryNode } from '@yoal/contracts';
import { seedLogFixtures, T0 } from './sqlite-fixtures.test-support.ts';
import {
	SqliteLogStore,
} from './sqlite-store.ts';
import { type LogReadBoundary, type LogStoreRead } from './types.ts';

const sqlite = seedLogFixtures();
const store = new SqliteLogStore(sqlite);

/** Everything org_1 has: both projects, the database, the pipeline repo. */
const org1: LogReadBoundary = {
	orgId: 'org_1',
	scopes: [
		{ kind: 'project', id: 'prj_a' },
		{ kind: 'project', id: 'prj_b' },
		{ kind: 'database', id: 'db_1' },
		{ kind: 'pipeline', id: 'repo_1' },
	],
	crossOrg: false,
};
const org2: LogReadBoundary = { orgId: 'org_2', scopes: [{ kind: 'project', id: 'prj_x' }], crossOrg: false };

function read(boundary: LogReadBoundary, filter: LogQueryNode | null = null, pipes: LogQueryAst['pipes'] = []): LogStoreRead {
	return { boundary, ast: { filter, pipes }, from: T0, to: T0 + 10_000 };
}

describe('SqliteLogStore.search', () => {
	test('newest first, inside the boundary and time range only', async () => {
		const result = await store.search(read(org1), { limit: 50, order: 'desc' });
		expect(result.engine).toBe('sqlite');
		expect(result.records.map((record) => record.id)).toEqual(['le:5', 'lr:2', 'le:4', 'pll:1', 'le:3', 'sle:1', 'le:2', 'le:1']);
		expect(result.records.every((record) => record.orgId === 'org_1')).toBe(true);
		const narrow = await store.search({ ...read(org1), from: T0 + 2_000, to: T0 + 3_000 }, { limit: 50, order: 'desc' });
		expect(narrow.records.map((record) => record.id)).toEqual(['le:3', 'sle:1', 'le:2']);
	});

	test('org isolation: another org never sees org_1 rows, even naming its scopes', async () => {
		const result = await store.search(
			read({ orgId: 'org_2', scopes: [...org2.scopes, ...org1.scopes], crossOrg: false }),
			{ limit: 50, order: 'desc' },
		);
		expect(result.records.map((record) => record.id)).toEqual(['le:6']);
	});
});
