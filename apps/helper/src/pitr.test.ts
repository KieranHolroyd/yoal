import { afterEach, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SystemdDriver, type CommandRunOptions, type CommandRunner, type RunResult } from './systemd.ts';
import {
	formatPitrTarget,
	parsePitrBackupType,
	parsePitrRepo,
	renderPgBackRestConfig,
	renderPitrRenameSql,
	validatePitrStanza,
	PITR_RESTORE_ROLE,
} from './pitr.ts';
import { parseWorkload } from './validate.ts';

const SHA = 'a'.repeat(64);
const SOURCE = 'db_abc123';
const TARGET = 'db_target456';
const PASSWORD = 'target-password-0123456789';
const repo = {
	kind: 's3' as const,
	endpoint: 'https://s3.example.test',
	bucket: 'yoal-pitr',
	region: 'us-east-1',
	pathPrefix: 'yoal/pitr',
	forcePathStyle: true,
	accessKeyId: 'access-key',
	secretAccessKey: 'secret-key-value',
};

// ------------------------------------------------------------------ pure renderers

describe('pgBackRest repository config', () => {
	test('refuses plain http, embedded credentials, a path in the endpoint and unsafe fields', () => {
		expect(() => parsePitrRepo({ ...repo, endpoint: 'http://s3.example.test' })).toThrow(/https/);
		expect(() => parsePitrRepo({ ...repo, endpoint: 'https://user:pass@s3.example.test' })).toThrow(
			/must not embed credentials/,
		);
		expect(() => parsePitrRepo({ ...repo, endpoint: 'https://s3.example.test/bucket' })).toThrow(/bare origin/);
		expect(() => parsePitrRepo({ ...repo, bucket: 'Bad Bucket' })).toThrow(/bucket/);
		expect(() => parsePitrRepo({ ...repo, pathPrefix: '../escape' })).toThrow(/pathPrefix/);
		expect(() => parsePitrRepo({ ...repo, region: 'us east' })).toThrow(/region/);
		expect(parsePitrRepo({ ...repo, pathPrefix: '' }).pathPrefix).toBe('');
		expect(() => validatePitrStanza('bad stanza')).toThrow();
		expect(() => parsePitrBackupType('snapshot')).toThrow();
		expect(() =>
			renderPgBackRestConfig({ stanza: SOURCE, repo: parsePitrRepo(repo), pg1User: 'x\npg1-path=/etc' }),
		).toThrow(/plain identifier/);
	});
});

describe('handing the restored cluster to the new database', () => {
	const input = {
		sourceUser: 'orders',
		sourceDatabase: 'orders',
		targetUser: 'orders_pitr',
		targetDatabase: 'orders_pitr',
		targetPassword: PASSWORD,
	};

	test('refuses anything that could break out of a quoted identifier or literal', () => {
		expect(() => renderPitrRenameSql({ ...input, targetUser: 'x"; DROP ROLE y; --' })).toThrow(/identifier/);
		expect(() => renderPitrRenameSql({ ...input, targetPassword: "short'" })).toThrow(/password/);
		expect(() => renderPitrRenameSql({ ...input, targetUser: PITR_RESTORE_ROLE })).toThrow(/reserved/);
	});
});

// ------------------------------------------------------------------ image and unit

function databaseWorkload(database: Record<string, unknown>, image: string, id = SOURCE) {
	return parseWorkload({
		id,
		projectId: id,
		projectSlug: 'main-db',
		deploymentId: id,
		runtime: 'container',
		status: 'running',
		release: null,
		image,
		upstream: '127.0.0.1:15432',
		memoryMb: 256,
		cpus: 1,
		port: 15432,
		healthPath: '/',
		socketActivation: false,
		activationVersion: SHA,
		env: {},
		secrets: [],
		dataSizeMb: null,
		database,
	});
}

// ------------------------------------------------------------------ driver verbs

type Responder = (argv: string[], options?: CommandRunOptions) => RunResult | undefined | Promise<RunResult | undefined>;

class ScriptedRunner implements CommandRunner {
	calls: Array<{ argv: string[]; options?: CommandRunOptions }> = [];
	constructor(private readonly respond: Responder = () => undefined) {}
	async run(argv: string[], options?: CommandRunOptions): Promise<RunResult> {
		this.calls.push({ argv, ...(options ? { options } : {}) });
		return (await this.respond(argv, options)) ?? { code: 0, stdout: '', stderr: '' };
	}
	podman(): string[][] {
		return this.calls.map((call) => call.argv).filter((argv) => argv[0] === '/usr/bin/podman');
	}
}

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture(respond?: Responder) {
	const root = await fs.mkdtemp(join(tmpdir(), 'yoal-pitr-helper-'));
	roots.push(root);
	const runtimeDir = join(root, 'run');
	const stateDir = join(root, 'state');
	for (const [id, user] of [
		[SOURCE, 'main_db'],
		[TARGET, 'main_db_pitr'],
	] as const) {
		await fs.mkdir(join(runtimeDir, id), { recursive: true });
		await fs.mkdir(join(stateDir, id, 'pgdata'), { recursive: true });
		await fs.writeFile(
			join(runtimeDir, id, 'env'),
			`POSTGRES_USER=${user}\nPOSTGRES_PASSWORD=${id === TARGET ? PASSWORD : 'source-password-0123456789'}\nPOSTGRES_DB=${user}\nPGDATA=/data/pgdata\n`,
			{ mode: 0o400 },
		);
	}
	await fs.writeFile(join(stateDir, SOURCE, 'pgdata', 'PG_VERSION'), '18\n');
	await fs.writeFile(join(stateDir, TARGET, 'pgdata', 'stale'), 'old cluster');
	const runner = new ScriptedRunner(respond);
	const chowns: Array<[string, number, number]> = [];
	const driver = new SystemdDriver({
		runner,
		chown: async (path, uid, gid) => {
			chowns.push([path, uid, gid]);
		},
		unitDir: join(root, 'units'),
		quadletDir: join(root, 'quadlet'),
		runtimeDir,
		stateDir,
		replicationDir: join(root, 'replication'),
		volumeRegistryFile: join(root, 'volumes.json'),
		releaseDirs: [join(root, 'releases')],
		bunPath: '/usr/local/bin/bun',
		podmanPath: '/usr/bin/podman',
		restorePollMs: 0,
	});
	return { root, runtimeDir, stateDir, runner, driver, chowns };
}

