import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createDb, diskPoolBenches, diskPoolBranches, diskPoolMembers, diskPools, nodes } from '@yoal/db';
import { DEFAULT_FEATURES, POOL_CAPABILITY, type FeatureFlags, type PoolStatus } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { hostFor } from './pools.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-pools-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-11-28T10:00:00Z');
const features: { -readonly [K in keyof FeatureFlags]: boolean } = { ...DEFAULT_FEATURES, SERVICE_ENDPOINTS: false, DISK_POOLS: true };
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.20.0',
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
		features,
	},
});
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const member = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'owner' });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

const TB = 1_000_000_000_000;
type Node = { nodeId: string; token: string };
type Mount = { sourceKey: string; mountPath: string; fsType?: string; rotational?: boolean };

function inventory(mounts: Mount[]) {
	return {
		generatedAt: new Date(clock).toISOString(),
		mounts: mounts.map((mount) => ({
			sourceKey: mount.sourceKey,
			kind: 'filesystem',
			fsType: mount.fsType ?? 'ext4',
			mountPath: mount.mountPath,
			device: mount.sourceKey.startsWith('pool:') ? `yoal-pool:${mount.sourceKey.slice(5)}` : `/dev/${mount.mountPath.split('/').pop()}`,
			label: null,
			sizeBytes: TB,
			freeBytes: TB / 2,
			remote: false,
			rotational: mount.rotational ?? null,
		})),
		devices: [],
	};
}

function heartbeat(node: Node, extra: Record<string, unknown> = {}, capabilities = ['disk-mounts', 'volume-profiles', POOL_CAPABILITY]) {
	core.nodes.heartbeat(node.token, {
		nodeId: node.nodeId,
		agentVersion: '0.1.0',
		actualStateVersion: 1,
		status: 'online',
		caddyOk: true,
		releases: [],
		workloads: [],
		capabilities,
		stats: { diskFreeBytes: 50_000_000_000, diskTotalBytes: 100_000_000_000 },
		...extra,
	} as Parameters<typeof core.nodes.heartbeat>[1]);
}

const mountsOf = new Map<string, Mount[]>();

/** A node on the overlay with two disks: `<name>-fast` (SSD) and `<name>-bulk` (HDD). */
function enrol(name: string, overlay: string, network: string | null = null, capabilities?: string[]) {
	const node = core.nodes.join({ token: core.nodes.createJoinToken(admin, name).token, name });
	const mounts: Mount[] = [
		{ sourceKey: `fs:${name}-1111`, mountPath: `/mnt/${name}-fast`, rotational: false },
		{ sourceKey: `fs:${name}-2222`, mountPath: `/mnt/${name}-bulk`, rotational: true },
	];
	mountsOf.set(node.nodeId, mounts);
	heartbeat(node, { volumes: inventory(mounts) }, capabilities);
	opened.db
		.update(nodes)
		.set({ privateAddress: overlay, privateNetwork: network, lanEndpoint: network ? overlay.replace(/^10\.47\./, '192.168.') : null })
		.where(eq(nodes.id, node.nodeId))
		.run();
	const fast = core.disks.add(admin, { node: node.nodeId, candidate: `mount:fs:${name}-1111`, name: `${name}-fast`, tier: 'fast' });
	const bulk = core.disks.add(admin, { node: node.nodeId, candidate: `mount:fs:${name}-2222`, name: `${name}-bulk`, tier: 'bulk' });
	return { ...node, name, fast: fast.id, bulk: bulk.id };
}

function status(poolId: string, generation: number, patch: Partial<PoolStatus> = {}): PoolStatus {
	return {
		poolId,
		generation,
		state: 'running',
		error: null,
		version: '0.20.0',
		mounted: true,
		role: 'single',
		epoch: null,
		passthrough: true,
		openFiles: 0,
		trackedFiles: 0,
		branches: [],
		mover: null,
		replicas: [],
		voters: [],
		degraded: [],
		following: null,
		behindOps: null,
		lastHeardAt: null,
		...patch,
	};
}

