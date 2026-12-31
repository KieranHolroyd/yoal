import { afterAll, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { LocalObjectStore, buildPrincipal, createCore, type Core } from '@yoal/core';

/** What a key is limited to must reach the engine over REST (D541). */

const dir = mkdtempSync(join(tmpdir(), 'yoal-key-principal-'));
const opened = createDb({ path: ':memory:' });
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
		desiredAgentVersion: '0.1.0'
	}
});

mock.module('./core', () => ({ core }));
mock.module('./db', () => ({ sqlite: opened.sqlite, db: opened.db }));
mock.module('./auth', () => ({ auth: { api: {} } }));
mock.module('./config', () => ({ openSignup: false, platformOrigin: 'https://control.test' }));
mock.module('./org-membership', () => ({ membershipRoleIn: () => 'owner' }));
mock.module('./step-up', () => ({ verificationFromSession: () => undefined }));

const { principalFromRequest } = await import('./principal');
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
// A member's real binding; without one, the first role anybody is given ends the legacy fallback.
core.iam.bind(owner, { principalType: 'user', principalId: 'user_1', roleId: 'owner', scope: { type: 'org' } });
const use = async (key: string) => (await principalFromRequest(new Request('https://control.test/api/v1/projects', { headers: { authorization: `Bearer ${key}` } })))!;

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('a key over REST', () => {
	test('a resource limit holds', async () => {
		const principal = await use(core.ctx.accessKeys.create(owner, { name: 'one', resources: ['project:prj_1'] }).key);
		expect(core.iam.can(principal, 'project:read', { type: 'project', id: 'prj_1' })).toBe(true);
		expect(core.iam.can(principal, 'project:read', { type: 'project', id: 'prj_2' })).toBe(false);
		expect(core.iam.can(principal, 'project:create', { type: 'org' })).toBe(false);
		expect(principal.platformAdmin).toBe(false);
	});

	test("a service account key's permission limit holds", async () => {
		const account = core.serviceAccounts.create(owner, { name: 'ci-robot' });
		core.iam.bind(owner, { principalType: 'serviceAccount', principalId: account.id, roleId: 'deployer', scope: { type: 'org' } });
		const make = (permissions?: string[]) => use(core.ctx.accessKeys.create(owner, { principalType: 'serviceAccount', principalId: account.id, name: 'k', permissions, expiresInSeconds: 3600 }).key);
		const reader = await make(['project:read']);
		expect(core.iam.can(reader, 'project:read', { type: 'org' })).toBe(true);
		expect(core.iam.can(reader, 'project:create', { type: 'org' })).toBe(false);
		expect(core.iam.can(await make(), 'project:create', { type: 'org' })).toBe(true);
	});

	test('a key without limits is not limited', async () => {
		const principal = await use(core.ctx.accessKeys.create(owner, { name: 'all' }).key);
		expect(principal.restriction).toBeUndefined();
		expect(core.iam.can(principal, 'project:create', { type: 'org' })).toBe(true);
	});
});
