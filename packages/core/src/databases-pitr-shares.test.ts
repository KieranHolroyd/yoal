import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import {
	DEFAULT_FEATURES,
	PITR_SHARE_REPOS_CAPABILITY,
	databasePitrActivationSchema,
	databasePitrAnyActivationSchema,
} from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

/**
 * D292: a PITR repository in a folder on a network share. It reaches a node only when the node's
 * agent declares `pitr-share-repos` and the share is mounted there, its activation has no `repo`
 * (so an older agent fails closed), and the database's desired state names the share only while
 * the node reports it mounted.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-pitr-shares-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

function makeCore() {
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
			features: { ...DEFAULT_FEATURES, PITR: true },
		},
	});
	const joined = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'edge').token, name: 'edge' });
	const capabilities = (list: string[]) =>
		opened.sqlite.run('UPDATE nodes SET capabilities_json = ? WHERE id = ?', [JSON.stringify(list), joined.nodeId]);
	core.shares.create(owner, {
		name: 'storagebox',
		protocol: 'smb',
		server: 'u1.your-storagebox.de',
		exportPath: '/u1',
		readOnly: false,
		encrypt: true,
		credentials: { username: 'u1', password: 'hunter2' },
	});
	core.backupTargets.create(owner, { name: 'offsite', kind: 'share', share: 'storagebox', pathPrefix: 'yoal/backups' }, { platform: true });
	return { core, joined, capabilities, close: () => opened.sqlite.close() };
}

describe('PITR on a network share (D292)', () => {
	test('needs an agent that understands share repositories, then the share mounted on the node', () => {
		const { core, joined, capabilities, close } = makeCore();
		core.databases.create(owner, { name: 'main-db', version: '18' });
		capabilities(['share-mounts']);
		expect(() => core.databases.setPitrPolicy(owner, 'main-db', { enabled: true, target: 'offsite' })).toThrow(
			`"${PITR_SHARE_REPOS_CAPABILITY}"; update edge first`,
		);
		capabilities(['share-mounts', PITR_SHARE_REPOS_CAPABILITY]);
		expect(() => core.databases.setPitrPolicy(owner, 'main-db', { enabled: true, target: 'offsite' })).toThrow(
			'"storagebox", which is not mounted on edge',
		);
		const share = core.shares.mount(owner, 'storagebox', { node: 'edge' });
		core.shares.applyNodeReport(joined.nodeId, [{ id: share.mounts[0]!.id, mounted: true, error: null }], []);
		const status = core.databases.setPitrPolicy(owner, 'main-db', { enabled: true, target: 'offsite' });
		expect(status.repo.share).toEqual({ name: 'storagebox', protocol: 'smb', pathPrefix: 'yoal/backups/pitr' });
		expect(JSON.stringify(status)).not.toContain('hunter2');
		close();
	});

	test('the share reaches desired state only while mounted, and the activation fails closed on old agents', async () => {
		const { core, joined, capabilities, close } = makeCore();
		capabilities(['share-mounts', PITR_SHARE_REPOS_CAPABILITY]);
		const database = core.databases.create(owner, { name: 'main-db', version: '18' });
		const mountId = core.shares.mount(owner, 'storagebox', { node: 'edge' }).mounts[0]!.id;
		core.shares.applyNodeReport(joined.nodeId, [{ id: mountId, mounted: true, error: null }], []);
		core.databases.setPitrPolicy(owner, 'main-db', { enabled: true, target: 'offsite' });

		const mounted = await core.nodes.desiredState(joined.token);
		const workload = mounted.workloads.find((item) => item.id === database.id)!;
		expect(workload.database?.pitr?.repoShare).toEqual({ name: 'storagebox', protocol: 'smb', pathPrefix: 'yoal/backups/pitr' });

		const task = mounted.databasePitrTasks[0]!;
		const activation = JSON.parse(JSON.stringify(core.databases.pitrActivation(joined.nodeId, task.id))) as Record<string, unknown>;
		expect('repo' in activation).toBe(false);
		expect(activation.share).toEqual({ name: 'storagebox', protocol: 'smb', pathPrefix: 'yoal/backups/pitr' });
		expect(databasePitrActivationSchema.safeParse(activation).success).toBe(false);
		expect(databasePitrAnyActivationSchema.parse(activation)).toMatchObject({ share: { name: 'storagebox' } });

		// The share drops: the database re-renders without it (archiving fails closed) and the
		// activation explains why.
		core.shares.applyNodeReport(joined.nodeId, [{ id: mountId, mounted: false, error: 'host is down' }], []);
		const dropped = await core.nodes.desiredState(joined.token);
		const again = dropped.workloads.find((item) => item.id === database.id)!;
		expect(again.database?.pitr?.repoShare).toBeUndefined();
		expect(again.activationVersion).not.toBe(workload.activationVersion);
		expect(() => core.databases.pitrActivation(joined.nodeId, task.id)).toThrow('not mounted on edge');

		// A downgraded agent never receives the share in desired state, which its helper would refuse.
		core.shares.applyNodeReport(joined.nodeId, [{ id: mountId, mounted: true, error: null }], []);
		capabilities(['share-mounts']);
		const downgraded = await core.nodes.desiredState(joined.token);
		expect(downgraded.workloads.find((item) => item.id === database.id)!.database?.pitr?.repoShare).toBeUndefined();
		close();
	});

	test('the share and its target cannot be removed while PITR keeps a repository there', () => {
		const { core, joined, capabilities, close } = makeCore();
		capabilities(['share-mounts', PITR_SHARE_REPOS_CAPABILITY]);
		core.databases.create(owner, { name: 'main-db', version: '18' });
		const mountId = core.shares.mount(owner, 'storagebox', { node: 'edge' }).mounts[0]!.id;
		core.shares.applyNodeReport(joined.nodeId, [{ id: mountId, mounted: true, error: null }], []);
		core.databases.setPitrPolicy(owner, 'main-db', { enabled: true, target: 'offsite' });
		const target = core.backupTargets.list(owner).find((item) => item.name === 'offsite')!;
		expect(() => core.backupTargets.delete(owner, target.id, { force: true })).toThrow('Point-in-time recovery for "main-db"');
		expect(() => core.shares.update(owner, 'storagebox', { readOnly: true })).toThrow();
		close();
	});
});
