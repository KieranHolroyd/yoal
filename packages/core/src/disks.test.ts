import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DISK_MOUNT_CAPABILITY, VOLUME_PROFILE_CAPABILITY, type VolumeInventory } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-disks-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-12-13T12:00:00Z');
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

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

const UUID = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0';
const device = {
	id: 'wwn-0x5000c500a1b2c3d4',
	name: '/dev/sdb1',
	type: 'part',
	parent: null,
	model: 'Data SSD',
	serial: null,
	sizeBytes: 500_000_000_000,
	fsType: 'ext4',
	uuid: UUID,
	label: 'data',
	mountPath: null,
	holders: [],
	rotational: false,
	free: false,
};
const inventory = (mounted: boolean): VolumeInventory => ({
	generatedAt: new Date(clock).toISOString(),
	devices: [{ ...device, mountPath: mounted ? '/mnt/yoal-disks/data' : null }],
	mounts: mounted
		? [
				{
					sourceKey: `fs:${UUID}`,
					kind: 'filesystem',
					fsType: 'ext4',
					mountPath: '/mnt/yoal-disks/data',
					device: '/dev/sdb1',
					label: 'data',
					sizeBytes: 500_000_000_000,
					freeBytes: 400_000_000_000,
					remote: false,
					rotational: false,
				},
			]
		: [],
});

const activities = () =>
	opened.sqlite
		.query<{ source_id: string; kind: string; status: string; message: string | null; error: string | null; visibility: string }, []>(
			"SELECT source_id, kind, status, message, error, visibility FROM activities WHERE source = 'disk' ORDER BY created_at, rowid",
		)
		.all();

describe('disk work as activities (D315)', () => {
	test('mounting, benchmarking and unmounting a disk are activities that finish from the node’s reports', () => {
		const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'store').token, name: 'store' });
		opened.sqlite.run('UPDATE nodes SET capabilities_json = ? WHERE id = ?', [
			JSON.stringify([DISK_MOUNT_CAPABILITY, VOLUME_PROFILE_CAPABILITY]),
			node.nodeId,
		]);
		core.disks.applyInventory(node.nodeId, inventory(false));

		const disk = core.disks.add(owner, { node: node.nodeId, candidate: `uuid:${UUID}`, name: 'data' });
		expect(disk.status).toBe('pending');
		expect(activities()).toEqual([
			{
				source_id: `add:${disk.id}`,
				kind: 'disk.add',
				status: 'running',
				message: 'Waiting for store to mount /dev/sdb1 at /mnt/yoal-disks/data…',
				error: null,
				visibility: 'platform',
			},
		]);

		// The node reports the mount; the next inventory shows it and the disk is ready.
		core.disks.applyMountReport(node.nodeId, [{ id: disk.id, mounted: true, error: null }], []);
		core.disks.applyInventory(node.nodeId, inventory(true));
		expect(activities()[0]).toMatchObject({ status: 'succeeded', message: 'data is mounted at /mnt/yoal-disks/data.' });

		core.disks.profile(owner, disk.id);
		const profileId = activities()[1]!.source_id;
		expect(profileId).toStartWith('vpr_');
		expect(activities()[1]).toMatchObject({ kind: 'disk.profile', status: 'queued' });
		core.disks.applyProfileResults(node.nodeId, [
			{ taskId: profileId, status: 'running', method: null, seqReadMBps: null, seqWriteMBps: null, randReadIops: null, randWriteIops: null, syncWriteIops: null, syncWriteLatencyUs: null, direct: null, notes: [], error: null },
		]);
		expect(activities()[1]).toMatchObject({ status: 'running', message: 'Benchmarking…' });
		core.disks.applyProfileResults(node.nodeId, [
			{ taskId: profileId, status: 'succeeded', method: 'fio', seqReadMBps: 512.4, seqWriteMBps: 410, randReadIops: 9800, randWriteIops: 7000, syncWriteIops: 900, syncWriteLatencyUs: 1100, direct: true, notes: [], error: null },
		]);
		expect(activities()[1]).toMatchObject({ status: 'succeeded', message: 'Measured read 512 MB/s · write 410 MB/s · 9,800 random read IOPS.' });

		// A second benchmark the node never finishes fails at the timeout.
		core.disks.profile(owner, disk.id);
		clock += 16 * 60_000;
		core.disks.profileTasksForNode(node.nodeId);
		expect(activities()[2]).toMatchObject({ status: 'failed', error: 'The node did not finish the profile in time.' });

		core.disks.remove(owner, disk.id);
		expect(activities()[3]).toMatchObject({ source_id: `remove:${disk.id}`, kind: 'disk.remove', status: 'running' });
		core.disks.applyMountReport(node.nodeId, [], [disk.id]);
		expect(activities()[3]).toMatchObject({ status: 'succeeded', message: 'data is unmounted; its files stay on the device.' });
		expect(activities()).toHaveLength(4);
	});

	test('a mount the node cannot make fails its activity with the node’s error', () => {
		const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'store-2').token, name: 'store-2' });
		opened.sqlite.run('UPDATE nodes SET capabilities_json = ? WHERE id = ?', [JSON.stringify([DISK_MOUNT_CAPABILITY]), node.nodeId]);
		core.disks.applyInventory(node.nodeId, inventory(false));
		const disk = core.disks.add(owner, { node: node.nodeId, candidate: `uuid:${UUID}`, name: 'archive' });
		core.disks.applyMountReport(node.nodeId, [{ id: disk.id, mounted: false, error: 'mount: wrong fs type' }], []);
		const row = activities().find((activity) => activity.source_id === `add:${disk.id}`);
		expect(row).toMatchObject({ status: 'failed', error: 'mount: wrong fs type' });
	});
});

