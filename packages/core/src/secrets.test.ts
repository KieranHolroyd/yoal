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

describe('secret listing by scope (D333)', () => {
	test('projectId lists one project\'s own secrets and null the organisation\'s', async () => {
		const owner = buildPrincipal({ kind: 'session', userId: 'user_1', orgId: 'org_1', role: 'owner' });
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
