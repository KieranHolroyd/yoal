import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Principal } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';
import {
	type UserPoolMailMessage
} from './user-pool-engine.ts';

/**
 * Account flows for the native pool engine (IAM.md I26, §11.2): verification, magic links,
 * password reset, invitation mail, request throttles and enumeration-safe answers. Like the other
 * engine test, this executes the real 0097 migration against an in-memory database and is not run
 * by the coding-agent slice.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-user-pool-accounts-'));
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

/** Replace the production mail seam with a capture so no test ever talks to SMTP. */
const mails: UserPoolMailMessage[] = [];
core.ctx.userPoolMail = {
	send: async (message) => {
		mails.push(message);
	}
};

const owner: Principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
let counter = 0;

beforeEach(() => {
	now = Date.parse('2026-11-08T12:00:00Z');
	mails.length = 0;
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
		DELETE FROM settings WHERE key LIKE 'user_pool.%';
		DELETE FROM signing_keys WHERE purpose LIKE 'pool:%';
	`);
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

async function createPool(signupMode: 'open' | 'invite' = 'open') {
	counter += 1;
	return core.userPools.create(owner, { name: `accounts-${counter}`, signupMode });
}





describe('verification mail', () => {
	test('a verification token cannot be spent as a magic link or a reset token', async () => {
		const pool = await createPool();
		const created = await core.userPoolEngine.signUp(pool.id, 'ada@example.com', 'correct horse battery');
		await expect(
			core.userPoolEngine.magicLinkSignIn(pool.id, created.verificationToken!)
		).rejects.toThrow(/invalid|expired/i);
		await expect(
			core.userPoolEngine.resetPassword(pool.id, created.verificationToken!, 'another password')
		).rejects.toThrow(/invalid|expired/i);
	});
});

describe('request throttles and enumeration safety', () => {
	test('a known and an unknown address get the same answer', async () => {
		const pool = await createPool();
		await core.userPoolEngine.signUp(pool.id, 'ada@example.com', 'correct horse battery');
		mails.length = 0;

		expect(
			await core.userPoolEngine.requestMagicLink(pool.id, 'ada@example.com', { ip: '198.51.100.3' })
		).toBeUndefined();
		expect(
			await core.userPoolEngine.requestMagicLink(pool.id, 'nobody@example.com', { ip: '198.51.100.3' })
		).toBeUndefined();
		expect(
			await core.userPoolEngine.requestPasswordReset(pool.id, 'ada@example.com', {
				ip: '198.51.100.4'
			})
		).toBeUndefined();
		expect(
			await core.userPoolEngine.requestPasswordReset(pool.id, 'nobody@example.com', {
				ip: '198.51.100.4'
			})
		).toBeUndefined();

		expect(mails.filter((mail) => mail.to === 'ada@example.com')).toHaveLength(2);
		expect(mails.filter((mail) => mail.to === 'nobody@example.com')).toHaveLength(0);
	});
});