describe('helper PITR verbs', () => {
	test('rejects an in-place or future restore target before touching the data dir', async () => {
		const { driver, runner, stateDir } = await fixture();
		await driver.pitrConfigure(SOURCE, repo, SOURCE);
		await expect(
			driver.pitrRestore(SOURCE, { targetDatabaseId: SOURCE, targetTime: Date.now() - 60_000 }),
		).rejects.toThrow(/different database/);
		await expect(
			driver.pitrRestore(SOURCE, { targetDatabaseId: TARGET, targetTime: Date.now() + 60_000 }),
		).rejects.toThrow(/future/);
		expect(runner.calls).toHaveLength(0);
		expect(await fs.readFile(join(stateDir, TARGET, 'pgdata', 'stale'), 'utf8')).toBe('old cluster');
	});

	test('restores into the target, promotes, hands it over and proves a password login', async () => {
		let driverRef: SystemdDriver | null = null;
		let applyDuringRestore: unknown = null;
		const { driver, runner, stateDir } = await fixture(async (argv) => {
			if (argv[1] === 'run' && argv.at(-1) === 'restore') {
				// The agent's reconcile must not restart the target while its data dir is replaced.
				applyDuringRestore = await driverRef!
					.apply(
						databaseWorkload({ engine: 'postgres', version: '18' }, 'docker.io/pgvector/pgvector:0.8.7-pg18-trixie', TARGET),
						{ workloadId: TARGET, activationVersion: SHA, env: {}, files: {} },
					)
					.catch((error: Error) => error.message);
				return undefined;
			}
			if (argv.includes('SELECT pg_is_in_recovery()')) return { code: 0, stdout: 'f\n', stderr: '' };
			if (argv.includes('SELECT 1')) return { code: 0, stdout: '1\n', stderr: '' };
			return undefined;
		});
		driverRef = driver;
		await driver.pitrConfigure(SOURCE, repo, SOURCE);
		const targetTime = Date.now() - 60_000;
		expect(await driver.pitrRestore(SOURCE, { targetDatabaseId: TARGET, targetTime })).toEqual({
			targetDatabaseId: TARGET,
			targetTime,
			verified: true,
		});
		expect(String(applyDuringRestore)).toMatch(/restore into db_target456 is in progress/);

		const argvs = runner.calls.map((call) => call.argv);
		const index = (predicate: (argv: string[]) => boolean) => argvs.findIndex(predicate);
		const stop = index((argv) => argv[1] === 'stop' && argv[2] === `yoal-workload-${TARGET}.service`);
		const restore = index((argv) => argv[1] === 'run' && argv.at(-1) === 'restore');
		const recover = index((argv) => argv[1] === 'run' && argv.includes('--detach'));
		const stopRecovery = index((argv) => argv[1] === 'stop' && argv.includes(`yoal-pitr-recover-${TARGET}`));
		const start = index((argv) => argv[1] === 'start' && argv[2] === `yoal-workload-${TARGET}.service`);
		expect(stop).toBeGreaterThanOrEqual(0);
		expect(stop).toBeLessThan(restore);
		expect(restore).toBeLessThan(recover);
		expect(recover).toBeLessThan(stopRecovery);
		expect(stopRecovery).toBeLessThan(start);
		// The one-shots run the source's PITR image, chosen from its PG_VERSION.
		expect(argvs[restore]).toContain('ghcr.io/kieranholroyd/yoal-postgres-pitr:18-1');
		expect(argvs[restore]).toContain('--target=' + formatPitrTarget(targetTime));

		// Rename steps go over stdin; the password never reaches argv.
		const sqlCalls = runner.calls.filter((call) => call.options?.stdin !== undefined);
		expect(sqlCalls.map((call) => call.argv[call.argv.indexOf('-U') + 1])).toEqual([
			'main_db',
			PITR_RESTORE_ROLE,
			'main_db_pitr',
		]);
		expect(sqlCalls[1]!.options!.stdin).toContain('ALTER DATABASE "main_db" RENAME TO "main_db_pitr";');
		expect(argvs.some((argv) => argv.join(' ').includes(PASSWORD))).toBe(false);
		const canary = runner.calls.find((call) => call.argv.includes('SELECT 1'))!;
		expect(canary.options?.env).toEqual({ PGPASSWORD: PASSWORD });

		// The stale cluster is gone; PGDATA and the spool exist for pgBackRest.
		expect((await fs.readdir(join(stateDir, TARGET))).sort()).toEqual(['pgbackrest-spool', 'pgdata']);
		expect(await fs.readdir(join(stateDir, TARGET, 'pgdata'))).toEqual([]);
		// One-shots are removed before the target starts again.
		expect(argvs.slice(start - 2, start)).toEqual([
			['/usr/bin/podman', 'rm', '--force', '--ignore', `yoal-pitr-restore-${TARGET}`],
			['/usr/bin/podman', 'rm', '--force', '--ignore', `yoal-pitr-recover-${TARGET}`],
		]);
	});
});
