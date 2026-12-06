import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

/**
 * Backups record the target they were written to (0053). Restore, retention, purge and delete use
 * the record, so adding a target or switching the default never strands an existing backup.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-backup-locations-'));
const opened = createDb({ path: ':memory:' });
const platformStore = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.parse('2026-11-04T10:00:00Z');

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: platformStore,
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
	},
});

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

let nodeId = '';

/** Queue a backup, have the "node" upload it through the presigned task and report ok. */
async function takeBackup(name: string, body: string): Promise<{ id: string; objectKey: string; url: string }> {
	const backup = core.databases.createBackup(owner, name);
	const task = (await core.databases.backupTasksForNode(nodeId)).find((row) => row.id === backup.id)!;
	await storeForUrl(task.url).put(task.objectKey, new TextEncoder().encode(body));
	core.databases.applyBackupResults(nodeId, [
		{ taskId: backup.id, action: 'backup', databaseId: task.databaseId, backupId: null, status: 'ok', sizeBytes: body.length },
	]);
	clock += 60_000;
	return { id: backup.id, objectKey: task.objectKey, url: task.url };
}

/** The store a presigned URL points at: a target route or the platform object store. */
function storeForUrl(url: string): LocalObjectStore {
	const match = /\/api\/backup-targets\/([^/]+)\/objects\//.exec(new URL(url).pathname);
	if (!match) return platformStore;
	return core.backupTargets.localStore(decodeURIComponent(match[1]!))!.store;
}

async function restoreTaskUrl(name: string, backupId: string, as: string): Promise<string> {
	const restored = core.databases.restoreBackup(owner, name, backupId, { name: as });
	const task = (await core.databases.backupTasksForNode(nodeId)).find((row) => row.id === `restore:${restored.id}`)!;
	core.databases.applyBackupResults(nodeId, [
		{ taskId: task.id, action: 'restore', databaseId: restored.id, backupId, status: 'ok' },
	]);
	return task.url;
}

describe('backups remember the target they were written to', () => {
	const pathA = join(dir, 'target-a');
	const pathB = join(dir, 'target-b');
	const ids = { platform: '', a: '', b: '' };
	type Taken = { id: string; objectKey: string; url: string };
	const none: Taken = { id: '', objectKey: '', url: '' };
	const backups: Record<'store' | 'platform' | 'a' | 'b' | 'b2', Taken> = {
		store: none,
		platform: none,
		a: none,
		b: none,
		b2: none,
	};

	test('the platform default, then an org target: each backup records its own target', async () => {
		nodeId = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'edge').token, name: 'edge' }).nodeId;
		core.databases.create(owner, { name: 'orders', memoryMb: 128 });

		// No target yet: the platform object store.
		backups.store = await takeBackup('orders', 'dump-on-platform-store');
		expect(backups.store.url).toContain('/api/objects/');

		// A platform default target applies to every org without one.
		ids.platform = core.backupTargets.create(owner, { name: 'platform', kind: 'local', path: pathB }, { platform: true }).target.id;
		backups.platform = await takeBackup('orders', 'dump-on-platform-target');
		expect(backups.platform.url).toContain(`/api/backup-targets/${ids.platform}/objects/`);

		// The org's own target now wins; the default has switched.
		ids.a = core.backupTargets.create(owner, { name: 'org-a', kind: 'local', path: pathA }).target.id;
		backups.a = await takeBackup('orders', 'dump-on-org-a');
		expect(backups.a.url).toContain(`/api/backup-targets/${ids.a}/objects/`);

		const listed = new Map(core.databases.listBackups(owner, 'orders').map((row) => [row.id, row.target]));
		expect(listed.get(backups.store.id)).toMatchObject({ id: null, kind: 'platform', available: true });
		expect(listed.get(backups.platform.id)).toMatchObject({
			id: ids.platform,
			name: 'platform',
			kind: 'local',
			location: `file://${join(pathB, backups.platform.objectKey)}`,
			available: true,
		});
		expect(listed.get(backups.a.id)).toMatchObject({ id: ids.a, name: 'org-a', available: true });
	});

	test('a restore reads from the recorded target after the default changed', async () => {
		const fromStore = await restoreTaskUrl('orders', backups.store.id, 'orders-r1');
		expect(fromStore).toContain('/api/objects/');
		expect(new TextDecoder().decode(await storeForUrl(fromStore).get(backups.store.objectKey))).toBe('dump-on-platform-store');

		const fromPlatform = await restoreTaskUrl('orders', backups.platform.id, 'orders-r2');
		expect(fromPlatform).toContain(`/api/backup-targets/${ids.platform}/objects/`);
		expect(readFileSync(join(pathB, backups.platform.objectKey), 'utf8')).toBe('dump-on-platform-target');

		const fromA = await restoreTaskUrl('orders', backups.a.id, 'orders-r3');
		expect(fromA).toContain(`/api/backup-targets/${ids.a}/objects/`);
		for (const name of ['orders-r1', 'orders-r2', 'orders-r3']) core.databases.delete(owner, name);
	});
});
