import { describe, expect, test } from 'bun:test';
import { readMigrations, checkMigrations, findDestructiveStatements } from './check-migrations.ts';

const names = (count: number) =>
	Array.from({ length: count }, (_, index) => `${String(index + 1).padStart(4, '0')}_step_${index + 1}.sql`);

describe('migration names', () => {
	test('reports duplicate prefixes', () => {
		const result = checkMigrations({
			names: ['0001_init.sql', '0002_a.sql', '0002_b.sql']
		});
		expect(result.ok).toBe(false);
		expect(result.errors.join('\n')).toContain('duplicate migration prefix 0002');
	});
});

describe('changed migrations', () => {
	test('fails when an existing migration was modified or deleted', () => {
		const result = checkMigrations({
			names: names(2),
			changed: [
				{ status: 'M', path: '0001_step_1.sql' },
				{ status: 'D', path: '0002_step_2.sql' }
			]
		});
		expect(result.ok).toBe(false);
		expect(result.errors.join('\n')).toContain('was modified');
		expect(result.errors.join('\n')).toContain('was deleted');
	});
});

describe('destructive statements', () => {
	test('flags DROP TABLE, DROP COLUMN and ALTER COLUMN TYPE', () => {
		const statements = findDestructiveStatements(
			'9999_test.sql',
			[
				'ALTER TABLE nodes DROP COLUMN old_name;',
				'DROP TABLE IF EXISTS obsolete;',
				'ALTER TABLE nodes',
				'  ALTER COLUMN memory TYPE TEXT;'
			].join('\n')
		);
		expect(statements.map((entry) => entry.statement)).toEqual([
			'DROP COLUMN',
			'DROP TABLE',
			'ALTER COLUMN TYPE'
		]);
	});
});

describe('repository migrations', () => {
	test('the checked-in stream is sequential and additive', () => {
		const result = checkMigrations(readMigrations(`${import.meta.dir}/..`));
		expect(result.errors).toEqual([]);
		expect(result.warnings).toEqual([]);
		// Every destructive statement in the stream is a reviewed exception.
		expect(result.notes.every((note) => note.includes('(reviewed: '))).toBe(true);
		expect(result.migrations[0]?.prefix).toBe(1);
	});
});