function reset() {
	for (const table of [diskPools, diskPoolMembers, diskPoolBranches, diskPoolBenches]) opened.db.delete(table).run();
}

const a = enrol('alpha', '10.47.0.2', 'lan');
const b = enrol('bravo', '10.47.0.3', 'lan');
const w = enrol('witness', '10.47.0.4', 'lan');
const far = enrol('faraway', '10.47.0.9');
const old = enrol('oldagent', '10.47.0.10', null, ['disk-mounts', 'volume-profiles']);

beforeEach(() => {
	features.DISK_POOLS = true;
	reset();
});

describe('the DISK_POOLS flag', () => {
	test('off: no pool surfaces change desired state, and writes are refused', async () => {
		features.DISK_POOLS = false;
		const desired = await core.nodes.desiredState(a.token);
		expect('pools' in desired).toBe(false);
		expect('poolBenchTasks' in desired).toBe(false);
		expect(() =>
			core.pools.create(admin, { name: 'media', members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast] }] } as never),
		).toThrow(/Disk pools are off/);
		expect(core.pools.overview(admin).enabled).toBe(false);
	});

	test('on: a capable node gets an empty list, an old agent gets nothing', async () => {
		expect((await core.nodes.desiredState(b.token)).pools).toEqual([]);
		expect('pools' in (await core.nodes.desiredState(old.token))).toBe(false);
	});

	test('only platform storage admins manage pools', () => {
		expect(() =>
			core.pools.create(member, { name: 'media', members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast] }] } as never),
		).toThrow();
	});
});

