import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { promises as fs, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { signManifest } from '../../../scripts/update-self/signing.ts';
import {
	assertAddress,
	parseDaemonStatus,
	parseDiskReport,
	parseNetReport,
	parsePoolApply,
	parsePoolBench,
	PoolInstaller,
	PoolManager,
	renderPoolConfig,
	type PoolCommandRunner,
	type PoolDesired,
	type PoolPaths,
} from './pools.ts';
import { ValidationError } from './validate.ts';

const ID = 'dpl_0123456789abcdef01234567';
const ID2 = 'dpl_fedcba9876543210fedcba98';
const TOKEN = 'x'.repeat(43);

function pool(patch: Partial<PoolDesired> = {}): PoolDesired {
	return {
		id: ID,
		name: 'media',
		role: 'primary',
		generation: 1,
		release: { version: '0.20.0', repo: 'owner/yoal' },
		branches: [
			{ diskId: 'dsk_fast', tier: 'fast' },
			{ diskId: 'dsk_bulk', tier: 'bulk' },
		],
		tiering: {
			enabled: true,
			fastHighWatermark: 0.85,
			fastLowWatermark: 0.7,
			promoteAfterHits: 2,
			minResidencySeconds: 600,
			moverRateMBps: 200,
		},
		minFreeGb: 10,
		cluster: null,
		...patch,
	};
}

const cluster = (role: 'primary' | 'replica' = 'primary'): PoolDesired['cluster'] => ({
	listen: '10.47.0.2:19940',
	leaseSeconds: 10,
	syncTimeoutSeconds: 5,
	peers: [
		{ nodeId: role === 'primary' ? 'node_b' : 'node_a', address: '10.47.0.3:19940', role: 'storage', mode: 'sync' },
		{ nodeId: 'node_w', address: '[fd00::4]:19940', role: 'witness', mode: 'async' },
	],
});

describe('request parsing', () => {
	test('accepts a pool and its token', () => {
		const parsed = parsePoolApply({ nodeId: 'node_a', pools: [pool({ cluster: cluster() })], tokens: { [ID]: TOKEN } });
		expect(parsed.pools[0]!.cluster!.peers).toHaveLength(2);
		expect(parsed.tokens[ID]).toBe(TOKEN);
	});

	test('refuses what would let the wire choose paths, names or ports', () => {
		const bad = (body: unknown) => expect(() => parsePoolApply(body)).toThrow(ValidationError);
		bad({ nodeId: 'node_a', pools: [], extra: 1 });
		bad({ nodeId: '../etc', pools: [] });
		bad({ nodeId: 'node_a', pools: [pool({ name: '../../etc' as never })] });
		bad({ nodeId: 'node_a', pools: [pool({ branches: [{ diskId: '/dev/sda', tier: 'fast' }] })] });
		bad({ nodeId: 'node_a', pools: [pool({ branches: [] })] });
		bad({ nodeId: 'node_a', pools: [pool({ role: 'witness', cluster: cluster() })], tokens: { [ID]: TOKEN } });
		bad({ nodeId: 'node_a', pools: [pool({ role: 'replica' })] });
		bad({ nodeId: 'node_a', pools: [pool({ cluster: cluster() })] });
		bad({ nodeId: 'node_a', pools: [pool({ cluster: { ...cluster()!, listen: 'nas.lan:19940' } })], tokens: { [ID]: TOKEN } });
		bad({ nodeId: 'node_a', pools: [pool({ cluster: { ...cluster()!, listen: '10.0.0.1:22' } })], tokens: { [ID]: TOKEN } });
		bad({ nodeId: 'node_a', pools: [pool(), pool({ id: ID2 })] });
		bad({ nodeId: 'node_a', pools: [pool()], tokens: { [ID]: 'short' } });
		bad({
			nodeId: 'node_a',
			pools: [pool({ tiering: { ...pool().tiering, fastLowWatermark: 0.9, fastHighWatermark: 0.8 } })],
		});
	});

	test('addresses are IP literals with a port in range', () => {
		expect(assertAddress('10.47.0.2:19940', 'x', [19940, 19999])).toEqual({ host: '10.47.0.2', port: 19940 });
		expect(assertAddress('[fd00::4]:19941', 'x', [19940, 19999]).host).toBe('[fd00::4]');
		expect(() => assertAddress('300.1.1.1:19940', 'x', [19940, 19999])).toThrow();
		expect(() => assertAddress('[nas]:19940', 'x', [19940, 19999])).toThrow();
	});

	test('network speed tests need the token and the bench port', () => {
		const serve = { kind: 'net-serve', id: 't1-serve', poolId: ID, listen: '10.47.0.3:19939', seconds: 90 };
		expect(parsePoolBench({ task: serve, token: TOKEN }).token).toBe(TOKEN);
		expect(() => parsePoolBench({ task: serve })).toThrow(/token/);
		expect(() => parsePoolBench({ task: { ...serve, listen: '10.47.0.3:22' }, token: TOKEN })).toThrow(ValidationError);
		expect(parsePoolBench({ task: { kind: 'disk', id: 't2', poolId: ID, sizeMb: 512, seconds: 5 } }).token).toBeNull();
	});
});

describe('rendering', () => {
	const paths: PoolPaths = {
		root: '/opt/yoal/pool',
		configDir: '/etc/yoal/pools',
		stateRoot: '/var/lib/yoal-pool',
		mountRoot: '/mnt/yoal-pools',
		unitDir: '/etc/systemd/system',
		systemctl: '/usr/bin/systemctl',
	};

	test('a clustered replica gets its branches, tiering and peers', () => {
		const text = renderPoolConfig({
			pool: pool({ role: 'replica', cluster: cluster('replica') }),
			nodeId: 'node_b',
			branches: [{ diskId: 'dsk_fast', tier: 'fast', path: '/mnt/yoal-disks/ssd/yoal/pool/' + ID }],
			paths,
		});
		expect(text).toContain('mount = "/mnt/yoal-pools/media"');
		expect(text).toContain(`fsname = "yoal-pool:${ID}"`);
		expect(text).toContain(`state_dir = "/var/lib/yoal-pool/${ID}"`);
		expect(text).toContain(`[[branch]]\nname = "dsk_fast"\npath = "/mnt/yoal-disks/ssd/yoal/pool/${ID}"\ntier = "fast"`);
		expect(text).toContain('[placement]\nmin_free = "10GiB"');
		expect(text).toContain('min_residency = "600s"\nmover_rate = "200MiB"');
		expect(text).toContain(`[cluster]\nnode = "node_b"\nlisten = "10.47.0.2:19940"\ntoken_file = "/etc/yoal/pools/${ID}.token"\nrole = "replica"`);
		expect(text).toContain('[[cluster.peer]]\nnode = "node_w"\naddr = "[fd00::4]:19940"\nrole = "witness"\nmode = "async"');
		expect(text).not.toContain(TOKEN);
	});

	test('a draining disk is marked, and only that one', () => {
		const text = renderPoolConfig({
			pool: pool(),
			nodeId: 'node_a',
			branches: [
				{ diskId: 'dsk_fast', tier: 'fast', path: '/mnt/a/yoal/pool/' + ID },
				{ diskId: 'dsk_bulk', tier: 'bulk', path: '/mnt/b/yoal/pool/' + ID, drain: true },
			],
			paths,
		});
		expect(text).toContain(`name = "dsk_bulk"\npath = "/mnt/b/yoal/pool/${ID}"\ntier = "bulk"\ndrain = true`);
		expect(text.match(/drain = true/g)).toHaveLength(1);
	});
});

describe('draining on the wire', () => {
	const apply = (branches: unknown[]) => parsePoolApply({ nodeId: 'node_a', pools: [{ ...pool(), branches }], tokens: {} });

	test('drain is true or absent, and a pool keeps one disk that is not draining', () => {
		expect(apply([{ diskId: 'dsk_fast', tier: 'fast' }, { diskId: 'dsk_bulk', tier: 'bulk', drain: true }]).pools[0]!.branches).toEqual([
			{ diskId: 'dsk_fast', tier: 'fast' },
			{ diskId: 'dsk_bulk', tier: 'bulk', drain: true },
		]);
		expect(() => apply([{ diskId: 'dsk_fast', tier: 'fast', drain: false }])).toThrow(ValidationError);
		expect(() => apply([{ diskId: 'dsk_fast', tier: 'fast', drain: true }])).toThrow(/not be draining/);
	});

	test('the daemon reports drain progress and the voters it heard', () => {
		const parsed = parseDaemonStatus(
			JSON.stringify({
				ok: true,
				branches: [
					{ name: 'dsk_bulk', total_bytes: 10, free_bytes: 5, draining: true, drain: { remaining_entries: 2, remaining_bytes: 99, done: false, blocked: ['a: open'] } },
				],
				cluster: {
					role: 'primary',
					epoch: 3,
					replicas: [{ node: 'node_b', acked: 9, durable: 7, behind_ops: 1 }],
					voters: { 'witness-pi': { last_ok: 1_764_324_000, error: null }, node_b: { last_ok: 0, error: 'connection refused' } },
				},
			}),
			{ branches: [{ diskId: 'dsk_bulk', tier: 'bulk', drain: true }] },
		);
		expect(parsed.branches).toEqual([
			{ diskId: 'dsk_bulk', tier: 'bulk', totalBytes: 10, freeBytes: 5, draining: true, drain: { remainingEntries: 2, remainingBytes: 99, done: false, blocked: ['a: open'] } },
		]);
		expect(parsed.replicas).toEqual([{ nodeId: 'node_b', ackedOps: 9, behindOps: 1, durableOps: 7 }]);
		expect(parsed.voters).toEqual([
			{ nodeId: 'witness-pi', lastOkAt: '2025-11-28T10:00:00.000Z', error: null },
			{ nodeId: 'node_b', lastOkAt: null, error: 'connection refused' },
		]);
	});
});

describe('the manager', () => {
	let root: string;
	let paths: PoolPaths;
	let active: Set<string>;
	let calls: string[][];
	let mounted: Set<string>;
	let statusReply: string;
	let binary: string;

	const runner: PoolCommandRunner = async (argv) => {
		calls.push(argv);
		if (argv[0] === paths.systemctl) {
			const [verb, ...rest] = argv.slice(1);
			const unit = rest.at(-1)!;
			if (verb === 'is-active') return { code: active.has(unit) ? 0 : 3, stdout: '', stderr: '' };
			if (verb === 'is-failed') return { code: 1, stdout: '', stderr: '' };
			if (verb === 'start' || verb === 'restart') active.add(unit);
			if (verb === 'stop') active.delete(unit);
			return { code: 0, stdout: '', stderr: '' };
		}
		if (argv[1] === 'status') return { code: 0, stdout: statusReply, stderr: '' };
		if (argv[1] === 'bench' && argv[2] === 'disk')
			return { code: 0, stdout: JSON.stringify({ direct: true, seq_write_mbps: 800.123, seq_read_mbps: 1400, rand_read_iops: 15000, flush_p50_ms: 2.4, flush_p99_ms: 5 }), stderr: '' };
		return { code: 0, stdout: '{}', stderr: '' };
	};

	function manager() {
		return new PoolManager({
			paths,
			installer: new PoolInstaller({ root: paths.root, override: binary }),
			registry: async () => ({
				dsk_fast: { mountPath: join(root, 'disks/ssd'), sourceKey: 'fs:ssd', fsType: 'ext4' },
				dsk_bulk: { mountPath: join(root, 'disks/hdd'), sourceKey: 'fs:hdd', fsType: 'ext4' },
			}),
			verify: async ({ sourceKey }) =>
				mounted.has(sourceKey)
					? { ok: true, mountPath: null, sourceKey, message: null }
					: { ok: false, mountPath: null, sourceKey: null, message: 'nothing is mounted there' },
			runner,
		});
	}

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), 'yoal-pools-helper-'));
		paths = {
			root: join(root, 'opt/yoal/pool'),
			configDir: join(root, 'etc/yoal/pools'),
			stateRoot: join(root, 'var/lib/yoal-pool'),
			mountRoot: join(root, 'mnt/yoal-pools'),
			unitDir: join(root, 'etc/systemd/system'),
			systemctl: '/usr/bin/systemctl',
		};
		active = new Set();
		calls = [];
		mounted = new Set(['fs:ssd', 'fs:hdd']);
		binary = join(root, 'yoal-pool-dev');
		writeFileSync(binary, '#!/bin/sh\n');
		statusReply = JSON.stringify({
			ok: true,
			passthrough: true,
			open_files: 3,
			tracked_files: 10,
			mover: { promoted: 1, demoted: 2, aborted: 0, failed: 0, bytes: 4096, last_run: 1_764_324_000, last_error: null },
			branches: [
				{ name: 'dsk_fast', total_bytes: 1000, free_bytes: 400 },
				{ name: 'dsk_bulk', total_bytes: 5000, free_bytes: 4000 },
				{ name: 'stray', total_bytes: 1, free_bytes: 1 },
			],
			cluster: null,
		});
	});
	afterEach(async () => fs.rm(root, { recursive: true, force: true }));

	const unit = `yoal-pool@${ID}.service`;
	const starts = () => calls.filter((argv) => argv[0] === paths.systemctl && (argv[1] === 'start' || argv[1] === 'restart'));

	test('writes the config, the units and the branch directories, then starts the pool once', async () => {
		const helper = manager();
		const [status] = await helper.apply({ nodeId: 'node_a', pools: [pool()], tokens: {} });
		expect(status).toMatchObject({ poolId: ID, state: 'running', mounted: true, role: 'single', openFiles: 3, version: '0.20.0' });
		expect(status!.branches).toEqual([
			{ diskId: 'dsk_fast', tier: 'fast', totalBytes: 1000, freeBytes: 400, draining: false, drain: null },
			{ diskId: 'dsk_bulk', tier: 'bulk', totalBytes: 5000, freeBytes: 4000, draining: false, drain: null },
		]);
		expect(status!.mover).toMatchObject({ promoted: 1, demoted: 2, bytes: 4096 });
		const config = await fs.readFile(join(paths.configDir, `${ID}.toml`), 'utf8');
		expect(config).toContain(`path = "${join(root, 'disks/ssd/yoal/pool', ID)}"`);
		expect(((await fs.stat(join(paths.configDir, `${ID}.toml`))).mode & 0o777).toString(8)).toBe('600');
		expect((await fs.stat(join(root, 'disks/hdd/yoal/pool', ID))).isDirectory()).toBe(true);
		expect(await fs.readlink(join(paths.root, 'by-pool', ID, 'yoal-pool'))).toBe(join(paths.root, '0.20.0', 'yoal-pool'));
		expect(await fs.readlink(join(paths.root, '0.20.0', 'yoal-pool'))).toBe(binary);
		const unitText = await fs.readFile(join(paths.unitDir, 'yoal-pool@.service'), 'utf8');
		expect(unitText).toContain(`ExecStart=${paths.root}/by-pool/%i/yoal-pool mount -c ${paths.configDir}/%i.toml`);
		expect(unitText).not.toContain('[Install]');
		expect(starts()).toEqual([[paths.systemctl, 'start', unit]]);

		// Unchanged and running: no restart. A new generation: one restart.
		await helper.apply({ nodeId: 'node_a', pools: [pool()], tokens: {} });
		expect(starts()).toHaveLength(1);
		await helper.apply({ nodeId: 'node_a', pools: [pool({ generation: 2 })], tokens: {} });
		expect(starts().at(-1)).toEqual([paths.systemctl, 'restart', unit]);
		// A stopped daemon is started again.
		active.clear();
		await helper.apply({ nodeId: 'node_a', pools: [pool({ generation: 2 })], tokens: {} });
		expect(starts().at(-1)).toEqual([paths.systemctl, 'start', unit]);
	});

	test('never creates a branch directory on a disk that is not mounted', async () => {
		mounted.delete('fs:hdd');
		const [status] = await manager().apply({ nodeId: 'node_a', pools: [pool()], tokens: {} });
		expect(status).toMatchObject({ state: 'failed', mounted: false });
		expect(status!.error).toContain('dsk_bulk is not mounted');
		expect(await fs.stat(join(root, 'disks/hdd/yoal')).catch(() => null)).toBeNull();
		expect(starts()).toEqual([]);
	});

	test('a removed pool is stopped and forgotten; its files stay', async () => {
		const helper = manager();
		await helper.apply({ nodeId: 'node_a', pools: [pool()], tokens: {} });
		await fs.writeFile(join(root, 'disks/ssd/yoal/pool', ID, 'keep.txt'), 'data');
		expect(await helper.apply({ nodeId: 'node_a', pools: [], tokens: {} })).toEqual([]);
		expect(calls).toContainEqual([paths.systemctl, 'stop', unit]);
		expect(await fs.readdir(paths.configDir)).toEqual([]);
		expect(await fs.readFile(join(root, 'disks/ssd/yoal/pool', ID, 'keep.txt'), 'utf8')).toBe('data');
		// A fresh helper (after a restart) still finds and removes a pool it did not apply itself.
		await helper.apply({ nodeId: 'node_a', pools: [pool()], tokens: {} });
		await manager().apply({ nodeId: 'node_a', pools: [], tokens: {} });
		expect(await fs.readdir(paths.configDir)).toEqual([]);
	});

	test('a clustered member gets its token file; a witness runs the witness unit', async () => {
		const helper = manager();
		await helper.apply({ nodeId: 'node_a', pools: [pool({ cluster: cluster() })], tokens: { [ID]: TOKEN } });
		expect(await fs.readFile(join(paths.configDir, `${ID}.token`), 'utf8')).toBe(`${TOKEN}\n`);
		const witness = pool({ id: ID2, name: 'tiebreak', role: 'witness', branches: [], cluster: cluster() });
		const statuses = await helper.apply({ nodeId: 'node_w', pools: [witness], tokens: { [ID2]: TOKEN } });
		expect(statuses[0]).toMatchObject({ poolId: ID2, state: 'running', role: 'witness' });
		expect(starts().at(-1)).toEqual([paths.systemctl, 'start', `yoal-pool-witness@${ID2}.service`]);
		const env = await fs.readFile(join(paths.configDir, `${ID2}.env`), 'utf8');
		expect(env).toContain('YOAL_POOL_LISTEN=10.47.0.2:19940');
		expect(await fs.stat(join(paths.configDir, `${ID2}.toml`)).catch(() => null)).toBeNull();
		// The first pool was dropped from this node's list, so it stopped.
		expect(calls).toContainEqual([paths.systemctl, 'stop', unit]);
	});

	test('runs a disk speed test through the mount and cleans up after it', async () => {
		const helper = manager();
		await helper.apply({ nodeId: 'node_a', pools: [pool()], tokens: {} });
		const result = await helper.bench({ kind: 'disk', id: 't1', poolId: ID, sizeMb: 256, seconds: 3 }, null);
		expect(result).toMatchObject({ direct: true, seqWriteMBps: 800.12, randReadIops: 15000, flushP50Ms: 2.4 });
		const call = calls.find((argv) => argv[1] === 'bench')!;
		expect(call.slice(2, 3)).toEqual(['disk']);
		expect(call[3]!.startsWith(join(paths.mountRoot, 'media', '.yoal-bench-'))).toBe(true);
		expect(call.slice(4)).toEqual(['--size', '256MiB', '--seconds', '3']);
		expect((await fs.readdir(join(paths.mountRoot, 'media'))).filter((name) => name.startsWith('.yoal-bench'))).toEqual([]);
		await expect(helper.bench({ kind: 'disk', id: 't2', poolId: ID2, sizeMb: 256, seconds: 3 }, null)).rejects.toThrow(/not applied/);
	});
});

