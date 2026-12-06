import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Principal } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-platform-iam-'));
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

type PrincipalOptions = Partial<Parameters<typeof buildPrincipal>[0]> & {
	credential?: Principal['credential'];
};

function principal(overrides: PrincipalOptions = {}): Principal {
	const { credential, ...rest } = overrides;
	const built = buildPrincipal({
		kind: 'user',
		userId: 'user_admin',
		orgId: 'org_1',
		role: 'owner',
		platformAdmin: true,
		...rest,
	});
	return credential ? { ...built, credential } : built;
}

function addUser(userId: string, role: string): void {
	opened.sqlite.run('INSERT INTO user (id, role) VALUES (?, ?)', [userId, role]);
}


beforeEach(() => {
	now = Date.parse('2026-11-08T12:00:00Z');
	opened.sqlite.exec(`
		CREATE TABLE IF NOT EXISTS user (id TEXT PRIMARY KEY, role TEXT);
		DELETE FROM iam_bindings;
		DELETE FROM iam_group_members;
		DELETE FROM iam_groups;
		DELETE FROM iam_roles;
		DELETE FROM iam_guardrails;
		DELETE FROM iam_state;
		DELETE FROM user;
	`);
	core = open();
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('platform roles', () => {
	test('a platform binding never confers an org permission', () => {
		const admin = principal({ credential: 'session' });
		core.ctx.platformIam.bind(admin, { userId: 'user_op', roleId: 'platform-operator' });
		const operator = principal({ userId: 'user_op', role: 'viewer', platformAdmin: false });

		// `can` only exposes the platform permissions; there is no org fallback in the engine.
		expect(core.ctx.platformIam.can(operator, 'project:read')).toBe(false);
		expect(core.ctx.platformIam.can(operator, 'iam:manage-owners')).toBe(false);
	});
});

describe('D129 session-only condition', () => {
	test('a seeded platform-admin binding works from a session and denies an API key', () => {
		addUser('user_admin', 'admin');
		core.ctx.platformIam.sync('user_admin');

		const session = principal({ credential: 'session' });
		expect(core.ctx.platformIam.can(session, 'platform:nodes')).toBe(true);
		expect(core.ctx.platformIam.canAdminister(session)).toBe(true);

		const apiKey = principal({ kind: 'apiKey', credential: 'apiKey' });
		expect(core.ctx.platformIam.can(apiKey, 'platform:nodes')).toBe(false);
		expect(core.ctx.platformIam.can(apiKey, 'platform:read')).toBe(false);
		expect(core.ctx.platformIam.canAdminister(apiKey)).toBe(false);
	});
});

describe('writes', () => {
	test('an operator cannot grant platform roles', () => {
		const admin = principal({ credential: 'session' });
		core.ctx.platformIam.bind(admin, { userId: 'user_op', roleId: 'platform-operator' });
		const operator = principal({ userId: 'user_op', role: 'viewer', platformAdmin: false });

		expect(() =>
			core.ctx.platformIam.bind(operator, { userId: 'user_view', roleId: 'platform-viewer' }),
		).toThrow(/platform:admin/);
	});
});