describe('a single-node pool', () => {
	const create = () =>
		core.pools.create(admin, {
			name: 'media',
			members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast, a.bulk] }],
		} as never);

	test('renders the primary with its disks by id and no cluster', async () => {
		const pool = create();
		expect(pool.state).toBe('pending');
		expect(pool.mountPath).toBe('/mnt/yoal-pools/media');
		const [desired] = (await core.nodes.desiredState(a.token)).pools!;
		expect(desired).toMatchObject({
			id: pool.id,
			name: 'media',
			role: 'primary',
			generation: 1,
			release: { version: '0.20.0', repo: 'KieranHolroyd/yoal' },
			cluster: null,
			minFreeGb: 10,
		});
		expect(desired!.branches).toEqual(
			[
				{ diskId: a.fast, tier: 'fast' as const },
				{ diskId: a.bulk, tier: 'bulk' as const },
			].sort((x, y) => x.diskId.localeCompare(y.diskId)),
		);
		expect(core.pools.agentState(a.nodeId).tokens).toEqual({});
	});

	test('takes its disks out of placement and refuses them as a named target', () => {
		create();
		const plan = core.disks.plan('databases', 'fast', a.nodeId);
		expect(() => core.disks.pick(plan, a.nodeId, 100)).toThrow();
		expect(() => core.disks.plan('databases', 'alpha-fast', a.nodeId)).toThrow(/part of the pool "media"/);
		expect(() => core.disks.remove(admin, a.fast)).toThrow(/disk pool media/);
	});

	test('a disk is in one pool only, and a pool must use local, ready disks on its own node', () => {
		create();
		expect(() =>
			core.pools.create(admin, { name: 'other', members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast] }] } as never),
		).toThrow(/already in the pool "media"/);
		expect(() =>
			core.pools.create(admin, { name: 'other', members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [b.fast] }] } as never),
		).toThrow(/not on alpha/);
		expect(() =>
			core.pools.create(admin, { name: 'other', members: [{ nodeId: old.nodeId, role: 'primary', diskIds: [old.fast] }] } as never),
		).toThrow(/cannot run disk pools yet/);
	});

	test('turns ready when the primary reports it, then becomes a disk with the pool tier', async () => {
		const pool = create();
		heartbeat(a, { poolStatus: [status(pool.id, 1)] });
		expect(core.pools.get(admin, pool.id).state).toBe('ready');
		// Not in the inventory yet: no disk row.
		expect(core.pools.get(admin, pool.id).diskId).toBeNull();
		const mounts = [...mountsOf.get(a.nodeId)!, { sourceKey: `pool:${pool.id}`, mountPath: '/mnt/yoal-pools/media', fsType: 'fuse' }];
		heartbeat(a, { volumes: inventory(mounts), poolStatus: [status(pool.id, 1)] });
		const view = core.pools.get(admin, pool.id);
		expect(view.diskId).not.toBeNull();
		const disk = core.disks.byId(view.diskId)!;
		expect(disk).toMatchObject({ name: 'pool-media', tier: 'fast', status: 'ready', mountPath: '/mnt/yoal-pools/media' });
		// It is the fast disk new services land on now, and the helper's registry knows it.
		const plan = core.disks.plan('databases', 'fast', a.nodeId);
		expect(core.disks.pick(plan, a.nodeId, 100)?.id).toBe(disk.id);
		expect((await core.nodes.desiredState(a.token)).volumes.some((volume) => volume.id === disk.id)).toBe(true);
		// A pool is never a branch of another pool.
		expect(() =>
			core.pools.create(admin, { name: 'nested', members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [disk.id] }] } as never),
		).toThrow(/itself a pool/);
		// Deleting frees the disks and drops the pool's disk row; the files stay.
		expect(core.pools.remove(admin, pool.id).filesKeptAt).toContain(pool.id);
		expect(core.disks.byId(disk.id)).toBeNull();
		expect(core.pools.branchDiskIds().size).toBe(0);
		expect((await core.nodes.desiredState(a.token)).pools).toEqual([]);
	});

	test('a failed daemon fails the pool and raises a critical alert', () => {
		const pool = create();
		heartbeat(a, { poolStatus: [status(pool.id, 1, { state: 'failed', mounted: false, error: 'disk alpha-fast is not mounted' })] });
		const view = core.pools.get(admin, pool.id);
		expect(view.state).toBe('failed');
		expect(view.message).toContain('alpha: disk alpha-fast is not mounted');
		const alert = core.pools.alerts(clock).find((item) => item.key === `pool:${pool.id}:${a.nodeId}:failed`);
		expect(alert?.severity).toBe('critical');
	});

	test('config changes bump the generation; an upgrade needs a newer release', () => {
		const pool = create();
		const updated = core.pools.update(admin, pool.id, { minFreeGb: 20 });
		expect(opened.db.select().from(diskPools).where(eq(diskPools.id, pool.id)).get()!.generation).toBe(2);
		expect(updated.minFreeGb).toBe(20);
		expect(() => core.pools.update(admin, pool.id, { upgrade: true })).toThrow(/already runs/);
		expect(core.pools.update(admin, pool.id, { tier: 'bulk' }).tier).toBe('bulk');
		expect(opened.db.select().from(diskPools).where(eq(diskPools.id, pool.id)).get()!.generation).toBe(2);
	});
});

