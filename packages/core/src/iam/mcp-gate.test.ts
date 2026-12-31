import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { allPermissions, mcpConfirmedWrites, permissionCatalog, type Permission, type Principal } from '@yoal/contracts';
import { createCore, type Core } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import { buildPrincipal } from '../orgs.ts';
import { mcpKeyPrincipal } from './mcp-gate.ts';

// An API key on /mcp (D540): the key's own ceiling, minus what an agent may never hold.

const OPEN = { mcpGrants: 'allow', mcpGrantsChangedAt: null } as const;
const dir = mkdtempSync(join(tmpdir(), 'yoal-mcp-gate-'));
const opened = createDb({ path: ':memory:' });
let core: Core;
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
const project = (id: string) => ({ type: 'project', id }) as const;

beforeAll(() => {
	core = createCore({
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
		},
	});
});
afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

/** A key as the control plane sees it once it is verified. */
function keyOf(input: { permissions?: Permission[]; resources?: string[] }): { principal: Principal; grant: NonNullable<ReturnType<Core['ctx']['accessKeys']['grant']>> } {
	const { key } = core.ctx.accessKeys.create(owner, { name: 'agent', ...input });
	const verified = core.ctx.accessKeys.verify(key)!;
	return {
		principal: buildPrincipal({ kind: 'apiKey', userId: 'user_1', orgId: 'org_1', role: 'owner', granted: verified.permissions, keyId: verified.keyId }),
		grant: core.ctx.accessKeys.grant(verified.keyId)!,
	};
}

describe('an API key over MCP', () => {
	test('acts as an MCP caller, with only what the catalog allows both MCP and tokens', () => {
		const { principal, grant } = keyOf({});
		const agent = mcpKeyPrincipal(principal, OPEN, grant)!;
		expect(agent).toMatchObject({ kind: 'mcp', credential: 'apiKey', keyId: principal.keyId });
		for (const permission of allPermissions)
			expect({ permission, held: agent.permissions.has(permission) }).toEqual({
				permission,
				held: permissionCatalog[permission].mcp && permissionCatalog[permission].tokens === 'allow',
			});
		for (const permission of [...mcpConfirmedWrites, 'database:credentials', 'email:credentials', 'apiKey:create', 'org:delete'] as Permission[]) {
			expect(agent.permissions.has(permission)).toBe(false);
			expect(core.ctx.iam.can(agent, permission, { type: 'org' })).toBe(false);
		}
		expect(core.ctx.iam.can(agent, 'email:inbox', { type: 'org' })).toBe(true);
	});

	test("keeps the key's own permissions and resources, checked by the engine", () => {
		const { principal, grant } = keyOf({ permissions: ['project:read', 'email:inbox'], resources: ['project:prj_1'] });
		const agent = mcpKeyPrincipal(principal, OPEN, grant)!;
		expect([...agent.permissions].sort()).toEqual(['email:inbox', 'project:read']);
		expect(core.ctx.iam.can(agent, 'project:read', project('prj_1'))).toBe(true);
		expect(core.ctx.iam.can(agent, 'project:read', project('prj_2'))).toBe(false);
		expect(core.ctx.iam.can(agent, 'project:update', project('prj_1'))).toBe(false);
	});

	test("never reads the platform, however much its owner may", () => {
		opened.sqlite.run(
			`INSERT INTO iam_bindings (id, org_id, principal_type, principal_id, role_id, scope_type, created_by, created_at)
			 VALUES ('ib_platform', NULL, 'user', 'user_1', 'platform-admin', 'platform', 'system', 0)`,
		);
		try {
			const { principal, grant } = keyOf({ permissions: ['project:read'] });
			const key: Principal = { ...principal, platformAdmin: true };
			expect(core.ctx.platformIam.allows({ ...key, kind: 'user', credential: 'session' }, 'platform:read')).toBe(true);
			const agent = mcpKeyPrincipal(key, OPEN, grant)!;
			expect(agent.platformAdmin).toBe(false);
			for (const permission of ['platform:read', 'platform:maintenance', 'platform:nodes']) expect(core.ctx.platformIam.allows(agent, permission)).toBe(false);
			expect(() => core.nodes.list(agent)).toThrow();
		} finally {
			opened.sqlite.run("DELETE FROM iam_bindings WHERE id = 'ib_platform'");
		}
	});

	test('a service account stays one, held to its key', () => {
		const account = core.serviceAccounts.create(owner, { name: 'agent' });
		core.iam.bind(owner, { principalType: 'serviceAccount', principalId: account.id, roleId: 'deployer', scope: { type: 'org' } });
		const { key } = core.ctx.accessKeys.create(owner, { principalType: 'serviceAccount', principalId: account.id, name: 'ro', permissions: ['project:read'], expiresInSeconds: 3600 });
		const verified = core.ctx.accessKeys.verify(key)!;
		const shell: Principal = { kind: 'serviceAccount', userId: account.id, orgId: 'org_1', role: 'viewer', permissions: new Set() };
		const bound = { ...shell, permissions: new Set(core.ctx.iam.compiledFor(shell).index.keys()), keyId: verified.keyId };
		const agent = mcpKeyPrincipal(bound, OPEN, core.ctx.accessKeys.grant(verified.keyId)!)!;
		expect(agent.kind).toBe('serviceAccount');
		expect(core.ctx.iam.can(agent, 'project:read', { type: 'org' })).toBe(true);
		expect(core.ctx.iam.can(agent, 'project:create', { type: 'org' })).toBe(false);
	});

	test("follows the organisation's MCP policy (D487)", () => {
		const { principal, grant } = keyOf({});
		const readOnly = mcpKeyPrincipal(principal, { mcpGrants: 'read-only', mcpGrantsChangedAt: 1 }, grant)!;
		expect(readOnly.permissions.has('email:read')).toBe(true);
		for (const permission of ['email:inbox', 'project:update'] as const) expect(readOnly.permissions.has(permission)).toBe(false);
		const blockedAt = (mcpGrantsChangedAt: number) => mcpKeyPrincipal(principal, { mcpGrants: 'block', mcpGrantsChangedAt }, grant);
		expect(blockedAt(grant.createdAt! - 1)).toBeUndefined();
		expect(blockedAt(grant.createdAt! + 1)).toBeDefined();
	});

	test('an unknown key has no grant', () => {
		expect(core.ctx.accessKeys.grant('ak_missing')).toBeUndefined();
	});
});
