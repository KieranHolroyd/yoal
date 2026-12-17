import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Principal } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';
import { setUserPoolBreachCheckFetch } from './user-pool-engine.ts';

/**
 * Import/export specification for the native pool engine (IAM.md I29, §11.2). The exports named
 * here are the shapes Auth0, Cognito and Firebase actually produce; a hash the engine cannot verify
 * must become a forced reset rather than a dead credential. Not run by the coding-agent slice.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-user-pool-import-'));
const opened = createDb({ path: ':memory:' });
opened.sqlite.exec(readFileSync(new URL('../../db/migrations/0097_user_pool_engine.sql', import.meta.url), 'utf8'));
opened.sqlite.exec(readFileSync(new URL('../../db/migrations/0101_user_pool_passkeys.sql', import.meta.url), 'utf8'));
opened.sqlite.exec(readFileSync(new URL('../../db/migrations/0102_user_pool_totp.sql', import.meta.url), 'utf8'));
opened.sqlite.exec(readFileSync(new URL('../../db/migrations/0103_user_pool_groups.sql', import.meta.url), 'utf8'));
opened.sqlite.exec(readFileSync(new URL('../../db/migrations/0105_user_pool_oauth.sql', import.meta.url), 'utf8'));

let now = Date.parse('2026-11-09T12:00:00Z');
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
		now: () => now
	}
});

const owner: Principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
let counter = 0;

beforeEach(() => {
	now = Date.parse('2026-11-09T12:00:00Z');
	setUserPoolBreachCheckFetch(null);
	opened.sqlite.exec(`
		DELETE FROM user_pool_oauth_accounts;
		DELETE FROM user_pool_oauth_providers;
		DELETE FROM user_pool_codes;
		DELETE FROM user_pool_sessions;
		DELETE FROM user_pool_email_tokens;
		DELETE FROM user_pool_invites;
		DELETE FROM user_pool_totp;
		DELETE FROM user_pool_group_members;
		DELETE FROM user_pool_groups;
		DELETE FROM user_pool_users;
		DELETE FROM user_pool_clients;
		DELETE FROM user_pools;
		DELETE FROM settings WHERE key LIKE 'user_pool.%';
		DELETE FROM signing_keys WHERE purpose LIKE 'pool:%';
	`);
});

afterEach(() => {
	setUserPoolBreachCheckFetch(null);
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

async function createPool() {
	counter += 1;
	return core.userPools.create(owner, { name: `import-${counter}`, signupMode: 'open' });
}

describe('pool export', () => {
	test('includes users, groups, clients and providers but no client or provider secret', async () => {
		const pool = await createPool();
		const ada = await core.userPoolEngine.signUp(pool.id, 'ada@example.com', 'correct horse battery', 'Ada');
		core.userPoolEngine.verifyEmail(pool.id, ada.verificationToken!);
		const group = core.userPools.createGroup(owner, pool.id, 'admins');
		core.userPools.addGroupMember(owner, pool.id, group.id, ada.user.id);
		const client = core.userPools.createClient(owner, pool.id, {
			name: 'web',
			redirectUris: ['https://app.test/callback'],
			public: false
		});
		core.userPools.setOAuthProvider(owner, pool.id, 'google', {
			clientId: 'google-client-id',
			clientSecret: 'provider-secret-value',
			scopes: ['openid', 'email'],
			enabled: true
		});

		const exported = core.userPools.exportPool(owner, pool.id);
		const json = JSON.stringify(exported);
		expect(exported.schema).toBe('yoal.user-pool');
		expect(exported.version).toBe(1);
		expect(exported.users).toHaveLength(1);
		expect(exported.users[0]!.email).toBe('ada@example.com');
		expect(exported.users[0]!.passwordAlgorithm).toBe('argon2id');
		expect(exported.users[0]!.passwordHash).toMatch(/^\$argon2id\$/);
		expect(exported.users[0]!.emailVerified).toBe(true);
		expect(exported.groups[0]!.members).toEqual(['ada@example.com']);
		expect(exported.clients[0]!.clientSecret).toBeNull();
		expect(exported.clients[0]!.secretHandling).toBe('regenerated-on-import');
		expect(exported.clients[0]!.clientId).toBe(client.client.clientId);
		expect(exported.oauthProviders[0]!.secretOmitted).toBe(true);
		expect(exported.oauthProviders[0]!.clientId).toBe('google-client-id');

		expect(json).not.toContain(client.clientSecret!);
		expect(json).not.toContain('provider-secret-value');
		expect(json).not.toContain('client_secret_sealed');
	});
});

describe('group members for a pool (O208)', () => {
	test('one read returns the same members per group as listGroupMembers, in the same order', async () => {
		const pool = await createPool();
		const bea = await core.userPoolEngine.signUp(pool.id, 'bea@example.com', 'correct horse battery', 'Bea');
		const ada = await core.userPoolEngine.signUp(pool.id, 'Ada@example.com', 'correct horse battery', 'Ada');
		const admins = core.userPools.createGroup(owner, pool.id, 'admins');
		const empty = core.userPools.createGroup(owner, pool.id, 'empty');
		core.userPools.addGroupMember(owner, pool.id, admins.id, bea.user.id);
		core.userPools.addGroupMember(owner, pool.id, admins.id, ada.user.id);

		const all = core.userPools.listAllGroupMembers(owner, pool.id);
		expect(all.get(admins.id)).toEqual(core.userPools.listGroupMembers(owner, pool.id, admins.id));
		expect(all.get(admins.id)!.map((member) => member.email)).toEqual(['ada@example.com', 'bea@example.com']);
		expect(all.has(empty.id)).toBe(false);
		expect(core.userPools.listGroupMembers(owner, pool.id, empty.id)).toEqual([]);
	});
});