describe('a replicated pool', () => {
	const members = (mode: 'sync' | 'async' = 'sync') => [
		{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast] },
		{ nodeId: b.nodeId, role: 'replica', mode, diskIds: [b.fast] },
		{ nodeId: w.nodeId, role: 'witness' },
	];

	test('renders each member with the others as peers on the overlay, sharing one token', async () => {
		const pool = core.pools.create(admin, { name: 'shared', members: members() } as never);
		const port = opened.db.select().from(diskPools).where(eq(diskPools.id, pool.id)).get()!.port;
		expect(port).toBeGreaterThanOrEqual(19940);
		const [onB] = (await core.nodes.desiredState(b.token)).pools!;
		expect(onB!.role).toBe('replica');
		expect(onB!.cluster).toEqual({
			listen: `10.47.0.3:${port}`,
			leaseSeconds: 10,
			syncTimeoutSeconds: 5,
			peers: [
				{ nodeId: a.nodeId, address: `10.47.0.2:${port}`, role: 'storage' as const, mode: 'sync' as const },
				{ nodeId: w.nodeId, address: `10.47.0.4:${port}`, role: 'witness' as const, mode: 'async' as const },
			].sort((x, y) => x.nodeId.localeCompare(y.nodeId)),
		});
		const [onW] = (await core.nodes.desiredState(w.token)).pools!;
		expect(onW).toMatchObject({ role: 'witness', branches: [] });
		const tokens = [a, b, w].map((node) => core.pools.agentState(node.nodeId).tokens[pool.id]);
		expect(tokens[0]).toMatch(/^[A-Za-z0-9_-]{32,}$/);
		expect(new Set(tokens).size).toBe(1);
		expect(core.pools.agentState(far.nodeId).tokens).toEqual({});
	});

	test('sync needs a shared private network; private addressing needs every member on it', () => {
		const sync = [
			{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast] },
			{ nodeId: far.nodeId, role: 'replica', mode: 'sync', diskIds: [far.fast] },
		];
		expect(() => core.pools.create(admin, { name: 'wan', members: sync } as never)).toThrow(/same named private network/);
		const asyncPool = core.pools.create(admin, { name: 'wan', members: [sync[0], { ...sync[1], mode: 'async' }] } as never);
		expect(asyncPool.members.map((m) => m.mode)).toEqual(['async', 'async']);
		core.pools.remove(admin, asyncPool.id);
		const priv = [
			{ nodeId: a.nodeId, role: 'primary', network: 'private', diskIds: [a.fast] },
			{ nodeId: far.nodeId, role: 'replica', diskIds: [far.fast] },
		];
		expect(() => core.pools.create(admin, { name: 'lan', members: priv } as never)).toThrow(/every member names the same private network/);
	});

	test('private addressing uses the LAN endpoint', async () => {
		const pool = core.pools.create(admin, {
			name: 'lan',
			members: [
				{ nodeId: a.nodeId, role: 'primary', network: 'private', diskIds: [a.fast] },
				{ nodeId: b.nodeId, role: 'replica', mode: 'sync', network: 'private', diskIds: [b.fast] },
			],
		} as never);
		const port = opened.db.select().from(diskPools).where(eq(diskPools.id, pool.id)).get()!.port;
		const [onA] = (await core.nodes.desiredState(a.token)).pools!;
		expect(onA!.cluster!.listen).toBe(`192.168.0.2:${port}`);
		expect(onA!.cluster!.peers[0]!.address).toBe(`192.168.0.3:${port}`);
	});

	test('the primary never changes; replicas can change', () => {
		const pool = core.pools.create(admin, { name: 'shared', members: members() } as never);
		const swapped = [
			{ nodeId: b.nodeId, role: 'primary', diskIds: [b.fast] },
			{ nodeId: a.nodeId, role: 'replica', mode: 'sync', diskIds: [a.fast] },
		];
		expect(() => core.pools.update(admin, pool.id, { members: swapped } as never)).toThrow(/primary node of a pool cannot change/);
		const grown = members().map((m) => (m.role === 'replica' ? { ...m, diskIds: [b.fast, b.bulk] } : m));
		const view = core.pools.update(admin, pool.id, { members: grown } as never);
		expect(view.members.find((m) => m.nodeId === b.nodeId)!.disks).toHaveLength(2);
		expect(opened.db.select().from(diskPools).where(eq(diskPools.id, pool.id)).get()!.generation).toBe(2);
	});

	test('state follows every member; a degraded sync replica and a lost primary raise alerts', () => {
		const pool = core.pools.create(admin, { name: 'shared', members: members() } as never);
		heartbeat(a, { poolStatus: [status(pool.id, 1, { role: 'primary', degraded: [b.nodeId] })] });
		heartbeat(b, { poolStatus: [status(pool.id, 1, { role: 'replica', behindOps: 3, lastHeardAt: new Date(clock).toISOString() })] });
		heartbeat(w, { poolStatus: [status(pool.id, 1, { role: 'witness', mounted: false })] });
		expect(core.pools.get(admin, pool.id).state).toBe('degraded');
		const keys = core.pools.alerts(clock).filter((alert) => alert.status !== 'resolved').map((alert) => alert.key);
		expect(keys).toContain(`pool:${pool.id}:degraded`);
		heartbeat(a, { poolStatus: [status(pool.id, 1, { role: 'fenced' })] });
		heartbeat(b, { poolStatus: [status(pool.id, 1, { role: 'replica' })] });
		const firing = core.pools.alerts(clock).filter((alert) => alert.status !== 'resolved');
		expect(firing.find((alert) => alert.key === `pool:${pool.id}:no-primary`)?.severity).toBe('critical');
	});

	test('a network test listens on one member, then measures from the other', async () => {
		const pool = core.pools.create(admin, { name: 'shared', members: members() } as never);
		expect(() => core.pools.bench(admin, pool.id, { kind: 'net', fromNodeId: a.nodeId, toNodeId: a.nodeId })).toThrow();
		core.pools.bench(admin, pool.id, { kind: 'net', fromNodeId: a.nodeId, toNodeId: b.nodeId });
		expect(() => core.pools.bench(admin, pool.id, { kind: 'disk' })).toThrow(/already running/);
		expect((await core.nodes.desiredState(a.token)).poolBenchTasks ?? []).toEqual([]);
		const serve = (await core.nodes.desiredState(b.token)).poolBenchTasks![0]!;
		expect(serve).toMatchObject({ kind: 'net-serve', listen: '10.47.0.3:19939' });
		heartbeat(b, { poolBenchResults: [{ taskId: serve.id, status: 'running' }] });
		const run = (await core.nodes.desiredState(a.token)).poolBenchTasks![0]!;
		expect(run).toMatchObject({ kind: 'net-run', target: '10.47.0.3:19939', streams: 4 });
		heartbeat(a, {
			poolBenchResults: [{ taskId: run.id, status: 'succeeded', rttP50Ms: 0.4, rttP99Ms: 1.2, uploadGbps: 9.1, downloadGbps: 8.7 }],
		});
		const [bench] = core.pools.get(admin, pool.id).benches;
		expect(bench).toMatchObject({ kind: 'net', status: 'succeeded', fromNodeId: a.nodeId, toNodeId: b.nodeId });
		expect(bench!.result).toMatchObject({ uploadGbps: 9.1, rttP50Ms: 0.4 });
		expect((await core.nodes.desiredState(b.token)).poolBenchTasks ?? []).toEqual([]);
	});

	test('a test nobody finishes fails after its deadline', async () => {
		const pool = core.pools.create(admin, { name: 'shared', members: members() } as never);
		core.pools.bench(admin, pool.id, { kind: 'disk' });
		expect((await core.nodes.desiredState(a.token)).poolBenchTasks![0]).toMatchObject({ kind: 'disk', poolId: pool.id });
		clock += 11 * 60_000;
		expect(core.pools.benchTasksForNode(a.nodeId)).toEqual([]);
		expect(core.pools.get(admin, pool.id).benches[0]!.status).toBe('failed');
	});
});

