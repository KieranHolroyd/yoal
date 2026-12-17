import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { shareGrantCovers } from './shares.ts';

/** Backup targets on network shares (D291, docs/BACKUPS.md §1.1). */

const dir = mkdtempSync(join(tmpdir(), 'yoal-share-targets-'));
const opened = createDb({ path: ':memory:' });
const clock = Date.parse('2026-12-06T10:00:00Z');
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
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const tenant = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_2', role: 'owner' });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('backup targets on network shares', () => {
	test('a platform target lives in a folder on a read-write share', () => {
		core.shares.create(admin, {
			name: 'storagebox',
			protocol: 'smb',
			server: 'u1.your-storagebox.de',
			exportPath: '/u1',
			readOnly: false,
			encrypt: true,
			credentials: { username: 'u1', password: 'hunter2' },
		});
		const { target, credentials } = core.backupTargets.create(
			admin,
			{ name: 'offsite', kind: 'share', share: 'storagebox', pathPrefix: 'yoal/backups' },
			{ platform: true },
		);
		expect(credentials).toBeNull();
		expect(target).toMatchObject({
			kind: 'share',
			orgId: null,
			path: '/mnt/yoal-shares/storagebox',
			pathPrefix: 'yoal/backups',
			share: { name: 'storagebox', protocol: 'smb', encrypt: true },
		});
		expect(JSON.stringify(target)).not.toContain('hunter2');
		// It can be a default for every service.
		const locations = core.backupTargets.setDefault(admin, { service: 'all', target: 'offsite', platform: true });
		expect(locations.effective.find((entry) => entry.service === 'databases')).toMatchObject({ targetName: 'offsite', kind: 'share' });
	});

	test('a read-only share cannot hold backups', () => {
		core.shares.create(admin, { name: 'media', protocol: 'nfs', server: '10.0.0.5', exportPath: '/media', readOnly: true });
		expect(() =>
			core.backupTargets.create(admin, { name: 'on-media', kind: 'share', share: 'media' }, { platform: true }),
		).toThrow('read-only');
	});

	test('an org target needs a read-write grant that covers its folder', () => {
		core.shares.create(admin, { name: 'team-nas', protocol: 'nfs', server: '10.0.0.9', exportPath: '/srv', readOnly: false });
		// No grant: the share is invisible to the org.
		expect(() => core.backupTargets.create(tenant, { name: 'mine', kind: 'share', share: 'team-nas' })).toThrow('not found');
		core.shares.setGrants(admin, 'team-nas', { grants: [{ orgId: 'org_2', mode: 'ro', pathPrefix: '' }] });
		expect(() => core.backupTargets.create(tenant, { name: 'mine', kind: 'share', share: 'team-nas' })).toThrow('only read');
		core.shares.setGrants(admin, 'team-nas', { grants: [{ orgId: 'org_2', mode: 'rw', pathPrefix: 'org-2' }] });
		expect(() =>
			core.backupTargets.create(tenant, { name: 'mine', kind: 'share', share: 'team-nas', pathPrefix: 'org-20/backups' }),
		).toThrow('only under org-2');
		const { target } = core.backupTargets.create(tenant, { name: 'mine', kind: 'share', share: 'team-nas', pathPrefix: 'org-2/backups' });
		expect(target).toMatchObject({ kind: 'share', orgId: 'org_2', pathPrefix: 'org-2/backups' });

		// The folder may only move within the grant.
		expect(() => core.backupTargets.update(tenant, target.id, { pathPrefix: 'elsewhere' })).toThrow('only under org-2');
		expect(core.backupTargets.update(tenant, target.id, { pathPrefix: 'org-2/db' }).target.pathPrefix).toBe('org-2/db');
		expect(() => core.backupTargets.update(tenant, target.id, { path: '/tmp/x' })).toThrow('only has a name');

		// The grant cannot be withdrawn, and the share cannot become read-only or go away, under it.
		expect(() => core.shares.setGrants(admin, 'team-nas', { grants: [] })).toThrow('needs a read-write grant');
		expect(() => core.shares.update(admin, 'team-nas', { readOnly: true })).toThrow('need it read-write');
		expect(() => core.shares.remove(admin, 'team-nas')).toThrow('holds the backup target');

		core.backupTargets.delete(tenant, target.id);
		expect(core.shares.setGrants(admin, 'team-nas', { grants: [] }).grants).toEqual([]);
	});

	test('testing a share target that is not mounted on this node fails without writing anywhere', async () => {
		const offsite = core.backupTargets.list(admin).find((target) => target.name === 'offsite')!;
		const result = await core.backupTargets.testConnection(admin, offsite.id);
		expect(result.ok).toBe(false);
		expect(result.message).toContain('is not mounted on this control plane');
	});

	test('PITR on a share needs every check the object stores get', () => {
		const offsite = core.backupTargets.list(admin).find((target) => target.name === 'offsite')!;
		const writeOnly = core.backupTargets.update(admin, offsite.id, { writeOnly: true }).target;
		expect(() => core.backupTargets.setDefault(admin, { service: 'pitr', target: writeOnly.id, platform: true })).toThrow('write-only');
		core.backupTargets.update(admin, offsite.id, { writeOnly: false });
	});

	test('encryption is SMB only and needs an unmount to change', () => {
		expect(() =>
			core.shares.create(admin, { name: 'clear-nfs', protocol: 'nfs', server: '10.0.0.5', exportPath: '/x', encrypt: true }),
		).toThrow('Only SMB shares');
		const share = core.shares.update(admin, 'storagebox', { encrypt: false });
		expect(share.encrypt).toBe(false);
	});
});

describe('share mount guard', () => {
	test('a store on an unmounted share refuses to read or write', async () => {
		const notMounted = join(dir, 'not-a-mount');
		const store = new LocalObjectStore(join(notMounted, 'yoal'), 'https://control.test', 'secret', '/api/x/', {
			mountPoint: notMounted,
			notMounted: 'share is not mounted',
		});
		await expect(store.put('a.txt', new Uint8Array([1]))).rejects.toThrow('share is not mounted');
		await expect(store.get('a.txt')).rejects.toThrow('share is not mounted');
		const listing = async () => {
			for await (const _ of store.list('')) void _;
		};
		await expect(listing()).rejects.toThrow('share is not mounted');
		expect((await store.testConnection()).ok).toBe(false);
	});

	test('a store on a real mount point proceeds', async () => {
		// /dev is its own filesystem on Linux and macOS, so it passes the device check.
		const store = new LocalObjectStore('/dev/yoal-missing', 'https://control.test', 'secret', '/api/x/', { mountPoint: '/dev' });
		const keys: string[] = [];
		for await (const object of store.list('')) keys.push(object.key);
		expect(keys).toEqual([]);
	});

	test('grant prefixes compare whole path segments', () => {
		expect(shareGrantCovers('', 'anything/here')).toBe(true);
		expect(shareGrantCovers('team', 'team')).toBe(true);
		expect(shareGrantCovers('team', 'team/backups')).toBe(true);
		expect(shareGrantCovers('team', 'team-b/backups')).toBe(false);
		expect(shareGrantCovers('/team/', 'team/x')).toBe(true);
	});
});

describe('share count (O260)', () => {
	test('count() matches the length of list() for the same principal', () => {
		expect(core.shares.count(admin)).toBe(core.shares.list(admin).length);
		expect(core.shares.count(admin)).toBeGreaterThan(0);
	});
});
