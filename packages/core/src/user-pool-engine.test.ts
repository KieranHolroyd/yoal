import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Principal } from '@yoal/contracts';
import { UnauthorizedError, ValidationError } from './errors.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

/**
 * The engine test executes the real 0097 migration against an in-memory database. The checked-in
 * `packages/db/src/migrations.ts` snapshot is regenerated separately, so `createDb` stops at 0096
 * and this file adds the engine tables directly. No command in this repository runs these tests
 * from the coding-agent slice; they are the specification for a later test run.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-user-pool-engine-'));
const opened = createDb({ path: ':memory:' });
opened.sqlite.exec(readFileSync(new URL('../../db/migrations/0097_user_pool_engine.sql', import.meta.url), 'utf8'));
opened.sqlite.exec(readFileSync(new URL('../../db/migrations/0101_user_pool_passkeys.sql', import.meta.url), 'utf8'));
opened.sqlite.exec(readFileSync(new URL('../../db/migrations/0102_user_pool_totp.sql', import.meta.url), 'utf8'));
opened.sqlite.exec(readFileSync(new URL('../../db/migrations/0103_user_pool_groups.sql', import.meta.url), 'utf8'));

let now = Date.parse('2026-11-08T12:00:00Z');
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
	now = Date.parse('2026-11-08T12:00:00Z');
	opened.sqlite.exec(`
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
		DELETE FROM signing_keys WHERE purpose LIKE 'pool:%';
	`);
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

async function createPool(signupMode: 'open' | 'invite' = 'open') {
	counter += 1;
	return core.userPools.create(owner, {
		name: `pool-${counter}`,
		signupMode
	});
}

function publicClient(poolId: string) {
	return core.userPools.createClient(owner, poolId, {
		name: 'web-app',
		redirectUris: ['https://app.test/callback'],
		public: true
	});
}

function confidentialClient(poolId: string) {
	return core.userPools.createClient(owner, poolId, {
		name: 'server-app',
		redirectUris: ['https://server.test/callback'],
		public: false
	});
}

function verifier(): string {
	return 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-._~';
}

function challenge(value: string): string {
	return createHash('sha256').update(value).digest('base64url');
}


describe('password verification', () => {
	test('sign-in returns a session only for the right password', async () => {
		const pool = await createPool();
		await core.userPoolEngine.signUp(pool.id, 'ada@example.com', 'correct horse battery');

		await expect(core.userPoolEngine.signIn(pool.id, 'ada@example.com', 'wrong password')).rejects.toBeInstanceOf(
			UnauthorizedError
		);
		const signedIn = await core.userPoolEngine.signIn(pool.id, 'ada@example.com', 'correct horse battery');
		expect(signedIn.token).toBeString();
		expect(signedIn.session.userId).toBe(signedIn.user.id);
		expect(core.userPoolEngine.session(pool.id, signedIn.token)?.user.id).toBe(signedIn.user.id);
	});
});

describe('OIDC authorization code flow', () => {
	test('a wrong PKCE verifier and an unauthenticated authorize both fail safely', async () => {
		const pool = await createPool();
		await core.userPoolEngine.signUp(pool.id, 'ada@example.com', 'correct horse battery');
		const signedIn = await core.userPoolEngine.signIn(pool.id, 'ada@example.com', 'correct horse battery');
		const client = publicClient(pool.id);
		const codeVerifier = verifier();
		const input = {
			poolId: pool.id,
			clientId: client.client.clientId,
			redirectUri: 'https://app.test/callback',
			responseType: 'code',
			scope: 'openid',
			codeChallenge: challenge(codeVerifier),
			codeChallengeMethod: 'S256'
		};

		const anonymous = await core.userPoolEngine.authorize(input);
		expect(anonymous.needsLogin).toBe(true);
		expect(anonymous.redirect).toContain(`/pool/${pool.id}/login`);

		const authorized = await core.userPoolEngine.authorize({ ...input, sessionToken: signedIn.token });
		const code = new URL(authorized.redirect).searchParams.get('code');
		await expect(
			core.userPoolEngine.token({
				poolId: pool.id,
				grantType: 'authorization_code',
				clientId: client.client.clientId,
				code: code!,
				redirectUri: 'https://app.test/callback',
				codeVerifier: `${codeVerifier}x`
			})
		).rejects.toThrow(/PKCE/i);
	});

	test('a confidential client must prove its sealed secret', async () => {
		const pool = await createPool();
		await core.userPoolEngine.signUp(pool.id, 'ada@example.com', 'correct horse battery');
		const signedIn = await core.userPoolEngine.signIn(pool.id, 'ada@example.com', 'correct horse battery');
		const client = confidentialClient(pool.id);

		const authorized = await core.userPoolEngine.authorize({
			poolId: pool.id,
			clientId: client.client.clientId,
			redirectUri: 'https://server.test/callback',
			responseType: 'code',
			scope: 'openid',
			sessionToken: signedIn.token
		});
		const code = new URL(authorized.redirect).searchParams.get('code');
		await expect(
			core.userPoolEngine.token({
				poolId: pool.id,
				grantType: 'authorization_code',
				clientId: client.client.clientId,
				code: code!,
				redirectUri: 'https://server.test/callback',
				clientSecret: 'not-the-secret'
			})
		).rejects.toThrow(/client credentials/i);

		await expect(
			core.userPoolEngine.token({
				poolId: pool.id,
				grantType: 'authorization_code',
				clientId: client.client.clientId,
				code: code!,
				redirectUri: 'https://server.test/callback',
				clientSecret: client.clientSecret!
			})
		).resolves.toBeDefined();
	});

	test('an unregistered redirect is refused without redirecting to it', async () => {
		const pool = await createPool();
		await core.userPoolEngine.signUp(pool.id, 'ada@example.com', 'correct horse battery');
		const signedIn = await core.userPoolEngine.signIn(pool.id, 'ada@example.com', 'correct horse battery');
		const client = publicClient(pool.id);

		await expect(
			core.userPoolEngine.authorize({
				poolId: pool.id,
				clientId: client.client.clientId,
				redirectUri: 'https://evil.test/callback',
				responseType: 'code',
				scope: 'openid',
				codeChallenge: challenge(verifier()),
				codeChallengeMethod: 'S256',
				sessionToken: signedIn.token
			})
		).rejects.toBeInstanceOf(ValidationError);
	});
});

describe('RP-initiated logout targets', () => {
	test('lists every redirect URI registered on this pool only', async () => {
		const pool = await createPool();
		const other = await createPool();
		publicClient(pool.id);
		confidentialClient(pool.id);
		publicClient(other.id);

		expect(core.userPoolEngine.registeredRedirectUris(pool.id).sort()).toEqual([
			'https://app.test/callback',
			'https://server.test/callback'
		]);
		expect(core.userPoolEngine.registeredRedirectUris(other.id)).toEqual(['https://app.test/callback']);
	});
});