describe('removing a disk', () => {
	const generation = (id: string) => opened.db.select().from(diskPools).where(eq(diskPools.id, id)).get()!.generation;
	const branch = (diskId: string, drain: PoolStatus['branches'][number]['drain'], tier: 'fast' | 'bulk' = 'bulk') => ({
		diskId,
		tier,
		totalBytes: 100,
		freeBytes: 50,
		draining: drain !== null,
		drain,
	});

	test('drains it first, even on the primary, and drops it once the daemon reports it empty', async () => {
		const pool = core.pools.create(admin, { name: 'media', members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast, a.bulk] }] } as never);
		expect(() => core.pools.update(admin, pool.id, { members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [] }] } as never)).toThrow(
			/at least one disk/,
		);
		const view = core.pools.update(admin, pool.id, { members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast] }] } as never);
		expect(generation(pool.id)).toBe(2);
		expect(view.members[0]!.disks.find((disk) => disk.id === a.bulk)).toMatchObject({ draining: true, drain: null });
		const [desired] = (await core.nodes.desiredState(a.token)).pools!;
		expect(desired!.branches).toContainEqual({ diskId: a.bulk, tier: 'bulk', drain: true });
		expect(desired!.branches).toContainEqual({ diskId: a.fast, tier: 'fast' });
		// Still in the pool until it is empty: not a placement target, not free to join another pool.
		expect(core.pools.branchDiskIds().has(a.bulk)).toBe(true);
		// Resending the same membership changes nothing.
		core.pools.update(admin, pool.id, { members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast] }] } as never);
		expect(generation(pool.id)).toBe(2);

		// A report from the previous generation never removes it; progress shows on the disk.
		heartbeat(a, { poolStatus: [status(pool.id, 1, { branches: [branch(a.bulk, { remainingEntries: 0, remainingBytes: 0, done: true, blocked: [] })] })] });
		expect(core.pools.branchDiskIds().has(a.bulk)).toBe(true);
		heartbeat(a, {
			poolStatus: [status(pool.id, 2, { branches: [branch(a.bulk, { remainingEntries: 3, remainingBytes: 4096, done: false, blocked: ['db.sqlite: open'] })] })],
		});
		expect(core.pools.get(admin, pool.id).members[0]!.disks.find((disk) => disk.id === a.bulk)!.drain).toMatchObject({
			remainingEntries: 3,
			blocked: ['db.sqlite: open'],
		});
		heartbeat(a, { poolStatus: [status(pool.id, 2, { branches: [branch(a.bulk, { remainingEntries: 0, remainingBytes: 0, done: true, blocked: [] })] })] });
		expect(core.pools.branchDiskIds().has(a.bulk)).toBe(false);
		expect(generation(pool.id)).toBe(3);
		expect((await core.nodes.desiredState(a.token)).pools![0]!.branches).toEqual([{ diskId: a.fast, tier: 'fast' }]);
	});

	test('listing a draining disk again keeps it', () => {
		const pool = core.pools.create(admin, { name: 'media', members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast, a.bulk] }] } as never);
		core.pools.update(admin, pool.id, { members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast] }] } as never);
		const view = core.pools.update(admin, pool.id, { members: [{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast, a.bulk] }] } as never);
		expect(view.members[0]!.disks.every((disk) => !disk.draining)).toBe(true);
		expect(generation(pool.id)).toBe(3);
	});
});

