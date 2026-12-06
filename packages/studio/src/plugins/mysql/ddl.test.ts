import { describe, expect, test } from 'bun:test';
import { StudioError, schemaChangeSchema, type SchemaChangeInput } from '../../protocol.ts';
import { renderAlter, stringLiteral, type CurrentColumn } from './ddl.ts';
const render = (input: SchemaChangeInput, dialect: 'mysql' | 'mariadb' = 'mysql', current?: CurrentColumn) =>
	renderAlter(schemaChangeSchema.parse(input), dialect, current);

function code(fn: () => unknown): string | null {
	try {
		fn();
		return null;
	} catch (error) {
		return error instanceof StudioError ? error.code : 'other';
	}
}

describe('literals and defaults', () => {
	test('string literals escape backslashes and quotes, refuse NUL', () => {
		expect(stringLiteral(`it's a \\ path`)).toBe(`'it''s a \\\\ path'`);
		expect(stringLiteral(`\\'; DROP TABLE x; --`)).toBe(`'\\\\''; DROP TABLE x; --'`);
		expect(code(() => stringLiteral('a\u0000b'))).toBe('bad_request');
	});
});

describe('renderAlter', () => {
	test('create-table with identity, defaults and a composite key', () => {
		expect(
			render({
				op: 'create-table',
				name: 'or`ders',
				columns: [
					{ name: 'id', type: 'bigint unsigned', nullable: false, identity: true },
					{ name: 'status', type: "enum('new','paid')", nullable: false, default: { literal: 'new' } },
					{ name: 'created', type: 'datetime(3)', default: { expression: 'CURRENT_TIMESTAMP(3)' } },
				],
				primaryKey: ['id'],
			}),
		).toEqual([
			'CREATE TABLE `or``ders` (\n' +
				'  `id` bigint unsigned NOT NULL AUTO_INCREMENT,\n' +
				"  `status` enum('new','paid') NOT NULL DEFAULT 'new',\n" +
				'  `created` datetime(3) NULL DEFAULT CURRENT_TIMESTAMP(3),\n' +
				'  PRIMARY KEY (`id`)\n)',
		]);
	});
});
