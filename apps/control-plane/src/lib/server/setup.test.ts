import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SetupAlreadyCompleteError, claimInstance, resolveSetupToken, setupTokenMatches } from './setup';

/** The Better Auth columns setup writes to (see `.schema user` on a dev database). */
function authDb(path = ':memory:'): Database {
	const db = new Database(path);
	db.run(`
		CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique,
			"emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null, "role" text,
			"banned" integer default 0, "banReason" text, "banExpires" date, "twoFactorEnabled" integer default 0);
		CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique,
			"logo" text, "createdAt" date not null, "metadata" text);
		CREATE TABLE IF NOT EXISTS "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null,
			"userId" text not null references "user" ("id"), "accessToken" text, "refreshToken" text, "idToken" text,
			"accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null);
		CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id"),
			"userId" text not null references "user" ("id"), "role" text not null, "createdAt" date not null);
	`);
	return db;
}

const owner = { name: 'Ada Lovelace', email: 'ada@example.com', organizationName: 'Analytical Engines' };
const claim = { ...owner, passwordHash: 'scrypt:hash' };

describe('claimInstance', () => {
	test('creates a platform-admin owner with their organisation and membership', () => {
		const db = authDb();
		const { userId, organizationId } = claimInstance(db, claim, new Date('2026-11-06T12:00:00Z'));
		const user = db.query<Record<string, unknown>, [string]>('SELECT * FROM user WHERE id = ?').get(userId);
		expect(user).toMatchObject({ name: 'Ada Lovelace', email: 'ada@example.com', emailVerified: 1, role: 'admin' });
		expect(user?.createdAt).toBe('2026-11-06T12:00:00.000Z');
		const org = db.query<{ name: string; slug: string }, [string]>('SELECT name, slug FROM organization WHERE id = ?').get(organizationId);
		expect(org?.name).toBe('Analytical Engines');
		expect(org?.slug).toMatch(/^analytical-engines-[0-9a-f]{6}$/);
		const member = db.query<{ role: string; organizationId: string }, [string]>('SELECT role, organizationId FROM member WHERE userId = ?').get(userId);
		expect(member).toEqual({ role: 'owner', organizationId });
		const account = db
			.query<{ providerId: string; accountId: string; password: string }, [string]>(
				'SELECT providerId, accountId, password FROM account WHERE userId = ?',
			)
			.get(userId);
		expect(account).toEqual({ providerId: 'credential', accountId: userId, password: 'scrypt:hash' });
	});

	test('stores the same slug on the organisation and on org_state', () => {
		const db = authDb();
		db.run(
			'CREATE TABLE org_state (org_id text primary key, status text, name text, slug text, created_by text, created_via text, updated_at integer)',
		);
		const { organizationId } = claimInstance(db, claim);
		const org = db.query<{ slug: string }, [string]>('SELECT slug FROM organization WHERE id = ?').get(organizationId);
		const state = db.query<{ slug: string }, [string]>('SELECT slug FROM org_state WHERE org_id = ?').get(organizationId);
		expect(state?.slug).toMatch(/^analytical-engines-[0-9a-f]{6}$/);
		expect(state?.slug).toBe(org?.slug);
	});

	test('refuses once any user exists, and writes nothing', () => {
		const db = authDb();
		claimInstance(db, claim);
		expect(() => claimInstance(db, { ...claim, email: 'mallory@example.com' })).toThrow(SetupAlreadyCompleteError);
		expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM user').get()?.n).toBe(1);
		expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM organization').get()?.n).toBe(1);
	});

	test('only one of two connections to the same database can claim it', () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-setup-'));
		try {
			const path = join(dir, 'yoal.db');
			const a = authDb(path);
			const b = authDb(path);
			const results = [a, b].map((db, i) => {
				try {
					claimInstance(db, { ...claim, email: `owner${i}@example.com` });
					return 'claimed';
				} catch (error) {
					return error instanceof SetupAlreadyCompleteError ? 'refused' : String(error);
				}
			});
			expect(results.sort()).toEqual(['claimed', 'refused']);
			expect(a.query<{ n: number }, []>('SELECT count(*) AS n FROM user').get()?.n).toBe(1);
			a.close();
			b.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('setup token', () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'yoal-setup-token-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test('falls back to a generated token in the data dir, and keeps it across restarts', () => {
		const dataDir = join(dir, 'data');
		const first = resolveSetupToken({ configuredFile: undefined, dataDir });
		expect(first.file).toBe(join(dataDir, 'setup-token'));
		expect(first.token.length).toBeGreaterThanOrEqual(32);
		expect(statSync(first.file).mode & 0o777).toBe(0o600);
		expect(readFileSync(first.file, 'utf8').trim()).toBe(first.token);
		expect(resolveSetupToken({ configuredFile: undefined, dataDir })).toEqual(first);
	});

	test('matching is exact (after trimming the candidate)', () => {
		expect(setupTokenMatches('abc123', 'abc123')).toBe(true);
		expect(setupTokenMatches('abc123', ' abc123\n')).toBe(true);
		expect(setupTokenMatches('abc123', 'abc124')).toBe(false);
		expect(setupTokenMatches('abc123', 'abc1234')).toBe(false);
		expect(setupTokenMatches('abc123', '')).toBe(false);
		expect(setupTokenMatches('abc123', null)).toBe(false);
	});
});
