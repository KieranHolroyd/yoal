import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Permission, Principal } from '@yoal/contracts';
import { ForbiddenError } from './errors.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-access-keys-'));
const opened = createDb({ path: ':memory:' });
let now = Date.parse('2026-11-08T12:00:00Z');
let core: Core;
let apiKeySequence = 0;

/**
 * Exactly what `@better-auth/api-key` 1.7.15's `defaultKeyHasher` does:
 * `base64url(sha256(utf8(raw)))` with no padding.
 */
function betterAuthHash(raw: string): string {
	return createHash('sha256').update(raw).digest('base64url');
}

function addMembership(userId: string, orgId = 'org_1', createdAt = '2026-01-01T00:00:00.000Z'): void {
	opened.sqlite.run(
		'INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)',
		[`mem_${userId}_${orgId}`, orgId, userId, 'owner', createdAt],
	);
}

/** Insert a Better Auth `apikey` row, including the hash its plugin would have stored. */
function insertApiKey(
	overrides: {
		raw?: string;
		referenceId?: string;
		name?: string | null;
		prefix?: string | null;
		start?: string | null;
		enabled?: boolean;
		expiresAt?: string | null;
		createdAt?: string;
		lastRequest?: string | null;
		metadata?: string | null;
		hash?: string;
	} = {},
): { id: string; raw: string; hash: string } {
	apiKeySequence++;
	const raw =
		overrides.raw ??
		`yoal_${'A'.repeat(63)}${'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[apiKeySequence % 26]}`;
	const id = `apikey_${apiKeySequence}`;
	const hash = overrides.hash ?? betterAuthHash(raw);
	opened.sqlite.run(
		`INSERT INTO apikey
		   (id, referenceId, name, prefix, start, key, enabled, expiresAt, createdAt, lastRequest, metadata)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[
			id,
			overrides.referenceId ?? 'user_1',
			overrides.name === undefined ? 'Legacy CLI' : overrides.name,
			overrides.prefix === undefined ? 'yoal_' : overrides.prefix,
			overrides.start === undefined ? 'yoal_A' : overrides.start,
			hash,
			overrides.enabled === false ? 0 : 1,
			overrides.expiresAt === undefined ? '2026-12-01T00:00:00.000Z' : overrides.expiresAt,
			overrides.createdAt ?? '2026-11-01T00:00:00.000Z',
			overrides.lastRequest ?? null,
			overrides.metadata === undefined
				? JSON.stringify({ scopes: ['project:read'], orgId: 'org_1' })
				: overrides.metadata,
		],
	);
	return { id, raw, hash };
}

function open(): Core {
	return createCore({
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
			now: () => now,
		},
	});
}

function principal(overrides: Partial<Parameters<typeof buildPrincipal>[0]> = {}): Principal {
	return buildPrincipal({
		kind: 'user',
		userId: 'user_1',
		orgId: 'org_1',
		role: 'owner',
		...overrides,
	});
}

/** A principal with exactly these permissions, for testing own-key versus org-wide behaviour. */
function limited(permissions: string[], overrides: Partial<Principal> = {}): Principal {
	return { ...principal(overrides), permissions: new Set(permissions as Permission[]) };
}

function row(id: string): { hash: string; last_used_at: number | null; last_used_ip_hash: string | null; revoked_at: number | null } {
	return opened.sqlite
		.query<{ hash: string; last_used_at: number | null; last_used_ip_hash: string | null; revoked_at: number | null }, [string]>(
			'SELECT hash, last_used_at, last_used_ip_hash, revoked_at FROM access_keys WHERE id = ?',
		)
		.get(id)!;
}

beforeEach(() => {
	now = Date.parse('2026-11-08T12:00:00Z');
	apiKeySequence = 0;
	opened.sqlite.exec(`
		DELETE FROM access_keys;
		DELETE FROM service_accounts;
		DELETE FROM iam_bindings;
		DELETE FROM iam_group_members;
		DELETE FROM iam_groups;
		DELETE FROM iam_roles;
		DELETE FROM iam_guardrails;
		DELETE FROM iam_state;
		CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, organizationId TEXT, userId TEXT, role TEXT, createdAt TEXT);
		DELETE FROM member;
		CREATE TABLE IF NOT EXISTS user (id TEXT PRIMARY KEY, lastOrganizationId TEXT);
		DELETE FROM user;
		CREATE TABLE IF NOT EXISTS apikey (
			id TEXT PRIMARY KEY,
			referenceId TEXT NOT NULL,
			name TEXT,
			prefix TEXT,
			start TEXT,
			key TEXT NOT NULL,
			enabled INTEGER NOT NULL DEFAULT 1,
			expiresAt TEXT,
			createdAt TEXT NOT NULL,
			lastRequest TEXT,
			metadata TEXT
		);
		DELETE FROM apikey;
	`);
	core = open();
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('access keys', () => {
	test('create returns the raw key once and stores only its sha256 hash', () => {
		const owner = principal();
		const created = core.ctx.accessKeys.create(owner, { name: '  CLI ' });

		expect(created.key).toMatch(/^yoal_[A-Za-z0-9_-]+$/);
		expect(created.accessKey).toMatchObject({
			orgId: 'org_1',
			principalType: 'user',
			principalId: 'user_1',
			name: 'CLI',
			prefix: 'yoal_',
			start: created.key.slice(0, 8),
			permissions: null,
			resources: null,
			allowedCidrs: [],
			expiresAt: null,
			lastUsedAt: null,
			lastUsedIpHash: null,
			createdBy: 'user_1',
			revokedAt: null,
			createdAt: now,
		});
		expect(created.accessKey.id).toMatch(/^ak_/);

		const stored = row(created.accessKey.id);
		expect(stored.hash).toMatch(/^[0-9a-f]{64}$/);
		expect(stored.hash).not.toContain(created.key);

		const listed = core.ctx.accessKeys.list(owner);
		expect(listed).toEqual([created.accessKey]);
		// The raw key never comes back from a read.
		expect(JSON.stringify(listed)).not.toContain(created.key);
	});

	test('last-used is recorded at most once a minute, and again after the interval', () => {
		const owner = principal();
		const created = core.ctx.accessKeys.create(owner, { name: 'busy' });
		expect(core.ctx.accessKeys.verify(created.key, { now })).toBeDefined();
		expect(row(created.accessKey.id).last_used_at).toBe(now);
		// Inside the interval the write is skipped, so the stored time does not move.
		expect(core.ctx.accessKeys.verify(created.key, { now: now + 10_000, ip: '203.0.113.9' })).toBeDefined();
		expect(row(created.accessKey.id).last_used_at).toBe(now);
		expect(row(created.accessKey.id).last_used_ip_hash).toBeNull();
		// Past the interval it is recorded again, with the new IP hash.
		expect(core.ctx.accessKeys.verify(created.key, { now: now + 61_000, ip: '203.0.113.9' })).toBeDefined();
		expect(row(created.accessKey.id).last_used_at).toBe(now + 61_000);
		expect(row(created.accessKey.id).last_used_ip_hash).not.toBeNull();
	});

	test('expired keys stop verifying', () => {
		const owner = principal();
		const created = core.ctx.accessKeys.create(owner, { name: 'short', expiresInSeconds: 60 });
		expect(created.accessKey.expiresAt).toBe(now + 60_000);
		expect(core.ctx.accessKeys.verify(created.key)).toBeDefined();

		now += 60_001;
		expect(core.ctx.accessKeys.verify(created.key)).toBeUndefined();
	});

	test('allowed CIDRs are enforced and fail closed without an IP', () => {
		const owner = principal();
		const created = core.ctx.accessKeys.create(owner, {
			name: 'office',
			allowedCidrs: ['10.0.0.0/8', '192.168.1.10'],
		});
		expect(core.ctx.accessKeys.verify(created.key)).toBeUndefined();
		expect(core.ctx.accessKeys.verify(created.key, { ip: '10.1.2.3' })).toBeDefined();
		expect(core.ctx.accessKeys.verify(created.key, { ip: '192.168.1.10' })).toBeDefined();
		expect(core.ctx.accessKeys.verify(created.key, { ip: '192.168.1.11' })).toBeUndefined();
	});

	test('revoke is idempotent, rejects the key and needs revoke-any for someone else', () => {
		const owner = principal();
		const created = core.ctx.accessKeys.create(owner, { name: 'deploy' });
		const revoked = core.ctx.accessKeys.revoke(owner, created.accessKey.id);
		expect(revoked.revokedAt).toBe(now);
		expect(core.ctx.accessKeys.verify(created.key)).toBeUndefined();

		now += 1_000;
		expect(core.ctx.accessKeys.revoke(owner, created.accessKey.id).revokedAt).toBe(now - 1_000);

		const userOnly = limited(['accessKey:read', 'accessKey:create', 'accessKey:revoke'], {
			userId: 'user_2',
		});
		expect(() => core.ctx.accessKeys.revoke(userOnly, created.accessKey.id)).toThrow(ForbiddenError);
	});

	test('keys are scoped to their org', () => {
		const owner = principal();
		const created = core.ctx.accessKeys.create(owner, { name: 'deploy' });
		const otherOrg = principal({ orgId: 'org_2', userId: 'user_9' });

		expect(core.ctx.accessKeys.list(otherOrg)).toEqual([]);
		expect(() => core.ctx.accessKeys.revoke(otherOrg, created.accessKey.id)).toThrow(/not found/);
		// Verification is global by hash, but reports the key's own org.
		expect(core.ctx.accessKeys.verify(created.key)?.orgId).toBe('org_1');
	});

	test('a key whose permissions are all retired from the catalog stays restricted to nothing', () => {
		const owner = principal();
		const created = core.ctx.accessKeys.create(owner, { name: 'retired', permissions: ['project:read'] });
		opened.sqlite.run('UPDATE access_keys SET restriction_json = ? WHERE id = ?', [
			'{"permissions":["retired:permission"]}',
			created.accessKey.id,
		]);

		expect(core.ctx.accessKeys.verify(created.key)?.permissions).toEqual([]);
		expect(core.ctx.accessKeys.list(owner)[0]?.permissions).toEqual([]);
	});

	test('a service-account key needs manage-keys and an account in the same org', () => {
		const owner = principal();
		const account = core.ctx.serviceAccounts.create(owner, { name: 'ci-bot' });
		expect(() =>
			core.ctx.accessKeys.create(limited(['accessKey:create']), {
				principalType: 'serviceAccount',
				principalId: account.id,
				name: 'ci',
			}),
		).toThrow(ForbiddenError);

		const otherOrg = principal({ orgId: 'org_2', userId: 'user_9' });
		expect(() =>
			core.ctx.accessKeys.create(otherOrg, {
				principalType: 'serviceAccount',
				principalId: account.id,
				name: 'ci',
			}),
		).toThrow(/not found/);
	});
});

describe('Better Auth key migration (spike S1)', () => {
	test('a migrated key whose scopes are all unknown stays restricted to nothing', () => {
		addMembership('user_1');
		const legacy = insertApiKey({ metadata: '{"scopes":["legacy:read"]}' });

		core.ctx.accessKeys.migrateBetterAuthKeys('org_1', principal());
		const migrated = core.ctx.accessKeys.verify(legacy.raw);
		expect(migrated?.permissions).toEqual([]);
	});

	test('a revoked migrated key is still recognised, so the Better Auth fallback cannot revive it', () => {
		addMembership('user_1');
		const legacy = insertApiKey();

		expect(core.ctx.accessKeys.recognizes(legacy.raw)).toBe(false);
		core.ctx.accessKeys.migrateBetterAuthKeys('org_1', principal());
		expect(core.ctx.accessKeys.recognizes(legacy.raw)).toBe(true);

		const created = core.ctx.accessKeys.list(principal())[0]!;
		core.ctx.accessKeys.revoke(principal(), created.id);
		expect(core.ctx.accessKeys.verify(legacy.raw)).toBeUndefined();
		// The principal.ts fallback gate uses this: `true` means the apikey row must not be tried.
		expect(core.ctx.accessKeys.recognizes(legacy.raw)).toBe(true);
	});
});
