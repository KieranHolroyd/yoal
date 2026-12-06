import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Principal } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal, membershipIn } from './orgs.ts';

/** docs/ORGANISATIONS.md O4–O10: the organisation lifecycle against a real core and schema. */

const dir = mkdtempSync(join(tmpdir(), 'yoal-org-lifecycle-'));
const opened = createDb({ path: ':memory:' });
const sqlite = opened.sqlite;
let now = Date.parse('2026-11-29T12:00:00Z');
let core: Core;

function open(): Core {
	return createCore({
		db: opened.db,
		sqlite,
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
}

function person(userId: string, orgId: string, overrides: Partial<Parameters<typeof buildPrincipal>[0]> = {}): Principal {
	const role = membershipIn(sqlite, orgId, userId)?.role ?? 'viewer';
	return buildPrincipal({ kind: 'user', userId, orgId, role, ...overrides });
}

function addUser(id: string, email: string, admin = false) {
	sqlite.run("INSERT INTO user (id, email, name, role) VALUES (?, ?, ?, ?)", [id, email, id, admin ? 'admin' : null]);
}

function addOrg(id: string, slug: string, members: Array<[string, string]>) {
	sqlite.run('INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)', [id, slug.toUpperCase(), slug, '2026-01-01T00:00:00Z']);
	for (const [userId, role] of members)
		sqlite.run('INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)', [`m_${id}_${userId}`, id, userId, role, '2026-01-01T00:00:00Z']);
}

beforeEach(() => {
	now = Date.parse('2026-11-29T12:00:00Z');
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS user (id TEXT PRIMARY KEY, email TEXT, name TEXT, role TEXT, lastOrganizationId TEXT);
		CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT UNIQUE, logo TEXT, createdAt TEXT, metadata TEXT);
		CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, organizationId TEXT, userId TEXT, role TEXT, createdAt TEXT);
		CREATE TABLE IF NOT EXISTS invitation (id TEXT PRIMARY KEY, organizationId TEXT, email TEXT, role TEXT, status TEXT, expiresAt TEXT, createdAt TEXT, inviterId TEXT, projectId TEXT, projectRole TEXT);
		CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, userId TEXT, activeOrganizationId TEXT);
		CREATE TABLE IF NOT EXISTS apikey (id TEXT PRIMARY KEY, metadata TEXT);
		DELETE FROM user; DELETE FROM organization; DELETE FROM member; DELETE FROM invitation; DELETE FROM session; DELETE FROM apikey;
		DELETE FROM org_state; DELETE FROM iam_bindings; DELETE FROM iam_state; DELETE FROM org_quotas; DELETE FROM projects;
		DELETE FROM secrets; DELETE FROM audit_log; DELETE FROM org_keys; DELETE FROM access_keys; DELETE FROM settings WHERE key IN ('platform_policies', 'org_default_quotas');
	`);
	addUser('admin', 'admin@example.test', true);
	addUser('alice', 'alice@example.test');
	addUser('bob', 'bob@example.test');
	addOrg('org_a', 'acme', [
		['alice', 'owner'],
		['bob', 'viewer'],
	]);
	addOrg('org_ops', 'ops', [['admin', 'owner']]);
	core = open();
});

afterAll(() => {
	sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

const admin = () => person('admin', 'org_ops', { platformAdmin: true });

describe('purging (O9)', () => {
	test('the platform key org can never be deleted or suspended', () => {
		expect(() => core.orgs.suspend(admin(), 'platform', { reason: 'x' })).toThrow('platform key org');
	});
});
