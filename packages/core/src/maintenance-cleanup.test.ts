import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-maint-cleanup-'));
const opened = createDb({ path: ':memory:' });
const now = Date.parse('2026-12-17T12:00:00Z');
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => now,
	},
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

const DAY = 86_400_000;

describe('cleanupRows prunes expired pool sign-in rows (O017)', () => {
	test('rows expired more than a day ago go; live and recently expired rows stay', () => {
		opened.sqlite.run(
			"INSERT INTO user_pool_sessions (id, pool_id, user_id, expires_at, created_at) VALUES ('old', 'p', 'u', ?, 0), ('recent', 'p', 'u', ?, 0), ('live', 'p', 'u', ?, 0)",
			[now - 2 * DAY, now - DAY / 2, now + DAY],
		);
		opened.sqlite.run(
			"INSERT INTO user_pool_codes (code_hash, pool_id, client_id, user_id, redirect_uri, scope, expires_at, created_at) VALUES ('old', 'p', 'c', 'u', 'r', 's', ?, 0), ('live', 'p', 'c', 'u', 'r', 's', ?, 0)",
			[now - 2 * DAY, now + DAY],
		);
		opened.sqlite.run(
			"INSERT INTO user_pool_email_tokens (token_hash, pool_id, user_id, created_at, expires_at) VALUES ('old', 'p', 'u', 0, ?), ('live', 'p', 'u', 0, ?)",
			[now - 2 * DAY, now + DAY],
		);
		opened.sqlite.run(
			"INSERT INTO user_pool_invites (id, pool_id, email, token_hash, created_at, expires_at) VALUES ('old', 'p', 'a@x.test', 'h1', 0, ?), ('live', 'p', 'b@x.test', 'h2', 0, ?)",
			[now - 2 * DAY, now + DAY],
		);

		core.maintenance.cleanupRows();

		const ids = (table: string, column: string) =>
			opened.sqlite.query<{ id: string }, []>(`SELECT ${column} AS id FROM ${table} ORDER BY ${column}`).all().map((row) => row.id);
		expect(ids('user_pool_sessions', 'id')).toEqual(['live', 'recent']);
		expect(ids('user_pool_codes', 'code_hash')).toEqual(['live']);
		expect(ids('user_pool_email_tokens', 'token_hash')).toEqual(['live']);
		expect(ids('user_pool_invites', 'id')).toEqual(['live', 'old']);
	});
});
