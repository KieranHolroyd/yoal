import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { Permission, Principal, Restriction } from '@yoal/contracts';
import { createCore, type Core } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import { buildPrincipal } from '../orgs.ts';

// D541: a credential's limits hold on every path, not only where a check names one resource.

const dir = mkdtempSync(join(tmpdir(), 'yoal-key-limits-'));
const opened = createDb({ path: ':memory:' });
let core: Core;
let ids: Record<'web' | 'other', string>;
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
/** An owner's key, with the limits the control plane reads from its row. */
const key = (restriction?: Restriction, extra: Partial<Principal> = {}): Principal => ({
	...buildPrincipal({ kind: 'apiKey', userId: 'user_1', orgId: 'org_1', role: 'owner', granted: restriction?.permissions }),
	...(restriction ? { restriction } : {}),
	...extra,
});

beforeAll(async () => {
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
	const make = async (slug: string) => (await core.projects.create(owner, { slug, name: slug, kind: 'static' } as never)).id;
	ids = { web: await make('web'), other: await make('other') };
});
afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('a key limited to one project', () => {
	const limited = () => key({ resources: [`project:${ids.web}`] });
	const can = (permission: Permission, resource: Parameters<Core['iam']['can']>[2]) => core.iam.can(limited(), permission, resource);

	test('reaches that project and what is inside it, and no other', () => {
		expect(can('project:read', { type: 'project', id: ids.web })).toBe(true);
		expect(can('build:read', { type: 'build', id: 'b1', projectId: ids.web })).toBe(true);
		expect(can('project:read', { type: 'project', id: ids.other })).toBe(false);
		expect(can('build:read', { type: 'build', id: 'b2', projectId: ids.other })).toBe(false);
		expect(can('project:create', { type: 'org' })).toBe(false);
	});

	test('sees only that project in lists', () => {
		expect(core.projects.list(limited()).map((project) => project.slug)).toEqual(['web']);
		expect(core.projects.list(key({ resources: ['project:*'] })).length).toBe(2);
		expect(core.projects.list(key({ resources: ['database:db_1'] }))).toEqual([]);
		expect(core.projects.list(key()).length).toBe(2);
	});

	test('gets nothing that covers the organisation', () => {
		const refused: Array<() => unknown> = [
			() => core.serviceAccounts.list(limited()),
			() => core.serviceAccounts.create(limited(), { name: 'way-out' }),
			() => core.iam.bind(limited(), { principalType: 'user', principalId: 'user_2', roleId: 'admin', scope: { type: 'org' } }),
			() => core.ctx.accessKeys.create(limited(), { name: 'way-out' }),
			() => core.ctx.accessKeys.list(limited()),
			() => core.ctx.operations.list(limited()),
		];
		for (const attempt of refused) expect(attempt).toThrow();
	});
});

describe('a permission limit', () => {
	test('holds for a service account, whose access is all bindings', () => {
		const account = core.serviceAccounts.create(owner, { name: 'ci-reader' });
		core.iam.bind(owner, { principalType: 'serviceAccount', principalId: account.id, roleId: 'deployer', scope: { type: 'org' } });
		const reader: Principal = {
			kind: 'serviceAccount', userId: account.id, orgId: 'org_1', role: 'viewer', credential: 'apiKey',
			permissions: new Set<Permission>(['project:read']), restriction: { permissions: ['project:read'] },
		};
		expect(core.iam.can(reader, 'project:read', { type: 'org' })).toBe(true);
		expect(core.iam.can(reader, 'project:create', { type: 'org' })).toBe(false);
		expect(core.projects.list({ ...reader, restriction: { permissions: ['database:read'] } })).toEqual([]);
	});

	test('cannot be shed by making another key', () => {
		const { accessKey } = core.ctx.accessKeys.create(owner, { name: 'maker', permissions: ['accessKey:create', 'project:read'] });
		const maker = key({ permissions: ['accessKey:create', 'project:read'] }, { keyId: accessKey.id });
		expect(core.ctx.accessKeys.create(maker, { name: 'child' }).accessKey.permissions).toEqual(['accessKey:create', 'project:read']);
		expect(core.ctx.accessKeys.create(maker, { name: 'less', permissions: ['project:read'] }).accessKey.permissions).toEqual(['project:read']);
		expect(() => core.ctx.accessKeys.create(maker, { name: 'more', permissions: ['project:delete'] })).toThrow();
		// Nothing to keep: a key without a limit makes one without a limit, as before.
		const { accessKey: free } = core.ctx.accessKeys.create(owner, { name: 'free' });
		expect(core.ctx.accessKeys.create(key(undefined, { keyId: free.id }), { name: 'free child' }).accessKey.permissions).toBeNull();
	});
});