describe('an external witness', () => {
	const storage = [
		{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast] },
		{ nodeId: b.nodeId, role: 'replica', diskIds: [b.fast] },
	];

	test('needs two storage members and no witness node, and must be a machine of its own', () => {
		const pi = { name: 'pi', host: '192.168.1.9' };
		expect(() => core.pools.create(admin, { name: 'pond', members: [storage[0]], externalWitness: pi } as never)).toThrow(/add a replica first/);
		expect(() =>
			core.pools.create(admin, { name: 'pond', members: [...storage, { nodeId: w.nodeId, role: 'witness' }], externalWitness: pi } as never),
		).toThrow(/at most one witness/);
		expect(() => core.pools.create(admin, { name: 'pond', members: storage, externalWitness: { name: 'pi', host: '10.47.0.3' } } as never)).toThrow(
			/machine of its own/,
		);
		expect(() => core.pools.create(admin, { name: 'pond', members: storage, externalWitness: { name: 'pi', host: 'pi.local' } } as never)).toThrow(
			/IP address/,
		);
	});

	test('is a peer of every storage member, shows what the primary heard, and gets an install script', async () => {
		const pool = core.pools.create(admin, { name: 'tiebreak', members: storage, externalWitness: { name: 'pi', host: '192.168.1.9' } } as never);
		const port = opened.db.select().from(diskPools).where(eq(diskPools.id, pool.id)).get()!.port;
		for (const node of [a, b]) {
			const [desired] = (await core.nodes.desiredState(node.token)).pools!;
			expect(desired!.cluster!.peers).toContainEqual({ nodeId: 'witness-pi', address: `192.168.1.9:${port}`, role: 'witness', mode: 'async' });
		}
		expect(pool.externalWitness).toEqual({ name: 'pi', host: '192.168.1.9', address: `192.168.1.9:${port}`, lastOkAt: null, error: null });
		const heard = new Date(clock).toISOString();
		heartbeat(a, { poolStatus: [status(pool.id, 1, { role: 'primary', voters: [{ nodeId: 'witness-pi', lastOkAt: heard, error: null }] })] });
		expect(core.pools.get(admin, pool.id).externalWitness!.lastOkAt).toBe(heard);

		const setup = core.pools.witnessSetup(admin, pool.id);
		expect(setup.token).toBe(core.pools.agentState(a.nodeId).tokens[pool.id]!);
		expect(setup.listen).toBe(`192.168.1.9:${port}`);
		expect(setup.unit).toContain(`ExecStart=/usr/local/bin/yoal-pool witness 192.168.1.9:${port} --token-file /etc/yoal-pool/${pool.id}.token`);
		expect(setup.script).toContain('systemctl daemon-reload && systemctl enable --now yoal-pool-witness-tiebreak.service');
		expect(setup.downloads.map((item) => item.url)).toContain(
			'https://github.com/KieranHolroyd/yoal/releases/download/v0.20.0/yoal-pool-0.20.0-linux-arm64.tar.gz',
		);
		expect(() => core.pools.witnessSetup(member, pool.id)).toThrow();

		core.pools.update(admin, pool.id, { externalWitness: null });
		expect(opened.db.select().from(diskPools).where(eq(diskPools.id, pool.id)).get()!.generation).toBe(2);
		const [after] = (await core.nodes.desiredState(a.token)).pools!;
		expect(after!.cluster!.peers.map((peer) => peer.nodeId)).toEqual([b.nodeId]);
		expect(() => core.pools.witnessSetup(admin, pool.id)).toThrow(/no external witness/);
	});
});

