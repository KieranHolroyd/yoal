import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

/** Per-scope site passwords and visitor-session revocation (DESIGN §6.4). */

const dir = mkdtempSync(join(tmpdir(), 'yoal-site-access-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.now();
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
		now: () => clock,
	},
});
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const files = [{ path: 'index.html', content: '<h1>hi</h1>', encoding: 'utf8' as const }];

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

async function project(slug: string, productionAccess: 'public' | 'password' | 'platform', previewAccess: 'public' | 'password' | 'platform', password?: string) {
	await core.projects.create(owner, { name: slug, slug, runtime: 'static', placement: 'edge', productionAccess, previewAccess, ...(password ? { password } : {}) });
	const row = core.projects.requireRow(owner, slug);
	const deployment = await core.uploads.deployInline(owner, row, files, { promote: true });
	return { row: core.projects.requireRow(owner, slug), previewHost: new URL(deployment.previewUrl).hostname };
}


describe('per-scope passwords', () => {
	test('a host whose scope is not in password mode never accepts a password', async () => {
		const { previewHost } = await project('pw-platform-prod', 'platform', 'password', 'preview-pass');
		expect(core.access.passwordAccess(previewHost, 'preview-pass').token).toBeTruthy();
		expect(() => core.access.passwordAccess('pw-platform-prod.sites.test', 'preview-pass')).toThrow(/Incorrect password/);
	});
});
