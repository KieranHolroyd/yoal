import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-secrets-'));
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
		desiredAgentVersion: '0.1.0',
	},
});

const key = (...permissions: string[]) =>
	buildPrincipal({ kind: 'apiKey', userId: 'user_1', orgId: 'org_1', role: 'owner', granted: ['secret:read-metadata', ...permissions] });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('secret permissions', () => {
	test('a new name needs secret:create and a new version of a live one secret:update', async () => {
		const createOnly = key('secret:create');
		const updateOnly = key('secret:update');

		await expect(core.secrets.set(updateOnly, { name: 'API_KEY', value: 'one' })).rejects.toMatchObject({ permission: 'secret:create' });
		const first = await core.secrets.set(createOnly, { name: 'API_KEY', value: 'one' });
		expect(first.version).toBe(1);

		await expect(core.secrets.set(createOnly, { name: 'API_KEY', value: 'two' })).rejects.toMatchObject({ permission: 'secret:update' });
		expect(core.secrets.getValue('org_1', 'API_KEY')?.value).toBe('one');
		const second = await core.secrets.set(updateOnly, { name: 'API_KEY', value: 'two' });
		expect(second.version).toBe(2);
		expect(core.secrets.getValue('org_1', 'API_KEY')?.value).toBe('two');

		const actions = core.audit
			.list({ orgId: 'org_1' })
			.filter((entry) => entry.resource === 'secret')
			.map((entry) => entry.action);
		expect(actions).toContain('secret.create');
		expect(actions).toContain('secret.update');
	});
});

describe('secret version numbers (bug #42)', () => {
	test('a deleted newest version keeps its number, so the next set gets a fresh one', async () => {
		const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
		await core.secrets.set(owner, { name: 'REUSED_KEY', value: 'v1' });
		await core.secrets.set(owner, { name: 'REUSED_KEY', value: 'v2' });
		const third = await core.secrets.set(owner, { name: 'REUSED_KEY', value: 'v3' });
		expect(third.version).toBe(3);
		await core.secrets.delete(owner, third.id);

		const fourth = await core.secrets.set(owner, { name: 'REUSED_KEY', value: 'v4' });
		expect(fourth.version).toBe(4);
		expect(core.secrets.getValue('org_1', 'REUSED_KEY')?.value).toBe('v4');
	});
});

describe('secret listing by scope (D333)', () => {
	test('projectId lists one project\'s own secrets and null the organisation\'s', async () => {
		const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
		const project = await core.projects.create(owner, {
			name: 'Scoped',
			slug: 'scoped',
			runtime: 'process',
			placement: 'auto',
			productionAccess: 'public',
			previewAccess: 'platform',
		});
		await core.secrets.set(owner, { name: 'PROJECT_ONLY', value: 'p', projectId: project.id });
		await core.secrets.set(owner, { name: 'ORG_WIDE', value: 'o' });

		const projectNames = core.secrets.list(owner, { projectId: project.id }).map((secret) => secret.name);
		expect(projectNames).toEqual(['PROJECT_ONLY']);
		const orgNames = core.secrets.list(owner, { projectId: null }).map((secret) => secret.name);
		expect(orgNames).toContain('ORG_WIDE');
		expect(orgNames).not.toContain('PROJECT_ONLY');
	});
});

describe('secret listing scope (I2, D482)', () => {
	// The guest lives in its own org: in a bare core (no Better Auth member rows) a project binding
	// is the guest's only grant.
	const owner = buildPrincipal({ kind: 'user', userId: 'user_o', orgId: 'org_s', role: 'owner' });
	const guest = buildPrincipal({ kind: 'user', userId: 'user_guest', orgId: 'org_s', role: 'guest' });

	async function project(slug: string): Promise<string> {
		await core.projects.create(owner, {
			name: slug,
			slug,
			runtime: 'static',
			placement: 'edge',
			productionAccess: 'public',
			previewAccess: 'platform',
		});
		return core.projects.requireRow(owner, slug).id;
	}

	test('a project-only member sees their own projects’ secrets in an org-wide listing', async () => {
		const mine = await project('mine');
		const other = await project('other');
		await core.secrets.set(owner, { name: 'SHARED', value: 'org' });
		await core.secrets.set(owner, { name: 'MINE', value: 'a', projectId: mine });
		await core.secrets.set(owner, { name: 'OTHER', value: 'b', projectId: other });
		// Before the org has bindings the owner resolves through the legacy role grant (no member rows
		// in a bare core), so read the owner's view first.
		expect(core.secrets.list(owner).map((secret) => secret.name).sort()).toEqual(['MINE', 'OTHER', 'SHARED']);
		core.ctx.iam.grantGuestProject({ orgId: 'org_s', userId: 'user_guest', projectId: mine, roleId: 'viewer', createdBy: 'user_o' });

		expect(core.secrets.list(guest).map((secret) => secret.name)).toEqual(['MINE']);
		expect(core.secrets.list(guest, { projectId: mine }).map((secret) => secret.name)).toEqual(['MINE']);
		expect(() => core.secrets.list(guest, { projectId: other })).toThrow();
		expect(() => core.secrets.list(guest, { projectId: null })).toThrow();
	});

	test('with no project access at all, the org-wide listing is still a 403', () => {
		const stranger = buildPrincipal({ kind: 'user', userId: 'user_x', orgId: 'org_s', role: 'guest' });
		expect(() => core.secrets.list(stranger)).toThrow(/secret:read-metadata/);
	});
});
