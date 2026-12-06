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
import {
	setUserPoolWebAuthnProvider,
	userPoolPasskeyRelyingParty,
	type UserPoolAuthenticationOptionsInput,
	type UserPoolAuthenticationVerifyInput,
	type UserPoolPasskeyAuthenticationResponse,
	type UserPoolPasskeyRegistrationResponse,
	type UserPoolRegistrationOptionsInput,
	type UserPoolRegistrationVerifyInput,
	type UserPoolWebAuthnProvider
} from './user-pool-engine.ts';

/**
 * Passkey (WebAuthn) flows for the native pool engine. Like the other engine tests, this executes
 * the real 0097 and 0101 migrations against an in-memory database; the checked-in migrations
 * bundle is regenerated separately and is not required here.
 *
 * The WebAuthn library is replaced with a deterministic fake, so these tests assert the engine's
 * own contract (challenge binding, counter handling, session creation) without touching a real
 * authenticator or the browser.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-user-pool-passkeys-'));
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

interface WebAuthnCalls {
	registerOptions?: UserPoolRegistrationOptionsInput;
	registerVerify?: UserPoolRegistrationVerifyInput;
	loginOptions?: UserPoolAuthenticationOptionsInput;
	loginVerify?: UserPoolAuthenticationVerifyInput;
}

const calls: WebAuthnCalls = {};
let registrationCounter = 0;
let authenticationCounter = 0;
let registrationResult: { verified: boolean; registrationInfo?: { credential: { id: string; publicKey: Uint8Array; counter: number; transports?: string[] } } };
let authenticationResult: { verified: boolean; authenticationInfo?: { newCounter: number } };

const fakeWebAuthn: UserPoolWebAuthnProvider = {
	async generateRegistrationOptions(options) {
		calls.registerOptions = options;
		return {
			challenge: 'registration-challenge',
			rp: { id: options.rpID, name: options.rpName },
			user: {
				id: Buffer.from(options.userID).toString('base64url'),
				name: options.userName,
				displayName: options.userDisplayName ?? options.userName
			},
			pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
			attestation: 'none',
			excludeCredentials: options.excludeCredentials
		};
	},
	async verifyRegistrationResponse(options) {
		calls.registerVerify = options;
		return registrationResult;
	},
	async generateAuthenticationOptions(options) {
		calls.loginOptions = options;
		return {
			challenge: `authentication-challenge-${authenticationCounter}`,
			rpId: options.rpID,
			userVerification: options.userVerification
		};
	},
	async verifyAuthenticationResponse(options) {
		calls.loginVerify = options;
		return authenticationResult;
	}
};

beforeEach(() => {
	now = Date.parse('2026-11-08T12:00:00Z');
	registrationCounter = 0;
	authenticationCounter = 0;
	for (const key of Object.keys(calls) as Array<keyof WebAuthnCalls>) delete calls[key];
	registrationResult = {
		verified: true,
		registrationInfo: {
			credential: { id: 'cred-1', publicKey: new Uint8Array([1, 2, 3, 4]), counter: 0, transports: ['internal'] }
		}
	};
	authenticationResult = { verified: true, authenticationInfo: { newCounter: 1 } };
	setUserPoolWebAuthnProvider(fakeWebAuthn);
	opened.sqlite.exec(`
		DELETE FROM user_pool_passkeys;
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
	setUserPoolWebAuthnProvider(null);
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

async function createPool(signupMode: 'open' | 'invite' = 'open') {
	counter += 1;
	return core.userPools.create(owner, { name: `passkey-pool-${counter}`, signupMode });
}

async function createUser(poolId: string, email = 'ada@example.com') {
	return core.userPoolEngine.signUp(poolId, email, 'correct horse battery');
}

function registrationResponse(id = 'cred-1'): UserPoolPasskeyRegistrationResponse {
	return {
		id,
		rawId: id,
		type: 'public-key',
		response: { clientDataJSON: 'client-data', attestationObject: 'attestation' }
	};
}

function authenticationResponse(id = 'cred-1'): UserPoolPasskeyAuthenticationResponse {
	return {
		id,
		rawId: id,
		type: 'public-key',
		response: {
			clientDataJSON: 'client-data',
			authenticatorData: 'authenticator-data',
			signature: 'signature'
		}
	};
}

async function registerPasskey(
	poolId: string,
	userId: string,
	credentialId = `cred-${++registrationCounter}`,
	counterValue = 0,
	name = 'Laptop'
) {
	registrationResult = {
		verified: true,
		registrationInfo: {
			credential: {
				id: credentialId,
				publicKey: new Uint8Array([1, 2, 3, 4]),
				counter: counterValue,
				transports: ['internal']
			}
		}
	};
	const issued = await core.userPoolEngine.passkeyRegisterOptions(
		poolId,
		userId,
		'https://auth.sites.test'
	);
	return core.userPoolEngine.passkeyRegisterVerify({
		poolId,
		userId,
		challengeId: issued.challengeId,
		response: registrationResponse(credentialId),
		name
	});
}

async function login(poolId: string, credentialId = 'cred-1', newCounter = 1) {
	authenticationCounter += 1;
	authenticationResult = { verified: true, authenticationInfo: { newCounter } };
	const issued = await core.userPoolEngine.passkeyLoginOptions(poolId);
	return core.userPoolEngine.passkeyLoginVerify({
		poolId,
		challengeId: issued.challengeId,
		response: authenticationResponse(credentialId)
	});
}

function storedPasskey(credentialId = 'cred-1') {
	return opened.sqlite
		.query<{ counter: number; last_used_at: number | null; public_key: string }, [string]>(
			'SELECT counter, last_used_at, public_key FROM user_pool_passkeys WHERE credential_id = ?'
		)
		.get(credentialId);
}

describe('relying party derivation', () => {
	test('an unrelated or insecure origin is refused', () => {
		expect(() =>
			userPoolPasskeyRelyingParty('https://auth.sites.test/up_123', 'https://evil.test')
		).toThrow(/another site/i);
		expect(() =>
			userPoolPasskeyRelyingParty('https://auth.sites.test/up_123', 'http://auth.sites.test')
		).toThrow(/HTTPS/i);
	});
});

describe('passkey registration', () => {
	test('a verified challenge cannot be spent twice', async () => {
		const pool = await createPool();
		const user = await createUser(pool.id);
		const issued = await core.userPoolEngine.passkeyRegisterOptions(
			pool.id,
			user.user.id,
			'https://auth.sites.test'
		);
		await core.userPoolEngine.passkeyRegisterVerify({
			poolId: pool.id,
			userId: user.user.id,
			challengeId: issued.challengeId,
			response: registrationResponse()
		});
		await expect(
			core.userPoolEngine.passkeyRegisterVerify({
				poolId: pool.id,
				userId: user.user.id,
				challengeId: issued.challengeId,
				response: registrationResponse()
			})
		).rejects.toBeInstanceOf(UnauthorizedError);
	});
});

describe('passkey sign-in', () => {
	test('a replayed or lower counter is refused as a possible clone', async () => {
		const pool = await createPool();
		const user = await createUser(pool.id);
		await registerPasskey(pool.id, user.user.id, 'cred-1', 0);

		await login(pool.id, 'cred-1', 5);
		expect(storedPasskey()?.counter).toBe(5);

		await expect(login(pool.id, 'cred-1', 5)).rejects.toBeInstanceOf(UnauthorizedError);
		await expect(login(pool.id, 'cred-1', 4)).rejects.toBeInstanceOf(UnauthorizedError);
		// A refused clone attempt must not move the stored counter.
		expect(storedPasskey()?.counter).toBe(5);

		const fresh = await login(pool.id, 'cred-1', 6);
		expect(core.userPoolEngine.session(pool.id, fresh.token)).not.toBeNull();
		expect(storedPasskey()?.counter).toBe(6);
	});

	test('an assertion for another pool, or an unknown credential, is refused', async () => {
		const pool = await createPool();
		const user = await createUser(pool.id);
		await registerPasskey(pool.id, user.user.id, 'cred-1', 0);
		const otherPool = await createPool();

		const issued = await core.userPoolEngine.passkeyLoginOptions(pool.id);
		await expect(
			core.userPoolEngine.passkeyLoginVerify({
				poolId: otherPool.id,
				challengeId: issued.challengeId,
				response: authenticationResponse('cred-1')
			})
		).rejects.toBeInstanceOf(UnauthorizedError);

		await expect(login(pool.id, 'not-a-credential', 1)).rejects.toBeInstanceOf(
			UnauthorizedError
		);
	});
});
