import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { limits } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import { entriesFromZip } from './artifact.ts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore, objectKeyForRelease, objectKeyForUpload } from './object-store.ts';
import type { Core } from './index.ts';

/** Local store whose reported size can be faked, to exercise the pre-download size check. */
class SizedStore extends LocalObjectStore {
	fakeSize: number | undefined;
	override async size(key: string): Promise<number | null> {
		const real = await super.size(key);
		return real !== null && this.fakeSize !== undefined ? this.fakeSize : real;
	}
}

const dir = mkdtempSync(join(tmpdir(), 'yoal-deploy-'));
const opened = createDb({ path: ':memory:' });
const store = new SizedStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.now();

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
	},
});

const orgA = buildPrincipal({ kind: 'user', userId: 'user_a', orgId: 'org_a', role: 'owner' });
const orgB = buildPrincipal({ kind: 'user', userId: 'user_b', orgId: 'org_b', role: 'owner' });
const file = (path: string, content: string) => ({ path, content, encoding: 'utf8' as const });
const zipOf = (files: Record<string, string>) =>
	zipSync(Object.fromEntries(Object.entries(files).map(([path, text]) => [path, new TextEncoder().encode(text)])));

async function project(principal: typeof orgA, slug: string) {
	await core.projects.create(principal, {
		name: slug,
		slug,
		runtime: 'static',
		placement: 'edge',
		productionAccess: 'public',
		previewAccess: 'platform',
	});
	return core.projects.requireRow(principal, slug);
}

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('release garbage collection', () => {
	test('keeps a content-addressed object another org still uses', async () => {
		const a = await project(orgA, 'shared-a');
		const b = await project(orgB, 'shared-b');
		const files = [file('index.html', '<h1>same bytes</h1>')];
		const deployA = await core.uploads.deployInline(orgA, a, files);
		const deployB = await core.uploads.deployInline(orgB, b, files);
		expect(deployA.release.sha256).toBe(deployB.release.sha256);

		await core.deployments.delete(orgA, core.projects.requireRow(orgA, 'shared-a'), deployA.id);
		await core.deployments.gcReleases('org_a');

		expect(await store.exists(objectKeyForRelease(deployB.release.sha256))).toBe(true);
	});
});

describe('zip limits', () => {
	test('rejects an oversize entry from its declared size, before inflating', () => {
		const bomb = zipSync({ 'big.bin': new Uint8Array(limits.fileBytes + 1) }, { level: 9 });
		expect(bomb.byteLength).toBeLessThan(1024 * 1024);
		expect(() => entriesFromZip(bomb)).toThrow('per-file limit');
	});
});

describe('upload finalize', () => {
	test('refuses an upload created for another project', async () => {
		const first = await project(orgA, 'upload-one');
		const second = await project(orgA, 'upload-two');
		const upload = await core.uploads.create(orgA, first);
		await store.put(objectKeyForUpload(upload.uploadId), zipOf({ 'index.html': 'x' }));
		await expect(core.uploads.finalize(orgA, second, upload.uploadId)).rejects.toThrow('different project');
		// The session is untouched and can still be finalized into its own project.
		const view = await core.uploads.finalize(orgA, first, upload.uploadId);
		expect(view.projectSlug).toBe('upload-one');
	});

	test('concurrent finalize calls for one upload deploy it once', async () => {
		const target = await project(orgA, 'upload-race');
		const upload = await core.uploads.create(orgA, target);
		await store.put(objectKeyForUpload(upload.uploadId), zipOf({ 'index.html': 'race' }));
		const results = await Promise.allSettled([
			core.uploads.finalize(orgA, target, upload.uploadId),
			core.uploads.finalize(orgA, target, upload.uploadId),
		]);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		const loser = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
		expect(loser.reason).toMatchObject({ message: 'This upload is already being finalized.' });
	});

	test('a finalize that finds the PUT missing releases its claim so a retry can deploy', async () => {
		const target = await project(orgA, 'upload-retry');
		const upload = await core.uploads.create(orgA, target);
		await expect(core.uploads.finalize(orgA, target, upload.uploadId)).rejects.toThrow('Nothing has been uploaded');
		await store.put(objectKeyForUpload(upload.uploadId), zipOf({ 'index.html': 'retry' }));
		const view = await core.uploads.finalize(orgA, target, upload.uploadId);
		expect(view.projectSlug).toBe('upload-retry');
	});
});

describe('resource-scoped access', () => {
	test('a project-scoped viewer lists and reads only that project’s deployments', async () => {
		const visible = await project(orgA, 'guest-visible');
		const hidden = await project(orgA, 'guest-hidden');
		const deployment = await core.uploads.deployInline(orgA, visible, [file('index.html', 'visible')]);
		await core.uploads.deployInline(orgA, hidden, [file('index.html', 'hidden')]);
		// A project-scoped viewer binding. Inserted directly so iamVersion stays 0 and the owner
		// principals in the rest of this file keep their legacy org-wide grants.
		opened.sqlite.run(
			`INSERT INTO iam_bindings
			   (id, org_id, principal_type, principal_id, role_id, scope_type, scope_id, created_by, created_at)
			 VALUES ('bind_guest_deployments', 'org_a', 'user', 'user_guest', 'viewer', 'project', ?, 'test', 0)`,
			[visible.id],
		);
		const guest = buildPrincipal({ kind: 'user', userId: 'user_guest', orgId: 'org_a', role: 'viewer' });

		expect(core.deployments.list(guest, visible).map((item) => item.id)).toContain(deployment.id);
		expect(core.deployments.get(guest, visible, deployment.id).id).toBe(deployment.id);
		expect(() => core.deployments.list(guest, hidden)).toThrow(/permission/);
	});
});
