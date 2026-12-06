import { describe, expect, test } from 'bun:test';
import {
	buildCallStatements,
	quoteFunctionName,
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

describe('SQL building', () => {
	test('a role is PostgreSQL only; names that are not plain identifiers are refused', () => {
		expect(() => buildCallStatements(input({ engine: 'mysql', role: 'reporting' }))).toThrow(/PostgreSQL only/);
		expect(() => quoteFunctionName('postgres', 'a"; drop table x; --')).toThrow();
		expect(() => quoteFunctionName('postgres', 'a.b.c')).toThrow();
		expect(() => buildCallStatements(input({ role: 'x"y' }))).toThrow();
		expect(quoteFunctionName('mariadb', 'sch.fn_1$')).toBe('`sch`.`fn_1$`');
	});
});
