import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Principal, UserPoolTotpEnrolment } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';
import {
	USER_POOL_MFA_MAX_ATTEMPTS,
	base32Decode
} from './user-pool-engine.ts';

/**
 * TOTP MFA and first-class groups for the native pool engine (IAM.md I27, §11.2). The migrations
 * are applied from their files because the checked-in bundle is regenerated separately.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-user-pool-mfa-'));
const opened = createDb({ path: ':memory:' });
for (const migration of [
	'0097_user_pool_engine.sql',
	'0101_user_pool_passkeys.sql',
	'0102_user_pool_totp.sql',
	'0103_user_pool_groups.sql'
])
	opened.sqlite.exec(readFileSync(new URL(`../../db/migrations/${migration}`, import.meta.url), 'utf8'));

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
	opened.sqlite.exec(`
		DELETE FROM user_pool_totp;
		DELETE FROM user_pool_group_members;
		DELETE FROM user_pool_groups;
		DELETE FROM user_pool_codes;
		DELETE FROM user_pool_sessions;
		DELETE FROM user_pool_email_tokens;
		DELETE FROM user_pool_invites;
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

async function createPool(extra: { mfaRequired?: boolean } = {}) {
	counter += 1;
	return core.userPools.create(owner, {
		name: `pool-${counter}`,
		signupMode: 'open',
		...extra
	});
}

async function createUser(poolId: string, email = 'ada@example.com') {
	return core.userPoolEngine.signUp(poolId, email, 'correct horse battery', 'Ada');
}

/** Build the RFC 6238 code for a secret at a chosen instant, using the same 30-second step. */
function totp(secret: string, at = now): string {
	const counter = Math.floor(at / 1000 / 30);
	const message = Buffer.alloc(8);
	message.writeBigUInt64BE(BigInt(counter));
	const digest = createHmac('sha1', base32Decode(secret)).update(message).digest();
	const offset = digest[digest.length - 1]! & 0x0f;
	const value =
		((digest[offset]! & 0x7f) << 24) |
		((digest[offset + 1]! & 0xff) << 16) |
		((digest[offset + 2]! & 0xff) << 8) |
		(digest[offset + 3]! & 0xff);
	return String(value % 1_000_000).padStart(6, '0');
}

function enrol(poolId: string, userId: string): UserPoolTotpEnrolment {
	return core.userPoolEngine.totpEnrol(poolId, userId);
}




describe('TOTP sign-in', () => {
	test('a password sign-in returns an MFA challenge instead of a session, and the code creates one', async () => {
		const pool = await createPool();
		const created = await createUser(pool.id);
		const secret = enrol(pool.id, created.user.id).secret;
		core.userPoolEngine.totpConfirm(pool.id, created.user.id, totp(secret));

		const first = await core.userPoolEngine.signIn(pool.id, 'ada@example.com', 'correct horse battery');
		expect(first.mfaRequired).toBe(true);
		expect(first.mfaToken).toBeString();
		expect(typeof first.mfaExpiresAt).toBe('number');
		// The challenge token is not a session: setting it as a cookie cannot authenticate.
		expect(core.userPoolEngine.session(pool.id, first.token)).toBeNull();

		const signedIn = core.userPoolEngine.totpVerify(pool.id, first.mfaToken!, totp(secret, now + 30_000));
		expect(signedIn.mfaRequired).toBe(false);
		expect(core.userPoolEngine.session(pool.id, signedIn.token)?.user.id).toBe(created.user.id);
	});

	test('a code cannot be replayed, but the next step is accepted', async () => {
		const pool = await createPool();
		const created = await createUser(pool.id);
		const secret = enrol(pool.id, created.user.id).secret;
		core.userPoolEngine.totpConfirm(pool.id, created.user.id, totp(secret));

		const nextStep = totp(secret, now + 30_000);
		const first = await core.userPoolEngine.signIn(pool.id, 'ada@example.com', 'correct horse battery');
		core.userPoolEngine.totpVerify(pool.id, first.mfaToken!, nextStep);

		const replay = await core.userPoolEngine.signIn(pool.id, 'ada@example.com', 'correct horse battery');
		expect(() => core.userPoolEngine.totpVerify(pool.id, replay.mfaToken!, nextStep)).toThrow(
			/not valid/i
		);

		now += 30_000;
		const third = await core.userPoolEngine.signIn(pool.id, 'ada@example.com', 'correct horse battery');
		expect(() =>
			core.userPoolEngine.totpVerify(pool.id, third.mfaToken!, totp(secret, now + 30_000))
		).not.toThrow();
	});

	test('five wrong codes burn the challenge, even if the next code is right', async () => {
		const pool = await createPool();
		const created = await createUser(pool.id);
		const secret = enrol(pool.id, created.user.id).secret;
		core.userPoolEngine.totpConfirm(pool.id, created.user.id, totp(secret));

		const challenge = await core.userPoolEngine.signIn(
			pool.id,
			'ada@example.com',
			'correct horse battery'
		);
		for (let attempt = 0; attempt < USER_POOL_MFA_MAX_ATTEMPTS; attempt += 1)
			expect(() => core.userPoolEngine.totpVerify(pool.id, challenge.mfaToken!, '000000')).toThrow(
				/not valid/i
			);
		expect(() =>
			core.userPoolEngine.totpVerify(pool.id, challenge.mfaToken!, totp(secret, now + 30_000))
		).toThrow(/not valid/i);
	});
});
