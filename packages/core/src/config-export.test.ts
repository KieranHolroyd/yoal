import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_FEATURES } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

/** Config export (docs/OPERATIONS.md §13): read-only, secrets by name, skips what it can't read. */
const dir = mkdtempSync(join(tmpdir(), 'yoal-config-export-'));
const opened = createDb({ path: ':memory:' });
const clock = Date.parse('2026-11-09T10:00:00Z');

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '1.2.3',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
		features: { ...DEFAULT_FEATURES },
	},
});

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

const SECRET_VALUES = ['sk_live_super_secret_value', 'project-secret-value-42', 'drain-header-token-xyz', 'staging-password-123'];

beforeAll(async () => {
	opened.sqlite.run('CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT)');
	opened.sqlite.run("INSERT INTO organization (id, name, slug) VALUES ('org_1', 'Acme', 'acme')");
	await core.projects.create(owner, { name: 'Shop web', slug: 'shop-web', runtime: 'static', placement: 'edge', productionAccess: 'public', previewAccess: 'platform' });
	await core.projects.create(owner, { name: 'Shop API', slug: 'shop-api', runtime: 'process', placement: 'auto', productionAccess: 'public', previewAccess: 'platform' });
	const api = core.projects.requireRow(owner, 'shop-api');
	await core.secrets.set(owner, { name: 'STRIPE_KEY', value: 'sk_live_super_secret_value', projectId: null });
	core.workloads.setSpec(owner, api, {
		runtime: 'process',
		command: ['bun', 'run', 'start'],
		port: 3000,
		memoryMb: 256,
		cpus: 1,
		healthPath: '/health',
		socketActivation: false,
		env: { LOG_LEVEL: 'info' },
		secrets: [{ name: 'STRIPE_KEY', delivery: 'env' }],
	});
	core.environments.create(owner, core.projects.requireRow(owner, 'shop-web'), { name: 'Staging', access: 'password', password: 'staging-password-123' });
	await core.secrets.set(owner, { name: 'API_TOKEN', value: 'project-secret-value-42', projectId: api.id });
	core.logDrains.create(owner, { name: 'ops', kind: 'webhook', url: 'https://logs.example.com/in', headers: { Authorization: 'drain-header-token-xyz' } });
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('config export', () => {
	test('never contains a secret value', async () => {
		const text = JSON.stringify(await core.configExport.export(owner));
		for (const value of SECRET_VALUES) expect(text).not.toContain(value);
	});
});
