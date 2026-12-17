import { afterEach, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SystemdDriver, type CommandRunner, type RunResult } from './systemd.ts';
import { parseWorkload, type WorkloadActivation, type WorkloadDesired } from './validate.ts';

const SHA = 'a'.repeat(64);
const directories: string[] = [];

class FakeRunner implements CommandRunner {
	calls: string[][] = [];
	show = '';
	journal = '';
	/** `podman network inspect` output; empty means the container is not attached yet. */
	network = '';
	/** `podman ps --all --format {{.Names}}` output, one name per line. */
	containers = '';

	/** Result for `systemctl <verb> …`, keyed by verb, instead of success. */
	fail: Record<string, RunResult> = {};

	async run(argv: string[]): Promise<RunResult> {
		this.calls.push(argv);
		const failure = argv[0]?.endsWith('systemctl') ? this.fail[argv[1] ?? ''] : undefined;
		if (failure) return failure;
		if (argv[1] === 'show') return { code: 0, stdout: this.show, stderr: '' };
		if (argv[0]?.includes('journalctl')) return { code: 0, stdout: this.journal, stderr: '' };
		if (argv[1] === 'network' && argv[2] === 'inspect') return { code: 0, stdout: this.network, stderr: '' };
		if (argv[0]?.endsWith('podman') && argv[1] === 'ps') return { code: 0, stdout: this.containers, stderr: '' };
		return { code: 0, stdout: '', stderr: '' };
	}

	count(command: string): number {
		return this.calls.filter((argv) => argv[1] === command).length;
	}
}

interface Fixture {
	root: string;
	releaseDir: string;
	driver: SystemdDriver;
	runner: FakeRunner;
	unitDir: string;
	quadletDir: string;
	runtimeDir: string;
	stateDir: string;
	volumeRegistryFile: string;
	chowns: Array<[string, number, number]>;
}

async function fixture(
	options: {
		packageJson?: boolean;
		databaseTlsGenerator?: import('./tls.ts').DatabaseTlsGenerator;
		containerSubids?: import('./userns.ts').SubidFiles;
	} = {},
): Promise<Fixture> {
	const root = await fs.mkdtemp(join(tmpdir(), 'yoal-helper-systemd-'));
	directories.push(root);
	const unitDir = join(root, 'units');
	const quadletDir = join(root, 'quadlet');
	const runtimeDir = join(root, 'run');
	const stateDir = join(root, 'state');
	const releases = join(root, 'releases');
	const releaseDir = join(releases, SHA);
	await fs.mkdir(releaseDir, { recursive: true });
	if (options.packageJson !== false) await fs.writeFile(join(releaseDir, 'package.json'), '{"name":"app"}');

	const runner = new FakeRunner();
	const chowns: Array<[string, number, number]> = [];
	const driver = new SystemdDriver({
		chown: async (path, uid, gid) => {
			chowns.push([path, uid, gid]);
		},
		runner,
		unitDir,
		quadletDir,
		runtimeDir,
		stateDir,
		releaseDirs: [releases],
		volumeRegistryFile: join(root, 'volumes.json'),
		bunPath: '/usr/local/bin/bun',
		socketMode: '0660',
		socketGroup: 'caddy',
		...(options.databaseTlsGenerator ? { databaseTlsGenerator: options.databaseTlsGenerator } : {}),
		...(options.containerSubids ? { containerSubids: options.containerSubids } : {}),
	});
	return {
		root,
		releaseDir,
		driver,
		runner,
		unitDir,
		quadletDir,
		runtimeDir,
		stateDir,
		volumeRegistryFile: join(root, 'volumes.json'),
		chowns,
	};
}

function workload(overrides: Record<string, unknown> = {}): WorkloadDesired {
	return parseWorkload({
		id: 'wld_abc123',
		projectId: 'prj_abc123',
		projectSlug: 'my-app',
		deploymentId: 'dep_abc123',
		runtime: 'process',
		status: 'running',
		release: SHA,
		upstream: 'unix//run/yoal-workloads/prj_abc123.sock',
		memoryMb: 256,
		cpus: 1,
		port: 3000,
		healthPath: '/health',
		socketActivation: true,
		activationVersion: 'b'.repeat(64),
		env: { NODE_ENV: 'production' },
		secrets: [],
		dataSizeMb: null,
		...overrides,
	});
}

