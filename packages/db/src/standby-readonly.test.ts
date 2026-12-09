import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, isSqliteRollbackHeader } from './index.ts';

describe('control-plane standby read-only SQLite open (CONTROL-STANDBY-BUILD P2)', () => {
	const dirs: string[] = [];

	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});

	test('detects rollback-mode header byte 18 === 1 vs WAL byte 18 === 2 and enforces query_only', () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-standby-db-'));
		dirs.push(dir);
		const dbPath = join(dir, 'yoal.db');

		// Primary opens in WAL mode (byte 18 = 2).
		const primary = createDb({ path: dbPath });
		primary.sqlite.run("INSERT INTO settings (key, value, updated_at) VALUES ('standby_probe', 'ok', 1)");
		expect(isSqliteRollbackHeader(dbPath)).toBe(false);

		// Simulate Litestream restore -f writing rollback journal mode (byte 18 = 1).
		primary.sqlite.run('PRAGMA journal_mode = DELETE');
		primary.sqlite.close();
		expect(isSqliteRollbackHeader(dbPath)).toBe(true);

		// Standby opens read-only without running migrations or switching to WAL.
		const standby = createDb({ path: dbPath, readonly: true, migrate: false });
		try {
			const row = standby.sqlite
				.query<{ value: string }, [string]>('SELECT value FROM settings WHERE key = ?')
				.get('standby_probe');
			expect(row?.value).toBe('ok');
			expect(() =>
				standby.sqlite.run("INSERT INTO settings (key, value, updated_at) VALUES ('illegal', 'x', 2)"),
			).toThrow();
			expect(isSqliteRollbackHeader(dbPath)).toBe(true);
		} finally {
			standby.sqlite.close();
		}
	});
});