describe('after a failover', () => {
	const members = [
		{ nodeId: a.nodeId, role: 'primary', diskIds: [a.fast] },
		{ nodeId: b.nodeId, role: 'replica', mode: 'sync', diskIds: [b.fast] },
		{ nodeId: w.nodeId, role: 'witness' },
	];
	const withPool = (node: typeof a, poolId: string) => inventory([...mountsOf.get(node.nodeId)!, { sourceKey: `pool:${poolId}`, mountPath: '/mnt/yoal-pools/shared', fsType: 'fuse' }]);

	test('the pool disk and what is stored on it follow the member that holds the lease', async () => {
		const pool = core.pools.create(admin, { name: 'shared', members } as never);
		heartbeat(a, { volumes: withPool(a, pool.id), poolStatus: [status(pool.id, 1, { role: 'primary', epoch: 1 })] });
		heartbeat(b, { volumes: withPool(b, pool.id), poolStatus: [status(pool.id, 1, { role: 'replica', epoch: 1 })] });
		const diskId = core.pools.get(admin, pool.id).diskId!;
		expect(core.disks.byId(diskId)!.nodeId).toBe(a.nodeId);
		const db = core.databases.create(admin, { name: 'orders', memoryMb: 128, storage: 'pool-shared' });
		expect(db.nodeId).toBe(a.nodeId);

		// b wins the lease while a is merely late: nothing moves yet.
		clock += 30_000;
		heartbeat(b, { volumes: withPool(b, pool.id), poolStatus: [status(pool.id, 1, { role: 'primary', epoch: 2 })] });
		expect(core.pools.get(admin, pool.id).failover).toBeNull();
		const tick = (automatic: boolean) => core.pools.failoverTick({ now: clock, lost: (id) => id === a.nodeId && clock > 0, automatic, fenced: (write) => write() });

		// a stays silent past the grace period.
		clock += 150_000;
		heartbeat(b, { volumes: withPool(b, pool.id), poolStatus: [status(pool.id, 1, { role: 'primary', epoch: 2 })] });
		heartbeat(w, { poolStatus: [status(pool.id, 1, { role: 'witness', mounted: false })] });
		const view = core.pools.get(admin, pool.id);
		expect(view.failover).toMatchObject({ fromNodeId: a.nodeId, toNodeId: b.nodeId, automatic: false });
		expect(view.members.find((m) => m.nodeId === b.nodeId)!.acting).toBe(true);
		// Without automatic failover the controller only pages.
		expect(tick(false).find((alert) => alert.key === `pool:${pool.id}:failover`)).toMatchObject({ severity: 'critical' });
		expect(core.disks.byId(diskId)!.nodeId).toBe(a.nodeId);

		// A person (or the controller with failover on) moves it.
		expect(() => core.pools.follow(member, pool.id)).toThrow();
		const report = core.pools.follow(admin, pool.id);
		expect(report).toMatchObject({ from: a.nodeId, to: b.nodeId, databases: ['orders'], skipped: [] });
		expect(core.disks.byId(diskId)).toMatchObject({ nodeId: b.nodeId, mountPath: '/mnt/yoal-pools/shared' });
		const moved = core.databases.get(admin, 'orders');
		expect(moved.nodeId).toBe(b.nodeId);
		const desiredB = await core.nodes.desiredState(b.token);
		expect(desiredB.volumes.some((volume) => volume.id === diskId)).toBe(true);
		expect((await core.nodes.desiredState(a.token)).volumes.some((volume) => volume.id === diskId)).toBe(false);
		expect(core.pools.get(admin, pool.id).failover).toBeNull();
		expect(() => core.pools.follow(admin, pool.id)).toThrow(/already served/);
		expect(tick(true).find((alert) => alert.key === `pool:${pool.id}:failover`)?.status).toBe('resolved');
	});

	test('with automatic failover the controller moves it on its own', () => {
		const pool = core.pools.create(admin, { name: 'shared', members } as never);
		heartbeat(a, { volumes: withPool(a, pool.id), poolStatus: [status(pool.id, 1, { role: 'primary', epoch: 1 })] });
		const diskId = core.pools.get(admin, pool.id).diskId!;
		// a answers again, but as a replica: it lost the lease to b.
		heartbeat(b, { volumes: withPool(b, pool.id), poolStatus: [status(pool.id, 1, { role: 'primary', epoch: 2 })] });
		heartbeat(a, { volumes: withPool(a, pool.id), poolStatus: [status(pool.id, 1, { role: 'replica', epoch: 2 })] });
		const alerts = core.pools.failoverTick({ now: clock, lost: () => false, automatic: true, fenced: (write) => write() });
		expect(alerts.find((alert) => alert.key === `pool:${pool.id}:failover`)).toMatchObject({ severity: 'warning', title: expect.stringContaining('moved to bravo') });
		expect(core.disks.byId(diskId)!.nodeId).toBe(b.nodeId);
	});
});

describe('hostFor', () => {
	test('takes IP literals only, from the overlay or the LAN endpoint', () => {
		expect(hostFor({ privateAddress: '10.47.0.2', lanEndpoint: null }, 'overlay')).toBe('10.47.0.2');
		expect(hostFor({ privateAddress: '10.47.0.2/16', lanEndpoint: null }, 'overlay')).toBe('10.47.0.2');
		expect(hostFor({ privateAddress: null, lanEndpoint: '192.168.1.5:51820' }, 'private')).toBe('192.168.1.5');
		expect(hostFor({ privateAddress: null, lanEndpoint: '[fd00::5]:51820' }, 'private')).toBe('fd00::5');
		expect(hostFor({ privateAddress: null, lanEndpoint: 'nas.lan:51820' }, 'private')).toBeNull();
		expect(hostFor({ privateAddress: null, lanEndpoint: null }, 'overlay')).toBeNull();
	});
});
