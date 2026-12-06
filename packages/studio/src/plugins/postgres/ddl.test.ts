import { describe, expect, test } from 'bun:test';
import { schemaChangeSchema, StudioError, type ObjectRef, type SchemaChange, type SchemaChangeInput } from '../../protocol.ts';
import { defaultSql, renderAlter, type AlterContext } from './ddl.ts';

const table: ObjectRef = { path: ['public', 'items'], kind: 'table' };
const TABLE: AlterContext = { relkind: 'r' };

function change(input: SchemaChangeInput): SchemaChange {
	return schemaChangeSchema.parse(input);
}

function render(input: SchemaChangeInput, context: AlterContext = TABLE): string[] {
	return renderAlter(change(input), context);
}

function refusal(fn: () => unknown): string | null {
	try {
		fn();
		return null;
	} catch (error) {
		return error instanceof StudioError ? error.code : 'other';
	}
}

describe('postgres ddl', () => {
	test('quotes every name, keeping case and doubling embedded quotes', () => {
		expect(render({ op: 'create-schema', name: 'Sales"; DROP' })).toEqual(['CREATE SCHEMA "Sales""; DROP"']);
		expect(render({ op: 'rename', object: { path: ['public', 'My"T'], kind: 'table' }, name: 'b' })).toEqual([
			'ALTER TABLE "public"."My""T" RENAME TO "b"',
		]);
	});

	test('types and default expressions are re-checked, whatever the caller skipped', () => {
		const raw = (input: object) => renderAlter(input as SchemaChange, TABLE);
		expect(
			refusal(() =>
				raw({ op: 'add-column', object: table, column: { name: 'x', type: 'int; DROP TABLE x', nullable: true, identity: false } }),
			),
		).toBe('bad_request');
		expect(refusal(() => raw({ op: 'alter-column', object: table, column: 'x', type: 'text --' }))).toBe('bad_request');
		expect(refusal(() => raw({ op: 'alter-column', object: table, column: 'x', default: { expression: 'now()); DROP' } }))).toBe(
			'bad_request',
		);
		expect(refusal(() => defaultSql({ literal: Number.NaN }))).toBe('bad_request');
		expect(refusal(() => defaultSql({ literal: 'a\0b' }))).toBe('bad_request');
		// The protocol schema refuses them too.
		expect(schemaChangeSchema.safeParse({ op: 'alter-column', object: table, column: 'x', type: 'int)' }).success).toBe(false);
	});
});
