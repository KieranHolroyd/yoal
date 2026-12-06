import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Principal } from '@yoal/contracts';
import { NotFoundError } from './errors.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-user-pools-'));
const opened = createDb({ path: ':memory:' });
opened.sqlite.exec(
	readFileSync(new URL('../../db/migrations/0101_user_pool_passkeys.sql', import.meta.url), 'utf8')
);
let now = Date.parse('2026-11-08T12:00:00Z');
let core: Core;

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

function principal(
	overrides: Partial<Parameters<typeof buildPrincipal>[0]> = {}
): Principal {
	return buildPrincipal({
		kind: 'user',
		userId: 'user_1',
		orgId: 'org_1',
		role: 'owner',
		...overrides
	});
}

beforeEach(() => {
	now = Date.parse('2026-11-08T12:00:00Z');
	// `packages/db/src/migrations.ts` is generated at release time and this slice deliberately does
	// not regenerate it. Create the tables here so the service tests do not depend on that step.
	opened.sqlite.exec(`
		CREATE TABLE IF NOT EXISTS user_pools (
			id TEXT PRIMARY KEY,
			org_id TEXT NOT NULL,
			name TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			engine TEXT NOT NULL DEFAULT 'yoal-identity',
			issuer TEXT NOT NULL,
			signing_key_id TEXT,
			signup_mode TEXT NOT NULL DEFAULT 'invite',
			theme_json TEXT NOT NULL DEFAULT '{}',
			created_by TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			disabled_at INTEGER
		);
		CREATE UNIQUE INDEX IF NOT EXISTS user_pools_org_name_idx ON user_pools (org_id, name);
		CREATE UNIQUE INDEX IF NOT EXISTS user_pools_issuer_idx ON user_pools (issuer);
		CREATE TABLE IF NOT EXISTS user_pool_clients (
			id TEXT PRIMARY KEY,
			pool_id TEXT NOT NULL,
			name TEXT NOT NULL,
			client_id TEXT NOT NULL,
			client_secret_sealed TEXT,
			redirect_uris_json TEXT NOT NULL DEFAULT '[]',
			public INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS user_pool_clients_pool_name_idx
			ON user_pool_clients (pool_id, name);
		CREATE UNIQUE INDEX IF NOT EXISTS user_pool_clients_client_id_idx
			ON user_pool_clients (client_id);
		DELETE FROM user_pool_clients;
		DELETE FROM user_pools;
		DELETE FROM signing_keys;
		DELETE FROM iam_bindings;
		DELETE FROM iam_group_members;
		DELETE FROM iam_groups;
		DELETE FROM iam_roles;
		DELETE FROM iam_guardrails;
		DELETE FROM iam_state;
		CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, organizationId TEXT, userId TEXT, role TEXT, createdAt TEXT);
		DELETE FROM member;
	`);
	core = open();
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('user pools', () => {
	test('reads and writes are scoped to the organisation', async () => {
		const owner = principal();
		const other = principal({ orgId: 'org_2' });
		const pool = await core.userPools.create(owner, { name: 'shop' });

		expect(() => core.userPools.get(other, pool.id)).toThrow(NotFoundError);
		expect(() => core.userPools.listClients(other, pool.id)).toThrow(NotFoundError);
		expect(core.userPools.list(other)).toEqual([]);
		expect(() => core.userPools.update(other, pool.id, { disabled: true })).toThrow(NotFoundError);
		expect(() => core.userPools.delete(other, pool.id)).toThrow(NotFoundError);
	});

	test('discovery and JWKS are public, pool-scoped and never publish a private key', async () => {
		const owner = principal();
		const pool = await core.userPools.create(owner, { name: 'shop' });

		const discovery = await core.userPools.discovery(pool.id);
		expect(discovery.issuer).toBe(pool.issuer);
		expect(discovery.jwks_uri).toBe(`${pool.issuer}/.well-known/jwks.json`);
		expect(discovery.authorization_endpoint).toBe(`${pool.issuer}/oauth2/authorize`);
		expect(discovery.token_endpoint).toBe(`${pool.issuer}/oauth2/token`);
		expect(discovery.id_token_signing_alg_values_supported).toEqual(['ES256']);
		expect(discovery.code_challenge_methods_supported).toEqual(['S256']);
		expect(discovery.claims_supported).toContain('email');

		const jwks = await core.userPools.jwks(pool.id);
		expect(jwks.keys).toHaveLength(1);
		expect(jwks.keys[0]?.kid).toBe(pool.signingKeyId);
		expect(jwks.keys[0]).not.toHaveProperty('d');
		expect(jwks.keys[0]).toMatchObject({ kty: 'EC', crv: 'P-256', use: 'sig', alg: 'ES256' });
	});
});