describe('heartbeat inventory writes (O024)', () => {
	test('an unchanged inventory rewrites nothing; free bytes alone refresh about once a minute', () => {
		const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'store-3').token, name: 'store-3' });
		opened.sqlite.run('UPDATE nodes SET capabilities_json = ? WHERE id = ?', [JSON.stringify([DISK_MOUNT_CAPABILITY]), node.nodeId]);
		core.disks.applyInventory(node.nodeId, inventory(false));
		const disk = core.disks.add(owner, { node: node.nodeId, candidate: `uuid:${UUID}`, name: 'data' });
		core.disks.applyMountReport(node.nodeId, [{ id: disk.id, mounted: true, error: null }], []);
		core.disks.applyInventory(node.nodeId, inventory(true));
		const stamp = () =>
			opened.sqlite
				.query<{ free_bytes: number; stats_at: number; updated_at: number }, [string]>(
					'SELECT free_bytes, stats_at, updated_at FROM node_volumes WHERE id = ?',
				)
				.get(disk.id)!;
		const first = stamp();

		clock += 5_000;
		core.disks.applyInventory(node.nodeId, inventory(true));
		expect(stamp()).toEqual(first);

		// Free bytes moved, but the stats stamp is recent: the row is left for the once-a-minute refresh.
		const moved = { ...inventory(true), mounts: inventory(true).mounts.map((mount) => ({ ...mount, freeBytes: 300_000_000_000 })) };
		core.disks.applyInventory(node.nodeId, moved);
		expect(stamp()).toEqual(first);

		clock += 60_000;
		core.disks.applyInventory(node.nodeId, moved);
		expect(stamp()).toMatchObject({ free_bytes: 300_000_000_000, stats_at: clock, updated_at: clock });
	});
});

describe('disksByNode (O049)', () => {
	test('lists each node’s disks exactly as overview() shows them, without the storage page reads', () => {
		const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'lean').token, name: 'lean' });
		opened.sqlite.run('UPDATE nodes SET capabilities_json = ? WHERE id = ?', [
			JSON.stringify([DISK_MOUNT_CAPABILITY, VOLUME_PROFILE_CAPABILITY]),
			node.nodeId,
		]);
		core.disks.applyInventory(node.nodeId, inventory(false));
		core.disks.add(owner, { node: node.nodeId, candidate: `uuid:${UUID}`, name: 'data' });
		const overviewNode = core.disks.overview(owner).nodes.find((item) => item.id === node.nodeId)!;
		const byNode = core.disks.disksByNode(owner);
		expect(byNode[node.nodeId]).toEqual(overviewNode.disks);
		expect(byNode[node.nodeId]!.length).toBeGreaterThan(0);
	});
});
