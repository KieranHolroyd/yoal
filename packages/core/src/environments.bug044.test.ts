import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_FEATURES } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { ValidationError } from './errors.ts';
import type { Core } from './index.ts';

/** Environment hosts are one DNS label: `<project>--<env>` must fit in 63 characters. */
const dir = mkdtempSync(join(tmpdir(), 'yoal-environments-'));
const opened = createDb({ path: ':memory:' });
const clock = Date.parse('2026-12-16T10:00:00Z');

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

const LONG_PROJECT = 'a'.repeat(40);
const FITS_PROJECT = 'b'.repeat(39);

beforeAll(async () => {
	opened.sqlite.run('CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT)');
	opened.sqlite.run("INSERT INTO organization (id, name, slug) VALUES ('org_1', 'Acme', 'acme')");
	await core.projects.create(owner, { name: 'Long', slug: LONG_PROJECT, runtime: 'static', placement: 'edge', productionAccess: 'public', previewAccess: 'platform' });
	await core.projects.create(owner, { name: 'Fits', slug: FITS_PROJECT, runtime: 'static', placement: 'edge', productionAccess: 'public', previewAccess: 'platform' });
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('environment host length', () => {
	test('rejects an environment whose host label would exceed 63 characters', () => {
		const env = 'e'.repeat(30);
		expect(() => core.environments.create(owner, core.projects.requireRow(owner, LONG_PROJECT), { name: 'Long env', slug: env })).toThrow(ValidationError);
	});

	test('accepts an environment whose host label is exactly 63 characters', () => {
		const env = 'e'.repeat(22);
		const view = core.environments.create(owner, core.projects.requireRow(owner, FITS_PROJECT), { name: 'Edge', slug: env });
		expect(view.host).toBe(`${FITS_PROJECT}--${env}.sites.test`);
		expect(view.host.split('.')[0]?.length).toBe(63);
	});
});
