import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { createCore, type Core } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-scim-'));
const opened = createDb({ path: ':memory:' });
let now = Date.parse('2026-11-08T12:00:00Z');

function open(): Core {
	return createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.1.0',
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(
				join(dir, 'objects'),
				'https://control.test',
				'object-secret-123'
			),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.1.0',
			now: () => now
		}
	});
}


/** The SCIM tables are boot-migrated by Better Auth, so unit tests create the shape they read. */
function schemas(): void {
	opened.sqlite.exec(`
		CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, organizationId TEXT, userId TEXT, role TEXT, createdAt TEXT);
		CREATE TABLE IF NOT EXISTS "user" (id TEXT PRIMARY KEY, banned INTEGER DEFAULT 0, banReason TEXT);
		CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, userId TEXT);
		CREATE TABLE IF NOT EXISTS oauthAccessToken (id TEXT PRIMARY KEY, userId TEXT);
		CREATE TABLE IF NOT EXISTS oauthRefreshToken (id TEXT PRIMARY KEY, userId TEXT);
		CREATE TABLE IF NOT EXISTS oauthConsent (id TEXT PRIMARY KEY, userId TEXT);
		CREATE TABLE IF NOT EXISTS oauth_client_usage (user_id TEXT, client_id TEXT, last_used_at INTEGER, PRIMARY KEY (user_id, client_id));
		CREATE TABLE IF NOT EXISTS scim_tokens (
			id TEXT PRIMARY KEY, org_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
			created_by TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
		);
		CREATE TABLE IF NOT EXISTS "scimUser" (
			id TEXT PRIMARY KEY, connectionId TEXT, provisioningDomainId TEXT, userId TEXT, active INTEGER
		);
		CREATE TABLE IF NOT EXISTS "scimGroup" (
			id TEXT PRIMARY KEY, connectionId TEXT, provisioningDomainId TEXT, displayName TEXT, externalId TEXT
		);
		CREATE TABLE IF NOT EXISTS "scimGroupMember" (groupId TEXT, scimUserId TEXT);
	`);
}

beforeEach(() => {
	now = Date.parse('2026-11-08T12:00:00Z');
	schemas();
	opened.sqlite.exec(`
		DELETE FROM member;
		DELETE FROM "user";
		DELETE FROM session;
		DELETE FROM oauthAccessToken;
		DELETE FROM oauthRefreshToken;
		DELETE FROM oauthConsent;
		DELETE FROM oauth_client_usage;
		DELETE FROM scim_tokens;
		DELETE FROM "scimUser";
		DELETE FROM "scimGroup";
		DELETE FROM "scimGroupMember";
		DELETE FROM iam_group_members;
		DELETE FROM iam_groups;
		DELETE FROM access_keys;
	`);
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('SCIM reconciliation', () => {
	test('deactivation revokes sessions, OAuth grants and the user’s access keys', () => {
		const core = open();
		opened.sqlite.run(`INSERT INTO "user" (id, banned) VALUES ('user_leaver', 0)`);
		opened.sqlite.run("INSERT INTO session (id, userId) VALUES ('ses_1', 'user_leaver')");
		opened.sqlite.run("INSERT INTO oauthAccessToken (id, userId) VALUES ('oat_1', 'user_leaver')");
		opened.sqlite.run("INSERT INTO oauthConsent (id, userId) VALUES ('con_1', 'user_leaver')");
		opened.sqlite.run(
			`INSERT INTO access_keys
			   (id, org_id, principal_type, principal_id, name, prefix, start, hash, restriction_json,
			    allowed_cidrs, expires_at, last_used_at, last_used_ip_hash, created_by, revoked_at, created_at)
			 VALUES ('ak_1', 'org_1', 'user', 'user_leaver', 'cli', 'yoal_', 'yoal_abc',
			         'hash', '{}', '[]', NULL, NULL, NULL, 'user_leaver', NULL, ?)`,
			[now]
		);
		opened.sqlite.run(
			`INSERT INTO "scimUser" (id, connectionId, provisioningDomainId, userId, active)
			 VALUES ('scimu_1', 'org_1', 'org_1', 'user_leaver', 0)`
		);

		const result = core.scim.syncFromScim();
		expect(result.users).toBe(1);
		expect(
			opened.sqlite
				.query<{ banned: number }, [string]>('SELECT banned FROM "user" WHERE id = ?')
				.get('user_leaver')?.banned
		).toBe(1);
		expect(
			opened.sqlite
				.query<{ n: number }, [string]>('SELECT count(*) AS n FROM session WHERE userId = ?')
				.get('user_leaver')?.n
		).toBe(0);
		expect(
			opened.sqlite
				.query<{ n: number }, [string]>(
					'SELECT count(*) AS n FROM oauthAccessToken WHERE userId = ?'
				)
				.get('user_leaver')?.n
		).toBe(0);
		expect(
			opened.sqlite
				.query<{ revoked_at: number | null }, [string]>(
					'SELECT revoked_at FROM access_keys WHERE id = ?'
				)
				.get('ak_1')?.revoked_at
		).not.toBeNull();
	});

	test('an active SCIM user banned by an admin stays banned after a sync', () => {
		const core = open();
		opened.sqlite.run(
			`INSERT INTO "user" (id, banned, banReason) VALUES ('user_compromised', 1, 'Compromised account')`
		);
		opened.sqlite.run(
			`INSERT INTO "scimUser" (id, connectionId, provisioningDomainId, userId, active)
			 VALUES ('scimu_2', 'org_1', 'org_1', 'user_compromised', 1)`
		);

		core.scim.syncFromScim();
		const row = opened.sqlite
			.query<{ banned: number; banReason: string | null }, [string]>(
				'SELECT banned, banReason FROM "user" WHERE id = ?'
			)
			.get('user_compromised');
		expect(row?.banned).toBe(1);
		expect(row?.banReason).toBe('Compromised account');
	});

	test('a SCIM-deactivated user is reactivated when the IdP marks them active again', () => {
		const core = open();
		opened.sqlite.run(
			`INSERT INTO "user" (id, banned, banReason) VALUES ('user_returner', 1, 'Deactivated by SCIM')`
		);
		opened.sqlite.run(
			`INSERT INTO "scimUser" (id, connectionId, provisioningDomainId, userId, active)
			 VALUES ('scimu_3', 'org_1', 'org_1', 'user_returner', 1)`
		);

		core.scim.syncFromScim();
		const row = opened.sqlite
			.query<{ banned: number; banReason: string | null }, [string]>(
				'SELECT banned, banReason FROM "user" WHERE id = ?'
			)
			.get('user_returner');
		expect(row?.banned).toBe(0);
		expect(row?.banReason).toBeNull();
	});
});
