import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, databasePitrActivationSchema } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

/**
 * D255: a backup target per service and per resource. Resolution is request → resource → org
 * service default → org every-service default → org oldest → the same at platform level → the
 * platform object store; PITR never uses "oldest" and skips targets it cannot use.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-backup-choices-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-11-27T10:00:00Z');
const GIB = 1024 * 1024 * 1024;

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
		features: { ...DEFAULT_FEATURES, PITR: true, APP_VOLUMES: true, BACKUPS_RESTORE: true },
	},
});

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const member = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_2', role: 'owner' });
const s3 = (name: string, extra: Record<string, unknown> = {}) => ({
	name,
	kind: 's3' as const,
	endpoint: 'https://s3.example.test',
	bucket: 'yoal-backups',
	region: 'eu-west-1',
	pathPrefix: `yoal/${name}`,
	accessKeyId: `key-${name}`,
	secretAccessKey: `secret-${name}-0123456789`,
	...extra,
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

const ids = { nas: '', offsite: '', locked: '', platform: '', second: '', spare: '' };
const stats = {
	cpuPercent: 5,
	memoryBytes: GIB,
	memoryTotalBytes: 8 * GIB,
	diskUsedBytes: 10 * GIB,
	diskTotalBytes: 100 * GIB,
	diskFreeBytes: 90 * GIB,
	uptimeSeconds: 100,
	load1: 0.1,
	certs: [],
};
let node = { token: '', nodeId: '' };

describe('backup target choices (D255)', () => {
	test('setup: one online node', () => {
		node = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'edge').token, name: 'edge' });
		core.nodes.heartbeat(node.token, {
			nodeId: node.nodeId,
			agentVersion: '0.1.0',
			actualStateVersion: 1,
			status: 'online',
			caddyOk: true,
			capabilities: ['app-volumes'],
			stats,
			releases: [],
		});
	});

	test('with no defaults, every service follows the oldest-target rule (PITR the yoal.env repository)', () => {
		ids.nas = core.backupTargets.create(owner, { name: 'nas', kind: 'local', path: join(dir, 'nas') }).target.id;
		ids.offsite = core.backupTargets.create(owner, s3('offsite')).target.id;
		ids.locked = core.backupTargets.create(owner, s3('locked', { writeOnly: true })).target.id;
		const view = core.backupTargets.locations(owner);
		expect(view.defaults).toEqual([]);
		expect(view.effective).toEqual([
			{ service: 'databases', targetId: ids.nas, targetName: 'nas', kind: 'local', source: 'org' },
			{ service: 'pitr', targetId: null, targetName: 'yoal.env PITR repository', kind: 'platform', source: 'local' },
			{ service: 'app-volumes', targetId: ids.nas, targetName: 'nas', kind: 'local', source: 'org' },
			{ service: 'kubernetes', targetId: ids.nas, targetName: 'nas', kind: 'local', source: 'org' },
		]);
	});

	test('an every-service default beats the oldest target, and a service default beats both', () => {
		core.backupTargets.setDefault(owner, { service: 'all', target: 'offsite' });
		core.backupTargets.setDefault(owner, { service: 'kubernetes', target: ids.nas });
		const effective = Object.fromEntries(core.backupTargets.locations(owner).effective.map((row) => [row.service, row]));
		expect(effective.databases).toMatchObject({ targetName: 'offsite', source: 'org-default' });
		// "all" reaches PITR too when the target can hold a repository.
		expect(effective.pitr).toMatchObject({ targetName: 'offsite', source: 'org-default' });
		expect(effective.kubernetes).toMatchObject({ targetName: 'nas', source: 'org-service' });
		// An every-service default PITR cannot use is skipped for PITR only.
		core.backupTargets.setDefault(owner, { service: 'all', target: 'locked' });
		const again = Object.fromEntries(core.backupTargets.locations(owner).effective.map((row) => [row.service, row]));
		expect(again.databases).toMatchObject({ targetName: 'locked', source: 'org-default' });
		expect(again.pitr).toMatchObject({ targetId: null, source: 'local' });
		core.backupTargets.setDefault(owner, { service: 'all', target: 'offsite' });
	});

	test('a PITR default must be an object store that can delete', () => {
		expect(() => core.backupTargets.setDefault(owner, { service: 'pitr', target: 'nas' })).toThrow(/local directory/);
		expect(() => core.backupTargets.setDefault(owner, { service: 'pitr', target: 'locked' })).toThrow(/write-only/);
		expect(() => core.backupTargets.setDefault(owner, { service: 'databases', target: 'nope' })).toThrow(/Backup target "nope"/);
	});

	test('platform defaults: platform targets only, platform admins only, and an org default wins', () => {
		ids.platform = core.backupTargets.create(owner, { name: 'fleet', kind: 'local', path: join(dir, 'fleet') }, { platform: true }).target.id;
		expect(() => core.backupTargets.setDefault(owner, { service: 'all', target: 'nas', platform: true })).toThrow(/platform target/);
		expect(() => core.backupTargets.setDefault(member, { service: 'all', target: 'fleet', platform: true })).toThrow(/platform admin/);
		core.backupTargets.setDefault(owner, { service: 'databases', target: 'fleet', platform: true });
		// org_2 has no targets of its own: the platform database default applies there.
		expect(core.backupTargets.choiceFor('org_2', 'databases')).toMatchObject({ targetId: ids.platform, source: 'platform-service' });
		expect(core.backupTargets.choiceFor('org_2', 'app-volumes')).toMatchObject({ targetId: ids.platform, source: 'platform' });
		// org_1's own every-service default comes first.
		expect(core.backupTargets.choiceFor('org_1', 'databases')).toMatchObject({ targetName: 'offsite', source: 'org-default' });
		// org_2 cannot see or choose org_1's targets.
		expect(() => core.backupTargets.setDefault(member, { service: 'all', target: ids.nas })).toThrow(/not found/i);
		expect(core.backupTargets.setDefault(member, { service: 'all', target: 'fleet' }).defaults).toContainEqual(
			expect.objectContaining({ service: 'all', scope: 'org', targetId: ids.platform }),
		);
	});

	test("a database's own target wins, is recorded on each dump, and null follows the defaults again", () => {
		core.databases.create(owner, { name: 'orders', memoryMb: 128 });
		const policy = core.databases.setBackupPolicy(owner, 'orders', { target: 'nas' });
		expect(policy).toMatchObject({ target: { targetId: ids.nas, source: 'resource' }, targetIsOwn: true });
		const first = core.databases.createBackup(owner, 'orders');
		expect(first.target).toMatchObject({ id: ids.nas, name: 'nas' });

		core.databases.setBackupPolicy(owner, 'orders', { target: null });
		clock += 60_000;
		opened.sqlite.run("UPDATE database_backups SET status = 'ok' WHERE id = ?", [first.id]);
		const second = core.databases.createBackup(owner, 'orders');
		expect(second.target).toMatchObject({ id: ids.offsite, name: 'offsite' });
		// The first dump still says where it was written.
		expect(core.databases.getBackup(owner, 'orders', first.id).target).toMatchObject({ id: ids.nas });
	});

	test('PITR on a target: recorded when turned on, used by the node activation, fixed while on', async () => {
		const joined = node;
		core.databases.create(owner, { name: 'ledger', version: '18' });
		expect(() => core.databases.setPitrPolicy(owner, 'ledger', { enabled: true, target: 'nas' })).toThrow(/local directory/);
		core.backupTargets.setDefault(owner, { service: 'pitr', target: 'offsite' });
		const status = core.databases.setPitrPolicy(owner, 'ledger', { enabled: true });
		expect(status.target).toEqual({ id: ids.offsite, name: 'offsite' });
		expect(status.repo).toMatchObject({ bucket: 'yoal-backups', pathPrefix: 'yoal/offsite/pitr' });
		expect(JSON.stringify(status)).not.toContain('secret-offsite');

		const state = await core.nodes.desiredState(joined.token);
		const task = state.databasePitrTasks.find((item) => item.databaseId === status.databaseId)!;
		const activation = databasePitrActivationSchema.parse(core.databases.pitrActivation(joined.nodeId, task.id));
		expect(activation.repo).toEqual({
			kind: 's3',
			endpoint: 'https://s3.example.test',
			bucket: 'yoal-backups',
			region: 'eu-west-1',
			pathPrefix: 'yoal/offsite/pitr',
			forcePathStyle: true,
			accessKeyId: 'key-offsite',
			secretAccessKey: 'secret-offsite-0123456789',
		});

		// Changing the default later does not move a running repository.
		ids.second = core.backupTargets.create(owner, s3('second')).target.id;
		core.backupTargets.setDefault(owner, { service: 'pitr', target: 'second' });
		expect(databasePitrActivationSchema.parse(core.databases.pitrActivation(joined.nodeId, task.id)).repo.pathPrefix).toBe(
			'yoal/offsite/pitr',
		);
		expect(() => core.databases.setPitrPolicy(owner, 'ledger', { enabled: true, target: 'second' })).toThrow(/Turn it off first/);
		// Its target cannot be deleted while PITR is on, forced or not.
		expect(() => core.backupTargets.delete(owner, ids.offsite, { force: true })).toThrow(/Point-in-time recovery for "ledger"/);

		core.databases.setPitrPolicy(owner, 'ledger', { enabled: false });
		expect(core.databases.setPitrPolicy(owner, 'ledger', { enabled: true }).target).toEqual({ id: ids.second, name: 'second' });
	});

	test('app volume snapshots follow the volume, then the app-volume default', async () => {
		await core.projects.create(owner, { name: 'vol-api', slug: 'vol-api', runtime: 'process', placement: 'auto', productionAccess: 'public', previewAccess: 'platform' });
		const project = () => core.projects.requireRow(owner, 'vol-api');
		const volume = core.appVolumes.create(owner, project(), { name: 'data', sizeMb: 100 });
		expect(volume.backupTarget).toMatchObject({ targetName: 'offsite', source: 'org-default' });
		core.backupTargets.setDefault(owner, { service: 'app-volumes', target: 'nas' });
		expect(core.appVolumes.get(owner, project(), 'data').backupTarget).toMatchObject({ targetName: 'nas', source: 'org-service' });
		const own = core.appVolumes.update(owner, project(), 'data', { backupTarget: 'second' });
		expect(own).toMatchObject({ backupTarget: { targetId: ids.second, source: 'resource' }, backupTargetIsOwn: true });
		const snapshot = core.appVolumes.lifecycle.createSnapshot(owner, project(), 'data', { quiesce: false });
		expect(snapshot.target?.name).toBe('second');
		// A snapshot can still name a target for itself.
		opened.sqlite.run("UPDATE app_volume_snapshots SET status = 'ok' WHERE id = ?", [snapshot.id]);
		expect(core.appVolumes.lifecycle.createSnapshot(owner, project(), 'data', { target: 'nas', quiesce: false }).target?.name).toBe('nas');
	});

	test('deleting a target that is chosen somewhere is refused; force clears the choices', () => {
		ids.spare = core.backupTargets.create(owner, { name: 'spare', kind: 'local', path: join(dir, 'spare') }).target.id;
		core.backupTargets.setDefault(owner, { service: 'kubernetes', target: 'spare' });
		core.databases.setBackupPolicy(owner, 'orders', { target: 'spare' });
		expect(() => core.backupTargets.delete(owner, ids.spare)).toThrow(
			/is the default for kubernetes snapshots and the backup target of 1 database \("orders"\)/,
		);
		core.backupTargets.delete(owner, ids.spare, { force: true });
		expect(core.databases.backupPolicy(owner, 'orders')).toMatchObject({ targetIsOwn: false, target: { targetName: 'offsite' } });
		expect(core.backupTargets.locations(owner).defaults.find((row) => row.service === 'kubernetes' && row.scope === 'org')).toBeUndefined();
	});

	test('a target holding volume snapshots is guarded like one holding dumps', () => {
		// "second" holds an app volume snapshot (and is the volume's own choice and ledger's PITR repository).
		core.databases.setPitrPolicy(owner, 'ledger', { enabled: false });
		expect(() => core.backupTargets.delete(owner, ids.second, { force: false })).toThrow(/1 app volume snapshot/);
		expect(() => core.backupTargets.update(owner, ids.second, { bucket: 'elsewhere' })).toThrow(/1 app volume snapshot/);
	});
});
