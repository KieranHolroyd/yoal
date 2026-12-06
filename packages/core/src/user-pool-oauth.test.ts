import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Principal } from '@yoal/contracts';
import { UnauthorizedError } from './errors.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';
import { setUserPoolOAuthFetch } from './user-pool-engine.ts';

/**
 * Social-login specification for the native user-pool engine (IAM.md §11.2). The provider HTTP
 * transport is injected, so no request leaves the process: the fake records the token exchange and
 * answers the userinfo call. Like the other engine tests, the new 0105 migration is executed here
 * because the checked-in migrations snapshot is regenerated separately.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-user-pool-oauth-'));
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

interface Call {
	url: string;
	init?: RequestInit;
}

let calls: Call[] = [];
let identity: {
	sub: string;
	email: string;
	email_verified: boolean;
	name: string;
} = {
	sub: 'google-subject-1',
	email: 'ada@example.com',
	email_verified: true,
	name: 'Ada'
};

function installFakeProvider(): void {
	calls = [];
	identity = {
		sub: 'google-subject-1',
		email: 'ada@example.com',
		email_verified: true,
		name: 'Ada'
	};
	setUserPoolOAuthFetch((async (input, init) => {
		const url =
			typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
		calls.push({ url, init });
		if (url === 'https://oauth2.googleapis.com/token')
			return Response.json({ access_token: 'access-token-1', token_type: 'Bearer' });
		if (url === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json(identity);
		return new Response('not found', { status: 404 });
	}) as typeof fetch);
}

beforeEach(() => {
	now = Date.parse('2026-11-09T12:00:00Z');
	installFakeProvider();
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
		DELETE FROM signing_keys WHERE purpose LIKE 'pool:%';
	`);
});

afterAll(() => {
	setUserPoolOAuthFetch(null);
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

async function createPool(signupMode: 'open' | 'invite' = 'open') {
	counter += 1;
	return core.userPools.create(owner, { name: `pool-${counter}`, signupMode });
}

function configure(poolId: string, provider = 'google', enabled = true) {
	return core.userPools.setOAuthProvider(owner, poolId, provider, {
		clientId: `${provider}-client-id`,
		clientSecret: `${provider}-client-secret`,
		enabled
	});
}

function start(poolId: string, provider = 'google', returnTo?: string) {
	const started = core.userPoolEngine.oauthStart(poolId, provider, { returnTo });
	const url = new URL(started.redirect);
	return { started, url, state: url.searchParams.get('state') ?? '' };
}


function accountRows(poolId: string) {
	return opened.sqlite
		.query<{ user_id: string; provider: string; provider_account_id: string; email: string | null }, [string]>(
			'SELECT user_id, provider, provider_account_id, email FROM user_pool_oauth_accounts WHERE pool_id = ?'
		)
		.all(poolId);
}

describe('state and PKCE binding', () => {
	test('start sends state, callback URL and an S256 challenge; the callback consumes the state once', async () => {
		const pool = await createPool('open');
		configure(pool.id);
		const { url, state } = start(pool.id, 'google', `/pool/${pool.id}/login`);

		expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
		expect(url.searchParams.get('client_id')).toBe('google-client-id');
		expect(url.searchParams.get('redirect_uri')).toBe(
			`https://control.test/api/v1/user-pools/${pool.id}/oauth/callback/google`
		);
		expect(url.searchParams.get('response_type')).toBe('code');
		expect(url.searchParams.get('scope')).toBe('openid email profile');
		expect(url.searchParams.get('state')).toBeString();
		expect(url.searchParams.get('code_challenge_method')).toBe('S256');
		expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);

		await expect(
			core.userPoolEngine.oauthCallback(pool.id, 'google', 'code-123', `${state}x`)
		).rejects.toBeInstanceOf(UnauthorizedError);
		// A refused state never reaches the provider.
		expect(calls).toHaveLength(0);

		const result = await core.userPoolEngine.oauthCallback(pool.id, 'google', 'code-123', state);
		expect(result.user.email).toBe('ada@example.com');
		expect(result.user.emailVerified).toBe(true);
		expect(result.returnTo).toBe(`/pool/${pool.id}/login`);
		expect(core.userPoolEngine.session(pool.id, result.token)?.user.id).toBe(result.user.id);

		// Single use: the same state cannot complete a second sign-in.
		await expect(
			core.userPoolEngine.oauthCallback(pool.id, 'google', 'code-123', state)
		).rejects.toBeInstanceOf(UnauthorizedError);
	});

	test('a state created for one pool or provider cannot be used for another', async () => {
		const first = await createPool('open');
		const second = await createPool('open');
		configure(first.id);
		configure(second.id);
		const { state } = start(first.id);

		await expect(
			core.userPoolEngine.oauthCallback(second.id, 'google', 'code-123', state)
		).rejects.toBeInstanceOf(UnauthorizedError);
		// The failed attempt did not consume the state for the pool it belongs to.
		await expect(
			core.userPoolEngine.oauthCallback(first.id, 'google', 'code-123', state)
		).resolves.toBeDefined();
	});
});

describe('verified-email linking', () => {
	test('refuses to link into an unverified pool user, and never links an unverified provider email', async () => {
		const pool = await createPool('open');
		const unverified = await core.userPoolEngine.signUp(
			pool.id,
			'ada@example.com',
			'correct horse battery'
		);
		configure(pool.id);

		const { state } = start(pool.id);
		await expect(
			core.userPoolEngine.oauthCallback(pool.id, 'google', 'code-123', state)
		).rejects.toBeInstanceOf(UnauthorizedError);
		expect(accountRows(pool.id)).toEqual([]);
		expect(core.userPoolEngine.listUsers(pool.id).map((user) => user.id)).toEqual([unverified.user.id]);

		// The provider's own `email_verified: false` is refused before any account is created.
		const { state: secondState } = start(pool.id);
		identity = { ...identity, email: 'grace@example.com', email_verified: false };
		await expect(
			core.userPoolEngine.oauthCallback(pool.id, 'google', 'code-456', secondState)
		).rejects.toBeInstanceOf(UnauthorizedError);
		expect(core.userPoolEngine.listUsers(pool.id)).toHaveLength(1);
	});
});