describe('parsing the daemon', () => {
	test('a replica reports lag and the primary it follows', () => {
		const parsed = parseDaemonStatus(
			JSON.stringify({ ok: true, branches: [], mover: null, cluster: { role: 'replica', epoch: 4, following: 'node_a', behind_ops: 12, last_heard: 1_764_324_000, replicas: null, degraded: [] } }),
			{ branches: [] },
		);
		expect(parsed).toMatchObject({ role: 'replica', epoch: 4, following: 'node_a', behindOps: 12, lastHeardAt: '2025-11-28T10:00:00.000Z' });
		expect(parseDaemonStatus('not json', { branches: [] }).state).toBe('starting');
		expect(parseDaemonStatus(JSON.stringify({ ok: false, error: 'mounting' }), { branches: [] }).error).toBe('mounting');
	});

	test('a primary reports each replica and the degraded ones', () => {
		const parsed = parseDaemonStatus(
			JSON.stringify({ ok: true, cluster: { role: 'primary', epoch: 2, replicas: [{ node: 'node_b', acked: 90, behind_ops: 10 }], degraded: ['node_b'] } }),
			{ branches: [] },
		);
		expect(parsed.replicas).toEqual([{ nodeId: 'node_b', ackedOps: 90, behindOps: 10, durableOps: null }]);
		expect(parsed.degraded).toEqual(['node_b']);
		expect(parsed.behindOps).toBeNull();
	});

	test('bench reports', () => {
		expect(parseNetReport(JSON.stringify({ rtt_p50_ms: 0.123, rtt_p99_ms: 1, upload_gbps: 9.456, download_gbps: 8 }))).toMatchObject({
			rttP50Ms: 0.12,
			uploadGbps: 9.46,
			seqWriteMBps: null,
		});
		expect(parseDiskReport(JSON.stringify({ direct: false, seq_write_mbps: -1 })).seqWriteMBps).toBeNull();
	});
});