function activation(overrides: Record<string, unknown> = {}): WorkloadActivation {
	return {
		workloadId: 'wld_abc123',
		activationVersion: 'b'.repeat(64),
		env: { NODE_ENV: 'production', DATABASE_URL: 'postgres://secret' },
		files: {},
		...overrides,
	};
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('apply', () => {
	test('installs a hardened process unit, env file and secret files', async () => {
		const f = await fixture();
		f.runner.show = 'ActiveState=active\nSubState=running\nNRestarts=0\nMemoryCurrent=1048576\nResult=success\n';
		const desired = workload({ secrets: [{ name: 'TLS_KEY', delivery: 'file' }] });
		const status = await f.driver.apply(
			desired,
			activation({ files: { TLS_KEY: '-----BEGIN KEY-----\nabc\n-----END KEY-----\n' } }),
		);

		const service = await fs.readFile(join(f.unitDir, 'yoal-workload-wld_abc123.service'), 'utf8');
		expect(service).toContain(`WorkingDirectory=${f.releaseDir}`);
		expect(service).toContain('ExecStart="/usr/local/bin/bun" "run" "start"');
		expect(service).toContain('LoadCredential=TLS_KEY:' + join(f.runtimeDir, 'wld_abc123/secrets/TLS_KEY'));

		const socket = await fs.readFile(join(f.unitDir, 'yoal-workload-wld_abc123.socket'), 'utf8');
		expect(socket).toContain(`ListenStream=${join(f.runtimeDir, 'prj_abc123.sock')}`);

		const envFile = join(f.runtimeDir, 'wld_abc123/env');
		const env = await fs.readFile(envFile, 'utf8');
		expect(env).toContain('DATABASE_URL="postgres://secret"');
		expect((await fs.stat(envFile)).mode & 0o777).toBe(0o400);

		const secretPath = join(f.runtimeDir, 'wld_abc123/secrets/TLS_KEY');
		expect(await fs.readFile(secretPath, 'utf8')).toContain('BEGIN KEY');
		expect((await fs.stat(secretPath)).mode & 0o777).toBe(0o400);

		expect(status.status).toBe('running');
		expect(status.memoryBytes).toBe(1_048_576);
		expect(f.runner.calls).toContainEqual([
			'/usr/bin/systemctl',
			'enable',
			'yoal-workload-wld_abc123.socket',
		]);
		expect(f.runner.calls).toContainEqual([
			'/usr/bin/systemctl',
			'restart',
			'yoal-workload-wld_abc123.service',
		]);
	});

	test('honours an explicit command and rejects undeclared secret files', async () => {
		const f = await fixture();
		await f.driver.apply(workload({ command: ['/opt/bin/app', '--serve'] }), activation());
		const unit = await fs.readFile(join(f.unitDir, 'yoal-workload-wld_abc123.service'), 'utf8');
		expect(unit).toContain('ExecStart="/opt/bin/app" "--serve"');

		await expect(
			f.driver.apply(workload(), activation({ files: { EXTRA: 'x' } })),
		).rejects.toThrow(/not a file secret/);
	});
});

describe('platform logs', () => {
	test('refuses a unit outside the allow-list without running journalctl', async () => {
		const f = await fixture();
		for (const unit of ['sshd', 'yoal-workload-wld_abc123', 'caddy.service', '../yoal-agent', 'constructor'])
			await expect(f.driver.platformLogs(unit)).rejects.toThrow('platform log unit');
		expect(f.runner.calls.some((argv) => argv[0]?.includes('journalctl'))).toBe(false);
	});
});

const DB_ID = 'db_0123456789abcdef0123456789abcdef';

function database(overrides: Record<string, unknown> = {}): WorkloadDesired {
	return workload({
		id: DB_ID,
		projectId: DB_ID,
		projectSlug: 'orders',
		deploymentId: DB_ID,
		runtime: 'container',
		release: null,
		image: 'docker.io/library/postgres:17-alpine',
		upstream: '127.0.0.1:15432',
		port: 15432,
		healthPath: '/',
		socketActivation: false,
		env: { POSTGRES_USER: 'orders', POSTGRES_DB: 'orders', PGDATA: '/elsewhere' },
		database: { engine: 'postgres', version: '17' },
		...overrides,
	});
}

function databaseActivation(): WorkloadActivation {
	return { workloadId: DB_ID, activationVersion: 'b'.repeat(64), env: { POSTGRES_PASSWORD: 'pw' }, files: {} };
}

describe('container network', () => {
	test('each org gets its own network and only sees its own containers', async () => {
		const f = await fixture();
		const container = (id: string, orgId: string) =>
			workload({
				id,
				projectId: id,
				projectSlug: id.replace(/_/g, '-'),
				deploymentId: id,
				runtime: 'container',
				release: null,
				image: 'ghcr.io/acme/app:1',
				socketActivation: false,
				orgId,
				networkName: `yoal-org-${orgId}`,
			});
		await f.driver.apply(container('wld_a', 'org_1'), activation({ workloadId: 'wld_a' }));
		await f.driver.apply(container('wld_b', 'org_2'), activation({ workloadId: 'wld_b' }));
		await f.driver.apply(container('wld_c', 'org_1'), activation({ workloadId: 'wld_c' }));

		expect(await fs.readFile(join(f.quadletDir, 'yoal-org-org_1.network'), 'utf8')).toContain(
			'NetworkName=yoal-org-org_1',
		);
		expect(await fs.readFile(join(f.quadletDir, 'yoal-org-org_2.network'), 'utf8')).toContain(
			'NetworkName=yoal-org-org_2',
		);
		expect(await fs.readFile(join(f.quadletDir, 'yoal-workload-wld_a.container'), 'utf8')).toContain(
			'Network=yoal-org-org_1.network',
		);
		expect(await fs.readFile(join(f.quadletDir, 'yoal-workload-wld_b.container'), 'utf8')).toContain(
			'Network=yoal-org-org_2.network',
		);
		// Same-org workloads share one network; the file count proves no per-workload networks.
		expect(await fs.readFile(join(f.quadletDir, 'yoal-workload-wld_c.container'), 'utf8')).toContain(
			'Network=yoal-org-org_1.network',
		);
		const networks = (await fs.readdir(f.quadletDir)).filter((name) => name.endsWith('.network')).sort();
		expect(networks).toEqual(['yoal-org-org_1.network', 'yoal-org-org_2.network']);
		await expect(fs.stat(join(f.quadletDir, 'yoal-workloads.network'))).rejects.toThrow();
	});
});

describe('database profile', () => {
	test('refuses to chown a data dir that is a symlink', async () => {
		const f = await fixture();
		const outside = join(f.root, 'outside');
		await fs.mkdir(outside);
		await fs.mkdir(f.stateDir, { recursive: true });
		await fs.symlink(outside, join(f.stateDir, DB_ID));
		await expect(f.driver.apply(database(), databaseActivation())).rejects.toThrow(/not a directory/);
		expect(f.chowns).toEqual([]);
	});
});

const ST_ID = 'st_fedcba9876543210fedcba9876543210';

function storage(overrides: Record<string, unknown> = {}): WorkloadDesired {
	return workload({
		id: ST_ID,
		projectId: ST_ID,
		projectSlug: 'media',
		deploymentId: ST_ID,
		runtime: 'container',
		release: null,
		image: 'docker.io/rustfs/rustfs:1.0.4',
		upstream: '127.0.0.1:19000',
		port: 19000,
		healthPath: '/health',
		socketActivation: false,
		env: { RUSTFS_VOLUMES: '/elsewhere', RUSTFS_CONSOLE_ENABLE: 'true', RUSTFS_OBS_LOG_DIRECTORY: '/logs' },
		objectStorage: {
			engine: 'rustfs',
			version: '1.0.4',
			buckets: [{ name: 'uploads', access: 'private' }],
			users: [{ accessKeyId: 'SKFAAAAAAAAAAAAAAAAA', grants: [{ bucket: 'uploads', mode: 'read-write' }] }],
			deleteBuckets: [],
			keysVersion: 'c'.repeat(64),
		},
		...overrides,
	});
}

function storageActivation(): WorkloadActivation {
	return {
		workloadId: ST_ID,
		activationVersion: 'b'.repeat(64),
		env: { RUSTFS_ACCESS_KEY: 'SKRROOT', RUSTFS_SECRET_KEY: 'root-secret' },
		files: {},
	};
}

describe('storage profile', () => {
	test('refuses a container env value with a line break before writing anything', async () => {
		const f = await fixture();
		await expect(
			f.driver.apply(storage(), { ...storageActivation(), env: { RUSTFS_SECRET_KEY: 'a\nb' } }),
		).rejects.toThrow(/line break/);
		await expect(fs.stat(join(f.runtimeDir, ST_ID, 'env'))).rejects.toThrow();
	});
});

describe('purge', () => {
	test('removes the unit first, then deletes only <stateDir>/<id>', async () => {
		const f = await fixture();
		await f.driver.apply(database(), databaseActivation());
		const dataDir = join(f.stateDir, DB_ID);
		await fs.mkdir(join(dataDir, 'pgdata', 'base'), { recursive: true });
		await fs.writeFile(join(dataDir, 'pgdata', 'PG_VERSION'), '17');
		const sibling = join(f.stateDir, 'db_other');
		await fs.mkdir(sibling);

		await f.driver.purge(DB_ID);

		const disableAt = f.runner.calls.findIndex(
			(argv) => argv[1] === 'disable' && argv[3] === `yoal-workload-${DB_ID}.service`,
		);
		expect(disableAt).toBeGreaterThanOrEqual(0);
		await expect(fs.stat(join(f.quadletDir, `yoal-workload-${DB_ID}.container`))).rejects.toThrow();
		await expect(fs.stat(join(f.runtimeDir, DB_ID))).rejects.toThrow();
		await expect(fs.stat(dataDir)).rejects.toThrow();
		expect((await fs.stat(sibling)).isDirectory()).toBe(true);
		expect((await fs.stat(f.stateDir)).isDirectory()).toBe(true);
	});

	test('only accepts db_/st_ ids that are safe path segments', async () => {
		const f = await fixture();
		await fs.mkdir(join(f.stateDir, 'wld_abc123'), { recursive: true });
		for (const id of ['wld_abc123', '../state', 'db_../x', 'db_', 'db_a/b', 'st_', 'st_../x', 'st_a/b', '']) {
			await expect(f.driver.purge(id)).rejects.toThrow();
		}
		expect((await fs.stat(join(f.stateDir, 'wld_abc123'))).isDirectory()).toBe(true);
		// Nothing was stopped for a rejected id.
		expect(f.runner.calls).toEqual([]);
	});
});

describe('app volumes (plan 07)', () => {
	test('a registered node volume that is not mounted fails closed instead of using the root disk', async () => {
		const f = await fixture();
		await fs.writeFile(
			f.volumeRegistryFile,
			JSON.stringify({
				vol_missing: { mountPath: '/mnt/data', sourceKey: 'fs:uuid-1', fsType: 'ext4' },
			}),
		);
		const desired = workload({
			volumes: [
				{
					id: 'av_1',
					mountPath: '/var/lib/app',
					readOnly: false,
					backing: 'node_volume',
					nodeVolumeId: 'vol_missing',
				},
			],
		});
		await expect(f.driver.apply(desired, activation())).rejects.toThrow(/not mounted|Could not read mounts/);
		// The helper never creates the path under the (empty) mountpoint or the root disk.
		await expect(fs.stat('/mnt/data/yoal/apps/prj_abc123/av_1')).rejects.toThrow();
		await expect(fs.stat(join(f.unitDir, 'yoal-workload-wld_abc123.service'))).rejects.toThrow();
	});
});

describe('batched workload status (H4)', () => {
	test('queries multiple workloads in a single systemctl show spawn', async () => {
		const f = await fixture();
		f.runner.show = [
			'Id=yoal-workload-wld_one.service',
			'ActiveState=active',
			'NRestarts=0',
			'MemoryCurrent=4194304',
			'CPUUsageNSec=123456',
			'',
			'Id=yoal-workload-wld_two.service',
			'ActiveState=inactive',
			'NRestarts=2',
			'MemoryCurrent=[not set]',
			'CPUUsageNSec=[not set]',
			'',
			'Id=yoal-workload-wld_three.service',
			'ActiveState=active',
			'NRestarts=5',
			'MemoryCurrent=1048576',
		].join('\n');

		const results = await f.driver.statusBatch(['wld_one', 'wld_two', 'wld_three']);
		expect(f.runner.count('show')).toBe(1);
		expect(results).toEqual([
			{ id: 'wld_one', status: 'running', restarts: 0, memoryBytes: 4194304, cpuNanos: 123456 },
			{ id: 'wld_two', status: 'stopped', restarts: 2 },
			{ id: 'wld_three', status: 'failed', restarts: 5, memoryBytes: 1048576 },
		]);
	});
});
