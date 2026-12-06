import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Principal } from '@yoal/contracts';
import { createCore, type Core } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import { buildPrincipal } from '../orgs.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-iam-'));
const opened = createDb({ path: ':memory:' });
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
			objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.1.0',
			now: () => now,
		},
	});
}

function principal(
	overrides: Partial<Parameters<typeof buildPrincipal>[0]> & {
		restriction?: Principal['restriction'];
	} = {},
): Principal {
	const { restriction, ...input } = overrides;
	const built = buildPrincipal({
		kind: 'user',
		userId: 'user_1',
		orgId: 'org_1',
		role: 'owner',
		...input,
	});
	if (restriction) built.restriction = restriction;
	return built;
}

function addMember(userId: string, role: string): void {
	opened.sqlite.run(
		`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, 'org_1', ?, ?, ?)`,
		[`mem_${userId}`, userId, role, new Date(now).toISOString()],
	);
}

beforeEach(() => {
	now = Date.parse('2026-11-08T12:00:00Z');
	opened.sqlite.exec(`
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

describe('bindings and the decision', () => {
	test('a custom role at project scope is limited to that project', () => {
		const owner = principal();
		const role = core.ctx.iam.createRole(owner, {
			name: 'project-reader',
			permissions: ['project:read', 'deployment:read'],
		});
		core.ctx.iam.bind(owner, {
			principalType: 'user',
			principalId: 'user_2',
			roleId: role.id,
			scope: { type: 'project', id: 'prj_1' },
		});
		const guest = principal({ userId: 'user_2', role: 'viewer' });
		expect(core.ctx.iam.can(guest, 'project:read', { type: 'project', id: 'prj_1' })).toBe(true);
		expect(core.ctx.iam.can(guest, 'project:read', { type: 'project', id: 'prj_2' })).toBe(false);
		expect(core.ctx.iam.can(guest, 'deployment:delete', { type: 'project', id: 'prj_1' })).toBe(false);
	});

	test('an expired binding stops allowing', () => {
		const owner = principal();
		core.ctx.iam.bind(owner, {
			principalType: 'user',
			principalId: 'user_2',
			roleId: 'viewer',
			scope: { type: 'org' },
			expiresAt: now + 60_000,
		});
		const viewer = principal({ userId: 'user_2', role: 'viewer' });
		expect(core.ctx.iam.can(viewer, 'project:read', { type: 'org' })).toBe(true);
		now += 60_001;
		expect(core.ctx.iam.can(viewer, 'project:read', { type: 'org' })).toBe(false);
		expect(core.ctx.iam.explain(viewer, 'project:read', { type: 'org' }).reason).toBe('expired');
	});

	test('a guest is allowed on its project and denied org-wide (IAM.md §8.2)', () => {
		addMember('user_1', 'owner');
		addMember('user_guest', 'guest');
		opened.sqlite.run(
			`INSERT OR REPLACE INTO projects
			   (id, org_id, slug, name, runtime, placement, created_by, created_at, updated_at)
			 VALUES ('prj_1', 'org_1', 'guest-project', 'Guest project', 'static', 'edge', 'user_1', ?, ?)`,
			[now, now],
		);
		const owner = principal();
		const bindingId = core.ctx.iam.grantGuestProject({
			orgId: 'org_1',
			userId: 'user_guest',
			projectId: 'prj_1',
			roleId: 'viewer',
			createdBy: 'user_1',
		});
		const guest = principal({ userId: 'user_guest', role: 'guest' });

		// The role itself carries nothing; the binding is the whole grant.
		expect(guest.permissions.size).toBe(0);
		expect(core.ctx.iam.can(guest, 'project:read', { type: 'project', id: 'prj_1' })).toBe(true);
		expect(core.ctx.iam.can(guest, 'deployment:read', { type: 'project', id: 'prj_1' })).toBe(true);
		// Org lists and projects they are not bound to are closed.
		expect(core.ctx.iam.can(guest, 'project:read', { type: 'org' })).toBe(false);
		expect(core.ctx.iam.can(guest, 'project:read', { type: 'project', id: 'prj_2' })).toBe(false);
		expect(core.ctx.iam.scopeFilter(guest, 'project:read')).toEqual(new Set(['prj_1']));
		// Member sync never turns `member.role = 'guest'` into an org binding.
		expect(
			opened.sqlite
				.query(
					"SELECT count(*) AS n FROM iam_bindings WHERE principal_id = 'user_guest' AND scope_type = 'org'",
				)
				.get(),
		).toEqual({ n: 0 });

		core.ctx.iam.updateProjectBindingRole(owner, bindingId, 'prj_1', 'deployer');
		expect(
			core.ctx.iam.can(guest, 'deployment:create', { type: 'project', id: 'prj_1' }),
		).toBe(true);

		// Removing the member (or their access) drops the project bindings.
		expect(core.ctx.iam.removeUserBindings('org_1', 'user_guest')).toBe(1);
		expect(core.ctx.iam.can(guest, 'project:read', { type: 'project', id: 'prj_1' })).toBe(false);
		opened.sqlite.run("DELETE FROM projects WHERE id = 'prj_1'");
	});

	test('an API key is capped by its grants even when its user is an owner', () => {
		const owner = principal();
		core.ctx.iam.bind(owner, {
			principalType: 'user',
			principalId: 'user_1',
			roleId: 'owner',
			scope: { type: 'org' },
		});
		const key = principal({
			kind: 'apiKey',
			role: 'owner',
			granted: ['project:read'],
			keyId: 'key_1',
		});
		expect(core.ctx.iam.can(key, 'project:read', { type: 'org' })).toBe(true);
		expect(core.ctx.iam.can(key, 'database:read', { type: 'org' })).toBe(false);
	});

	test('a token restriction narrows a service account for every kind and is part of the cache key', () => {
		const owner = principal();
		core.ctx.iam.bind(owner, {
			principalType: 'serviceAccount',
			principalId: 'sa_token',
			roleId: 'owner',
			scope: { type: 'org' },
		});
		const uncapped = principal({ kind: 'serviceAccount', userId: 'sa_token' });
		expect(core.ctx.iam.can(uncapped, 'database:read', { type: 'org' })).toBe(true);

		const restricted = principal({
			kind: 'serviceAccount',
			userId: 'sa_token',
			restriction: {
				permissions: ['project:read'],
				resources: ['project:prj_1'],
			},
		});
		expect(core.ctx.iam.can(restricted, 'project:read', { type: 'project', id: 'prj_1' })).toBe(true);
		expect(core.ctx.iam.can(restricted, 'project:read', { type: 'project', id: 'prj_2' })).toBe(false);
		expect(core.ctx.iam.can(restricted, 'database:read', { type: 'org' })).toBe(false);

		// A different resource list is a different compiled principal, not a cache hit.
		const elsewhere = principal({
			kind: 'serviceAccount',
			userId: 'sa_token',
			restriction: {
				permissions: ['project:read'],
				resources: ['project:prj_2'],
			},
		});
		expect(core.ctx.iam.can(elsewhere, 'project:read', { type: 'project', id: 'prj_2' })).toBe(true);
		expect(core.ctx.iam.can(elsewhere, 'project:read', { type: 'project', id: 'prj_1' })).toBe(false);
	});

	test('a guardrail beats an owner binding', () => {
		const owner = principal();
		core.ctx.iam.bind(owner, {
			principalType: 'user',
			principalId: 'user_1',
			roleId: 'owner',
			scope: { type: 'org' },
		});
		opened.sqlite.run(
			`INSERT INTO iam_guardrails
			   (id, org_id, name, permissions_json, enabled, created_by, created_at, updated_at)
			 VALUES ('g1', 'org_1', 'no secrets to robots', '["database:credentials"]', 1, 'system', ?, ?)`,
			[now, now],
		);
		const robot = principal({ kind: 'serviceAccount', userId: 'sa_1', role: 'owner' });
		// The service account has no binding of its own; bind the same role for it.
		core.ctx.iam.bind(owner, {
			principalType: 'serviceAccount',
			principalId: 'sa_1',
			roleId: 'owner',
			scope: { type: 'org' },
		});
		expect(core.ctx.iam.can(robot, 'project:read', { type: 'org' })).toBe(true);
		expect(core.ctx.iam.explain(robot, 'database:credentials', { type: 'org' })).toMatchObject({
			allow: false,
			reason: 'guardrail',
			via: 'g1',
		});
	});
});