describe('the installer', () => {
	const keys = generateKeyPairSync('ed25519');
	const privatePem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
	const trusted = (): Map<string, KeyObject> => new Map([['test', createPublicKey(keys.publicKey.export({ type: 'spki', format: 'pem' }))]]);
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'yoal-pool-install-'));
	});
	afterEach(async () => fs.rm(root, { recursive: true, force: true }));

	function serve(input: { entries?: string[]; tamper?: boolean; noPool?: boolean; repo?: string } = {}) {
		const archive = new TextEncoder().encode('fake tarball bytes');
		const file = 'yoal-pool-0.20.0-linux-amd64.tar.gz';
		const sha256 = createHash('sha256').update(archive).digest('hex');
		const manifest = {
			schema: 1,
			version: '0.20.0',
			commit: 'a'.repeat(40),
			repo: input.repo ?? 'owner/yoal',
			channel: 'stable',
			createdAt: new Date().toISOString(),
			updaterVersion: null,
			minUpdater: null,
			hookProtocol: 1,
			artifacts: {},
			...(input.noPool ? {} : { poolArtifacts: { 'linux-amd64': { file, sha256: input.tamper ? '0'.repeat(64) : sha256, size: archive.length } } }),
		};
		const bytes = new TextEncoder().encode(JSON.stringify(manifest));
		const signature = signManifest(bytes, privatePem);
		const fetchImpl = (async (url: string) => {
			if (url.endsWith('/manifest.json')) return new Response(bytes);
			if (url.endsWith('/manifest.json.sig')) return new Response(signature);
			if (url.endsWith(`/${file}`)) return new Response(archive);
			return new Response('missing', { status: 404 });
		}) as unknown as typeof fetch;
		return new PoolInstaller({
			root,
			fetch: fetchImpl,
			trustedKeys: trusted,
			platform: () => 'linux-amd64',
			list: async () => input.entries ?? ['yoal-pool'],
			extract: async (_archive, dest) => fs.writeFile(join(dest, 'yoal-pool'), 'binary'),
		});
	}

	test('installs a signed release once, then reuses it', async () => {
		const installer = serve();
		const path = await installer.ensure({ version: '0.20.0', repo: 'owner/yoal' });
		expect(path).toBe(join(root, '0.20.0', 'yoal-pool'));
		expect(await fs.readFile(path, 'utf8')).toBe('binary');
		expect(((await fs.stat(path)).mode & 0o777).toString(8)).toBe('755');
		expect(await installer.ensure({ version: '0.20.0', repo: 'owner/yoal' })).toBe(path);
	});

	test('refuses a tampered, mislabelled or overfull artifact, and a release without one', async () => {
		await expect(serve({ tamper: true }).ensure({ version: '0.20.0', repo: 'owner/yoal' })).rejects.toThrow(/checksum/);
		await expect(serve({ entries: ['yoal-pool', 'extra'] }).ensure({ version: '0.20.0', repo: 'owner/yoal' })).rejects.toThrow(/exactly yoal-pool/);
		await expect(serve({ repo: 'evil/yoal' }).ensure({ version: '0.20.0', repo: 'owner/yoal' })).rejects.toThrow(/is for evil\/yoal/);
		await expect(serve({ noPool: true }).ensure({ version: '0.20.0', repo: 'owner/yoal' })).rejects.toThrow(/predates disk pools/);
		expect(await fs.stat(join(root, '0.20.0', 'yoal-pool')).catch(() => null)).toBeNull();
	});
});

describe('the volume inventory', () => {
	const entry = (source: string, options: string) => ({
		mountPath: '/mnt/yoal-pools/media',
		source,
		fsType: 'fuse',
		uuid: null,
		label: null,
		sizeBytes: 100,
		freeBytes: 50,
		options,
	});

	test('names a pool mounted by root by its id, and ignores look-alikes', async () => {
		const { inventoryFrom } = await import('./volumes.ts');
		const root = 'rw,nosuid,nodev,relatime,user_id=0,group_id=0,default_permissions,allow_other';
		expect(inventoryFrom([entry(`yoal-pool:${ID}`, root)], []).mounts[0]?.sourceKey).toBe(`pool:${ID}`);
		expect(inventoryFrom([entry(`yoal-pool:${ID}`, root.replace('user_id=0', 'user_id=1000'))], []).mounts).toEqual([]);
		expect(inventoryFrom([entry('sshfs#me@host:/', root)], []).mounts).toEqual([]);
		expect(inventoryFrom([entry('yoal-pool:dpl_short', root)], []).mounts).toEqual([]);
	});
});
