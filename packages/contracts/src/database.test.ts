import { describe, expect, test } from 'bun:test';
import {
	databaseExtensionAllowlist,
	databaseExtensionCatalog,
	databaseUpdateSchema,
} from './database.ts';

describe('database extensions', () => {
	test('every allowlisted extension has a catalog entry with a safe SQL name', () => {
		expect(Object.keys(databaseExtensionCatalog).sort()).toEqual([...databaseExtensionAllowlist].sort());
		for (const info of Object.values(databaseExtensionCatalog)) {
			expect(info.sqlName).toMatch(/^[a-z0-9_-]+$/);
		}
		expect(databaseExtensionCatalog.pgvector.sqlName).toBe('vector');
	});

	test('network, filesystem and procedural-language extensions stay off the allowlist', () => {
		const refused = ['dblink', 'postgres_fdw', 'file_fdw', 'adminpack', 'plpython3u', 'plperlu', 'plperl', 'pg_surgery'];
		for (const name of refused) {
			expect(databaseUpdateSchema.safeParse({ extensions: [name] }).success).toBe(false);
		}
	});
});
