import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Principal } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

/**
 * User-pool attachments (IAM.md I28, §11.2). These tests are the specification for the slice:
 * env injection, the sealed-secret path, attach/detach rules, event shape and `env.AUTH.verify`.
 *
 * `packages/db/src/migrations.ts` is regenerated separately, so the attachment table is applied
 * from its migration file here. The engine tables (0097) are already in the checked-in bundle.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-user-pool-attachments-'));
const opened = createDb({ path: ':memory:' });
opened.sqlite.exec(
	readFileSync(new URL('../../db/migrations/0099_user_pool_attachments.sql', import.meta.url), 'utf8')
);
opened.sqlite.exec(
	readFileSync(new URL('../../db/migrations/0101_user_pool_passkeys.sql', import.meta.url), 'utf8')
);
opened.sqlite.exec(
	readFileSync(new URL('../../db/migrations/0102_user_pool_totp.sql', import.meta.url), 'utf8')
);
opened.sqlite.exec(
	readFileSync(new URL('../../db/migrations/0103_user_pool_groups.sql', import.meta.url), 'utf8')
);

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

beforeEach(() => {
	now = Date.parse('2026-11-09T12:00:00Z');
	opened.sqlite.exec(`
		DELETE FROM user_pool_attachments;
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
		DELETE FROM event_deliveries;
		DELETE FROM event_rules;
		DELETE FROM signing_keys WHERE purpose LIKE 'pool:%';
	`);
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

async function pool(name = 'shop', signupMode: 'open' | 'invite' = 'open') {
	// Pools are cleared before each test, so a fixed name is unique within one case.
	return core.userPools.create(owner, { name, signupMode });
}

function client(poolId: string, options: { name?: string; public?: boolean } = {}) {
	return core.userPools.createClient(owner, poolId, {
		name: options.name ?? 'web-app',
		redirectUris: ['https://app.test/auth/callback'],
		public: options.public ?? false
	});
}


describe('env.AUTH.verify', () => {
	test('accepts a pool access token, rejects an id_token and a tampered token', async () => {
		const created = await pool('shop');
		const app = client(created.id);
		const signedUp = await core.userPoolEngine.signUp(
			created.id,
			'ada@example.com',
			'correct horse battery',
			'Ada'
		);
		const signedIn = await core.userPoolEngine.signIn(
			created.id,
			'ada@example.com',
			'correct horse battery'
		);
		const authorized = await core.userPoolEngine.authorize({
			poolId: created.id,
			clientId: app.client.clientId,
			redirectUri: 'https://app.test/auth/callback',
			responseType: 'code',
			scope: 'openid profile email',
			sessionToken: signedIn.token
		});
		const code = new URL(authorized.redirect).searchParams.get('code')!;
		const tokens = await core.userPoolEngine.token({
			poolId: created.id,
			grantType: 'authorization_code',
			clientId: app.client.clientId,
			clientSecret: app.clientSecret,
			code,
			redirectUri: 'https://app.test/auth/callback'
		});

		const verified = await core.userPools.verifyAccessToken(created.id, tokens.access_token);
		expect(verified).toMatchObject({
			id: signedUp.user.id,
			email: 'ada@example.com',
			name: 'Ada'
		});
		expect(await core.userPools.verifyAccessToken(created.id, tokens.id_token)).toBeNull();
		// Alter the payload, not a padding character: the signature must stop matching.
		const [header, payload, signature] = tokens.access_token.split('.');
		const tamperedPayload = `${payload!.slice(0, -2)}aa`;
		expect(
			await core.userPools.verifyAccessToken(
				created.id,
				`${header}.${tamperedPayload}.${signature}`
			)
		).toBeNull();
		expect(await core.userPools.verifyAccessToken(created.id, 'not-a-jwt')).toBeNull();

		const other = await pool('other');
		expect(await core.userPools.verifyAccessToken(other.id, tokens.access_token)).toBeNull();
	});
});
