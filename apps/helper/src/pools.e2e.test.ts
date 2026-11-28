import { afterAll, describe, expect, test } from 'bun:test';
import { promises as fs, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_POOL_PATHS, PoolInstaller, PoolManager, spawnPoolRunner, type PoolDesired } from './pools.ts';
import { inventoryFrom, parseFindmnt } from './volumes.ts';

/**
 * The helper against real systemd and a real `yoal-pool` (docs/POOLFS.md §7). Root on Linux with
 * FUSE only, and only when `YOAL_POOL_E2E_BINARY` names a built binary:
 *
 *   YOAL_POOL_E2E_BINARY=/root/yoal-crates/target/release/yoal-pool bun test apps/helper/src/pools.e2e.test.ts
 *
 * The "disks" are plain directories under a temporary root, so nothing is formatted or mounted
 * except the pool itself. The units it installs are removed at the end.
 */
const binary = process.env.YOAL_POOL_E2E_BINARY;
const enabled = Boolean(binary) && process.platform === 'linux' && process.getuid?.() === 0;

const ID = 'dpl_e2e0e2e0e2e0e2e0e2e0e2e0';
const root = enabled ? mkdtempSync('/mnt/yoal-pool-e2e-') : '';
const paths = {
	...DEFAULT_POOL_PATHS,
	root: join(root, 'opt'),
	configDir: join(root, 'etc'),
	stateRoot: join(root, 'state'),
	mountRoot: join(root, 'mnt'),
};
const disks = { dsk_fast: join(root, 'disks/fast'), dsk_bulk: join(root, 'disks/bulk') };

function pool(generation = 1): PoolDesired {
	return {
		id: ID,
		name: 'e2e',
		role: 'primary',
		generation,
		release: { version: '0.0.1', repo: 'owner/yoal' },
		branches: [
			{ diskId: 'dsk_fast', tier: 'fast' },
			{ diskId: 'dsk_bulk', tier: 'bulk' },
		],
		tiering: { enabled: true, fastHighWatermark: 0.85, fastLowWatermark: 0.7, promoteAfterHits: 2, minResidencySeconds: 600, moverRateMBps: 200 },
		minFreeGb: 0,
		cluster: null,
	};
}

const manager = new PoolManager({
	paths,
	installer: new PoolInstaller({ root: paths.root, override: binary ?? null }),
	registry: async () => ({
		dsk_fast: { mountPath: disks.dsk_fast, sourceKey: 'fs:fast', fsType: 'ext4' },
		dsk_bulk: { mountPath: disks.dsk_bulk, sourceKey: 'fs:bulk', fsType: 'ext4' },
	}),
	verify: async ({ sourceKey }) => ({ ok: true, mountPath: null, sourceKey, message: null }),
});

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 20_000): Promise<T> {
	const deadline = Date.now() + ms;
	let value = await read();
	while (!ok(value) && Date.now() < deadline) {
		await Bun.sleep(250);
		value = await read();
	}
	return value;
}

afterAll(async () => {
	if (!enabled) return;
	await manager.apply({ nodeId: 'node_e2e', pools: [], tokens: {} }).catch(() => undefined);
	for (const unit of ['yoal-pool@.service', 'yoal-pool-witness@.service']) await fs.rm(join(paths.unitDir, unit), { force: true });
	await spawnPoolRunner([paths.systemctl, 'daemon-reload']);
	await fs.rm(root, { recursive: true, force: true });
});

describe.if(enabled)('a pool under systemd', () => {
	test('starts, mounts, stores files on its disks and reports status', async () => {
		for (const dir of Object.values(disks)) await fs.mkdir(dir, { recursive: true });
		await manager.apply({ nodeId: 'node_e2e', pools: [pool()], tokens: {} });
		const [status] = await until(
			() => manager.status([ID]),
			(list) => list[0]?.state === 'running',
		);
		expect(status).toMatchObject({ state: 'running', mounted: true, role: 'single' });
		expect(status!.branches.map((branch) => branch.diskId).sort()).toEqual(['dsk_bulk', 'dsk_fast']);

		const mount = join(paths.mountRoot, 'e2e');
		await fs.writeFile(join(mount, 'hello.txt'), 'hi');
		const onFast = await fs.readFile(join(disks.dsk_fast, 'yoal/pool', ID, 'hello.txt'), 'utf8').catch(() => null);
		const onBulk = await fs.readFile(join(disks.dsk_bulk, 'yoal/pool', ID, 'hello.txt'), 'utf8').catch(() => null);
		expect([onFast, onBulk].filter(Boolean)).toEqual(['hi']);

		// The volume inventory names the mounted pool by id, so it can become a disk.
		const findmnt = await spawnPoolRunner(['findmnt', '-J', '-b', '-o', 'TARGET,SOURCE,FSTYPE,UUID,LABEL,SIZE,AVAIL,OPTIONS']);
		const inventory = inventoryFrom(parseFindmnt(findmnt.stdout), []);
		expect(inventory.mounts.find((entry) => entry.mountPath === mount)?.sourceKey).toBe(`pool:${ID}`);

		const bench = await manager.bench({ kind: 'disk', id: 'e2e-bench', poolId: ID, sizeMb: 64, seconds: 1 }, null);
		expect(bench.seqWriteMBps).toBeGreaterThan(0);
		expect(bench.flushP50Ms).toBeGreaterThan(0);
	}, 120_000);

	test('a new generation restarts it; removing it unmounts and keeps the files', async () => {
		await manager.apply({ nodeId: 'node_e2e', pools: [pool(2)], tokens: {} });
		const [status] = await until(
			() => manager.status([ID]),
			(list) => list[0]?.state === 'running' && list[0]?.generation === 2,
		);
		expect(status).toMatchObject({ state: 'running', generation: 2 });
		expect(await fs.readFile(join(paths.mountRoot, 'e2e', 'hello.txt'), 'utf8')).toBe('hi');

		await manager.apply({ nodeId: 'node_e2e', pools: [], tokens: {} });
		const mounts = await spawnPoolRunner(['findmnt', '-n', join(paths.mountRoot, 'e2e')]);
		expect(mounts.code).not.toBe(0);
		const files = await Promise.all(
			Object.values(disks).map((dir) => fs.readFile(join(dir, 'yoal/pool', ID, 'hello.txt'), 'utf8').catch(() => null)),
		);
		expect(files.filter(Boolean)).toEqual(['hi']);
	}, 120_000);
});
