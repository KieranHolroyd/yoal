import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Permission, Principal } from '@yoal/contracts';
import { createCore, type Core } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import { buildPrincipal } from '../orgs.ts';

/**
 * Draft simulations (IAM.md §9.3, I12) and the guest MCP decision (IAM.md §8.2). A guest's access
 * comes from project bindings, not the empty `guest` role; an MCP token must not cap that away.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-iam-simulate-'));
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

describe('guest MCP decisions', () => {
	test('a guest MCP token is decided by its project binding, not the empty guest role', () => {
		addMember('user_1', 'owner');
		addMember('user_guest', 'guest');
		const owner = principal();
		core.ctx.iam.bind(owner, {
			principalType: 'user',
			principalId: 'user_guest',
			roleId: 'viewer',
			scope: { type: 'project', id: 'prj_1' },
		});

		const guestMcp: Principal = {
			...principal({ userId: 'user_guest', role: 'guest' }),
			kind: 'mcp',
			credential: 'oauth',
			permissions: new Set<Permission>(),
		};
		expect(guestMcp.permissions.size).toBe(0);

		expect(core.ctx.iam.can(guestMcp, 'project:read', { type: 'project', id: 'prj_1' })).toBe(true);
		expect(core.ctx.iam.can(guestMcp, 'deployment:read', { type: 'project', id: 'prj_1' })).toBe(true);
		expect(core.ctx.iam.can(guestMcp, 'project:read', { type: 'project', id: 'prj_2' })).toBe(false);
		expect(core.ctx.iam.can(guestMcp, 'project:read', { type: 'org' })).toBe(false);
		expect(core.ctx.iam.scopeFilter(guestMcp, 'project:read')).toEqual(new Set(['prj_1']));
	});
});
