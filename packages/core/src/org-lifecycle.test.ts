import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Principal } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal, membershipIn } from './orgs.ts';

/** docs/ORGANISATIONS.md O4–O10: the organisation lifecycle against a real core and schema. */

const dir = mkdtempSync(join(tmpdir(), 'yoal-org-lifecycle-'));
const opened = createDb({ path: ':memory:' });
const sqlite = opened.sqlite;
const DAY = 86_400_000;
let now = Date.parse('2026-11-29T12:00:00Z');
let core: Core;

function open(): Core {
	return createCore({
		db: opened.db,
		sqlite,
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

function person(userId: string, orgId: string, overrides: Partial<Parameters<typeof buildPrincipal>[0]> = {}): Principal {
	const role = membershipIn(sqlite, orgId, userId)?.role ?? 'viewer';
	return buildPrincipal({ kind: 'user', userId, orgId, role, ...overrides });
}

function addUser(id: string, email: string, admin = false) {
	sqlite.run("INSERT INTO user (id, email, name, role) VALUES (?, ?, ?, ?)", [id, email, id, admin ? 'admin' : null]);
}

function addOrg(id: string, slug: string, members: Array<[string, string]>) {
	sqlite.run('INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)', [id, slug.toUpperCase(), slug, '2026-01-01T00:00:00Z']);
	for (const [userId, role] of members)
		sqlite.run('INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)', [`m_${id}_${userId}`, id, userId, role, '2026-01-01T00:00:00Z']);
}

beforeEach(() => {
	now = Date.parse('2026-11-29T12:00:00Z');
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS user (id TEXT PRIMARY KEY, email TEXT, name TEXT, role TEXT, lastOrganizationId TEXT);
		CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT UNIQUE, logo TEXT, createdAt TEXT, metadata TEXT);
		CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, organizationId TEXT, userId TEXT, role TEXT, createdAt TEXT);
		CREATE TABLE IF NOT EXISTS invitation (id TEXT PRIMARY KEY, organizationId TEXT, email TEXT, role TEXT, status TEXT, expiresAt TEXT, createdAt TEXT, inviterId TEXT, projectId TEXT, projectRole TEXT);
		CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, userId TEXT, activeOrganizationId TEXT);
		CREATE TABLE IF NOT EXISTS apikey (id TEXT PRIMARY KEY, metadata TEXT);
		DELETE FROM user; DELETE FROM organization; DELETE FROM member; DELETE FROM invitation; DELETE FROM session; DELETE FROM apikey;
		DELETE FROM org_state; DELETE FROM iam_bindings; DELETE FROM iam_state; DELETE FROM org_quotas; DELETE FROM projects;
		DELETE FROM secrets; DELETE FROM audit_log; DELETE FROM org_keys; DELETE FROM access_keys; DELETE FROM settings WHERE key IN ('platform_policies', 'org_default_quotas');
	`);
	addUser('admin', 'admin@example.test', true);
	addUser('alice', 'alice@example.test');
	addUser('bob', 'bob@example.test');
	addOrg('org_a', 'acme', [
		['alice', 'owner'],
		['bob', 'viewer'],
	]);
	addOrg('org_ops', 'ops', [['admin', 'owner']]);
	core = open();
});

afterAll(() => {
	sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

const admin = () => person('admin', 'org_ops', { platformAdmin: true });

describe('creating an organisation (O5)', () => {
	test('self-service is off by default; a platform admin may always create one', () => {
		expect(core.orgs.allowance(person('alice', 'org_a'))).toMatchObject({ allowed: false });
		const created = core.orgs.create(admin(), { name: 'Client One' });
		expect(created).toMatchObject({ name: 'Client One', slug: 'client-one', invitation: null });
		expect(membershipIn(sqlite, created.id, 'admin')?.role).toBe('owner');
		expect(core.orgs.view(created.id)).toMatchObject({ status: 'active', createdVia: 'platform' });
		// The member binding is seeded at once, so the engine agrees with the owner role.
		expect(core.ctx.iam.can(person('admin', created.id), 'org:delete', { type: 'org' })).toBe(true);
	});

	test('with self-service on, people create orgs up to the per-user limit', () => {
		core.ctx.policies.update(admin(), { orgSelfService: true, orgMaxOwnedPerUser: 2 });
		const alice = person('alice', 'org_a');
		expect(core.orgs.allowance(alice)).toMatchObject({ allowed: true, owned: 1, limit: 2 });
		core.orgs.create(alice, { name: 'Side project' });
		expect(core.orgs.allowance(alice)).toMatchObject({ allowed: false, owned: 2 });
		expect(() => core.orgs.create(alice, { name: 'Third' })).toThrow('most this install allows');
		// Only a platform admin may create an org for someone else.
		core.ctx.policies.update(admin(), { orgMaxOwnedPerUser: 5 });
		expect(() => core.orgs.create(alice, { name: 'Gift', ownerEmail: 'bob@example.test' })).toThrow('platform admin');
	});

	test('slugs: reserved words refused, taken ones get a suffix, a key credential is refused', () => {
		expect(() => core.orgs.create(admin(), { name: 'X', slug: 'registry' })).toThrow('reserved');
		expect(() => core.orgs.create(admin(), { name: 'X', slug: 'acme' })).toThrow('already used');
		expect(core.orgs.create(admin(), { name: 'Acme' }).slug).toBe('acme-2');
		expect(() => core.orgs.create(person('admin', 'org_ops', { platformAdmin: true, kind: 'apiKey' }), { name: 'Y' })).toThrow();
	});

	test('a platform admin can create an org for someone else: an owner invitation, no membership', () => {
		const created = core.orgs.create(admin(), { name: 'Customer', ownerEmail: 'new@customer.test' });
		expect(created.invitation?.email).toBe('new@customer.test');
		expect(membershipIn(sqlite, created.id, 'admin')).toBeUndefined();
		const invite = sqlite.query<{ role: string; status: string }, [string]>('SELECT role, status FROM invitation WHERE organizationId = ?').get(created.id);
		expect(invite).toEqual({ role: 'owner', status: 'pending' });
		expect(core.orgs.platformList(admin()).find((org) => org.id === created.id)?.pendingOwnerEmail).toBe('new@customer.test');
	});

	test('a new org starts on the default quota template', () => {
		core.ctx.quota.setDefaultTemplate({ projects: 3 });
		const created = core.orgs.create(admin(), { name: 'Tenant' });
		expect(core.ctx.quota.get(created.id).projects).toBe(3);
		expect(core.ctx.quota.get('org_a').projects).not.toBe(3);
	});
});

describe('leaving and transferring (O6, O7)', () => {
	test('the last owner cannot leave; a member can, and loses keys and bindings', () => {
		expect(() => core.orgs.leave(person('alice', 'org_a'))).toThrow('only owner');
		addOrg('org_b', 'bravo', [['bob', 'deployer']]);
		sqlite.run("INSERT INTO session (id, userId, activeOrganizationId) VALUES ('s1', 'bob', 'org_a')");
		core.ctx.iam.syncMembers('org_a');
		const result = core.orgs.leave(person('bob', 'org_a'));
		expect(result).toEqual({ orgId: 'org_a', nextOrgId: 'org_b' });
		expect(membershipIn(sqlite, 'org_a', 'bob')).toBeUndefined();
		expect(sqlite.query("SELECT activeOrganizationId AS org FROM session WHERE id = 's1'").get()).toEqual({ org: 'org_b' });
		expect(sqlite.query("SELECT COUNT(*) AS n FROM iam_bindings WHERE org_id = 'org_a' AND principal_id = 'bob'").get()).toEqual({ n: 0 });
	});

	test('transfer makes the member owner and the caller admin, and the engine follows', () => {
		core.ctx.iam.syncMembers('org_a');
		core.orgs.transfer(person('alice', 'org_a'), { userId: 'bob' });
		expect(membershipIn(sqlite, 'org_a', 'bob')?.role).toBe('owner');
		expect(membershipIn(sqlite, 'org_a', 'alice')?.role).toBe('admin');
		expect(core.ctx.iam.can(person('bob', 'org_a'), 'org:delete', { type: 'org' })).toBe(true);
		expect(core.ctx.iam.can(person('alice', 'org_a'), 'org:delete', { type: 'org' })).toBe(false);
		expect(core.ctx.iam.can(person('alice', 'org_a'), 'project:create', { type: 'org' })).toBe(true);
	});

	test('only an owner can transfer, and only to a member', () => {
		core.ctx.iam.syncMembers('org_a');
		expect(() => core.orgs.transfer(person('bob', 'org_a'), { userId: 'alice' })).toThrow();
		expect(() => core.orgs.transfer(person('alice', 'org_a'), { userId: 'admin' })).toThrow('Member');
	});
});

describe('deleting, restoring and suspending (O8, O10)', () => {
	test('delete needs the slug; the org becomes read-only and an owner can cancel', () => {
		const alice = person('alice', 'org_a');
		expect(() => core.orgs.requestDelete(alice, { confirmSlug: 'wrong' })).toThrow('slug');
		const state = core.orgs.requestDelete(alice, { confirmSlug: 'acme' });
		expect(state.status).toBe('deleting');
		expect(Date.parse(state.purgeAt!)).toBe(now + 7 * DAY);
		expect(() => core.ctx.iam.require(alice, 'project:create', { type: 'org' })).toThrow('scheduled for deletion');
		expect(core.ctx.iam.can(alice, 'project:read', { type: 'org' })).toBe(true);
		expect(core.orgs.restore(alice, 'org_a').status).toBe('active');
		expect(core.ctx.iam.can(alice, 'project:create', { type: 'org' })).toBe(true);
	});

	test('a viewer cannot delete, and nobody can cancel someone else’s deletion', () => {
		expect(() => core.orgs.requestDelete(person('bob', 'org_a'), { confirmSlug: 'acme' })).toThrow();
		core.orgs.requestDelete(person('alice', 'org_a'), { confirmSlug: 'acme' });
		expect(() => core.orgs.restore(person('bob', 'org_a'), 'org_a')).toThrow();
		expect(core.orgs.restore(admin(), 'org_a').status).toBe('active');
	});

	test('a platform admin suspends and unsuspends; members are read-only meanwhile', () => {
		expect(() => core.orgs.suspend(person('alice', 'org_a'), 'org_a', { reason: 'x' })).toThrow();
		core.orgs.suspend(admin(), 'org_a', { reason: 'Abuse report' });
		expect(core.orgs.inactiveOrgIds()).toEqual(new Set(['org_a']));
		expect(() => core.ctx.iam.require(person('alice', 'org_a'), 'project:create', { type: 'org' })).toThrow('suspended');
		expect(core.orgs.platformList(admin()).find((org) => org.id === 'org_a')).toMatchObject({ status: 'suspended', suspendedReason: 'Abuse report' });
		core.orgs.unsuspend(admin(), 'org_a');
		expect(core.orgs.isActive('org_a')).toBe(true);
	});

	test('cancelling the deletion of a suspended org keeps it suspended', () => {
		core.orgs.suspend(admin(), 'org_a', { reason: 'Unpaid' });
		core.orgs.requestDelete(person('alice', 'org_a'), { confirmSlug: 'acme' });
		expect(core.orgs.status('org_a')).toBe('deleting');
		expect(core.orgs.restore(person('alice', 'org_a'), 'org_a').status).toBe('suspended');
	});
});

describe('purging (O9)', () => {
	test('after the window the org and its rows go; the slug stays reserved', async () => {
		const alice = person('alice', 'org_a');
		await core.projects.create(alice, { name: 'web', slug: 'web', runtime: 'static', placement: 'edge' } as never);
		core.ctx.secrets.seal('org_a', 'hello');
		sqlite.run("INSERT INTO apikey (id, metadata) VALUES ('k1', '{\"orgId\":\"org_a\"}'), ('k2', '{\"orgId\":\"org_ops\"}')");
		sqlite.run("INSERT INTO session (id, userId, activeOrganizationId) VALUES ('s1', 'alice', 'org_a')");
		core.orgs.requestDelete(alice, { confirmSlug: 'acme' });

		// Not due yet: nothing happens.
		expect(await core.orgs.purgeExpired()).toBe(0);
		expect(sqlite.query("SELECT COUNT(*) AS n FROM projects WHERE org_id = 'org_a'").get()).toEqual({ n: 1 });

		now += 8 * DAY;
		expect(await core.orgs.purgeExpired()).toBe(1);
		const count = (sql: string) => (sqlite.query(sql).get() as { n: number }).n;
		expect(count("SELECT COUNT(*) AS n FROM organization WHERE id = 'org_a'")).toBe(0);
		expect(count("SELECT COUNT(*) AS n FROM member WHERE organizationId = 'org_a'")).toBe(0);
		expect(count("SELECT COUNT(*) AS n FROM projects WHERE org_id = 'org_a'")).toBe(0);
		expect(count("SELECT COUNT(*) AS n FROM org_keys WHERE org_id = 'org_a'")).toBe(0);
		expect(count("SELECT COUNT(*) AS n FROM audit_log WHERE org_id = 'org_a'")).toBe(0);
		expect(count("SELECT COUNT(*) AS n FROM apikey")).toBe(1);
		expect(sqlite.query("SELECT activeOrganizationId AS org FROM session WHERE id = 's1'").get()).toEqual({ org: null });
		// Another org is untouched, and the platform keeps one audit row of the purge.
		expect(count("SELECT COUNT(*) AS n FROM organization WHERE id = 'org_ops'")).toBe(1);
		expect(count("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'org.purge' AND resource_id = 'org_a'")).toBe(1);

		expect(core.orgs.status('org_a')).toBe('purged');
		expect(() => core.orgs.create(admin(), { name: 'Acme', slug: 'acme' })).toThrow('already used');
		expect(core.orgs.platformList(admin()).find((org) => org.id === 'org_a')).toMatchObject({ status: 'purged', slug: 'acme' });
	});

	test('a platform admin can purge at once, only once the org is deleting', async () => {
		await expect(core.orgs.purgeNow(admin(), 'org_a')).rejects.toThrow('scheduled for deletion');
		core.orgs.requestDelete(person('alice', 'org_a'), { confirmSlug: 'acme' });
		expect((await core.orgs.purgeNow(admin(), 'org_a')).status).toBe('purged');
	});

	test('a purge waits for nodes, and finishes anyway when told to or after three days', async () => {
		const addShell = (id: string) => {
			sqlite.run(
				"INSERT INTO nodes (id, name, mode, status, token_hash, created_at, updated_at) VALUES ('node_gone', 'gone-box', 'worker', 'offline', 'x', 1, 1) ON CONFLICT DO NOTHING",
			);
			sqlite.run(
				"INSERT INTO cloud_shells (id, org_id, user_id, node_id, status, disk_mb, created_at, updated_at) VALUES (?, 'org_a', 'alice', 'node_gone', 'stopped', 1024, 1, 1)",
				[id],
			);
		};
		sqlite.run('DELETE FROM cloud_shells');
		addShell('csh_1');
		core.orgs.requestDelete(person('alice', 'org_a'), { confirmSlug: 'acme' });
		now += 8 * DAY;
		expect(await core.orgs.purgeExpired()).toBe(0);
		const waiting = core.orgs.platformDetail(admin(), 'org_a');
		expect(waiting.purgeReport?.waitingFor).toEqual([{ kind: 'cloud shell', name: 'csh_1', node: 'gone-box', nodeStatus: 'offline' }]);
		// A platform admin stops waiting: the org goes, the shell's disk is reported as left behind.
		const finished = await core.orgs.purgeNow(admin(), 'org_a', { finish: true });
		expect(finished.status).toBe('purged');
		expect(core.orgs.platformDetail(admin(), 'org_a').purgeReport?.abandoned).toEqual([
			{ kind: 'cloud shell', name: 'csh_1', node: 'gone-box', nodeStatus: 'offline' },
		]);
		expect((sqlite.query("SELECT COUNT(*) AS n FROM cloud_shells WHERE org_id = 'org_a'").get() as { n: number }).n).toBe(0);

		// Without anyone pressing Finish, the sweep gives up three days after the purge started.
		addOrg('org_c', 'charlie', [['alice', 'owner']]);
		sqlite.run(
			"INSERT INTO cloud_shells (id, org_id, user_id, node_id, status, disk_mb, created_at, updated_at) VALUES ('csh_2', 'org_c', 'alice', 'node_gone', 'stopped', 1024, 1, 1)",
		);
		core.orgs.requestDelete(person('alice', 'org_c'), { confirmSlug: 'charlie' });
		now += 8 * DAY;
		expect(await core.orgs.purgeExpired()).toBe(0);
		now += 2 * DAY;
		expect(await core.orgs.purgeExpired()).toBe(0);
		now += 1 * DAY;
		expect(await core.orgs.purgeExpired()).toBe(1);
		expect(core.orgs.status('org_c')).toBe('purged');
	});

	test('the platform key org can never be deleted or suspended', () => {
		expect(() => core.orgs.suspend(admin(), 'platform', { reason: 'x' })).toThrow('platform key org');
	});
});
