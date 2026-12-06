import { afterEach, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SystemdDriver, type CommandRunOptions, type CommandRunner, type RunResult } from './systemd.ts';
import {
	formatPitrTarget,
	parsePitrBackupType,
	parsePitrRepo,
	pitrPaths,
	pitrRepoEndpoint,
	type PitrRemoteRepoConfig,
	renderPgBackRestConfig,
	renderPgBackRestKey,
	renderPgPass,
	renderPitrBackupArgs,
	renderPitrExecArgs,
	renderPitrRecoveryArgs,
	renderPitrRenameSql,
	renderPitrRestoreArgs,
	validatePitrTargetTime,
	validatePitrStanza,
	PITR_RESTORE_ROLE,
	PITR_CONTAINER_REPO_DIR,
	pitrShareRepoHostDir,
} from './pitr.ts';
import { parseWorkload, postgresPitrImage } from './validate.ts';
import { renderDatabaseUnit } from './units.ts';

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
	test('reaches Postgres over the socket and spools on the data volume', () => {
		const config = renderPgBackRestConfig({ stanza: SOURCE, repo: parsePitrRepo(repo), pg1User: 'main_db' });
		expect(config).toContain('repo1-s3-bucket=yoal-pitr');
		expect(config).toContain('repo1-s3-endpoint=s3.example.test');
		expect(config).not.toContain('repo1-storage-port');
		expect(config).toContain('repo1-path=/yoal/pitr/db_abc123');
		expect(config).toContain('repo1-s3-uri-style=path');
		expect(config).toContain('spool-path=/data/pgbackrest-spool');
		expect(config).toContain('log-level-file=off');
		expect(config).toContain('[db_abc123]\npg1-path=/data/pgdata\npg1-socket-path=/var/run/postgresql\npg1-user=main_db');
		expect(config).not.toContain('pg1-host');
	});

	test('AWS S3 gets its regional host; a custom port becomes repo1-storage-port', () => {
		expect(pitrRepoEndpoint(parsePitrRepo({ ...repo, endpoint: null, region: 'eu-west-2' }) as PitrRemoteRepoConfig)).toEqual({
			host: 's3.eu-west-2.amazonaws.com',
			port: null,
			tls: true,
		});
		const config = renderPgBackRestConfig({
			stanza: SOURCE,
			repo: parsePitrRepo({ ...repo, endpoint: 'https://minio.internal:9443', forcePathStyle: false }),
			pg1User: 'main_db',
		});
		expect(config).toContain('repo1-s3-endpoint=minio.internal');
		expect(config).toContain('repo1-storage-port=9443');
		expect(config).toContain('repo1-s3-uri-style=host');
	});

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

	test('escapes pgpass fields', () => {
		expect(renderPgPass('user', 'pa:ss:word', 'db-abc', '5432')).toBe('db-abc:5432:*:user:pa\\:ss\\:word\n');
		expect(renderPgPass('user', 'pw')).toBe('*:*:*:user:pw\n');
	});

	test('the config directory stays inside the workload runtime dir', () => {
		expect(pitrPaths('/run/yoal-workloads', SOURCE)).toEqual({
			dir: '/run/yoal-workloads/db_abc123/pgbackrest',
			config: '/run/yoal-workloads/db_abc123/pgbackrest/pgbackrest.conf',
			pgpass: '/run/yoal-workloads/db_abc123/pgbackrest/pgpass',
			shareRepo: '/run/yoal-workloads/db_abc123/pgbackrest/share-repo.json',
			gcsKey: '/run/yoal-workloads/db_abc123/pgbackrest/gcs-key.json',
		});
	});

	test('Azure and GCS render the provider repository, not an S3 one', () => {
		const azure = parsePitrRepo({
			store: {
				kind: 'azure',
				account: 'devstoreaccount1',
				container: 'yoal-pitr',
				endpoint: 'http://127.0.0.1:10000/devstoreaccount1',
				pathPrefix: 'yoal/pitr',
			},
			storeCredentials: { kind: 'azure', accountKey: 'a'.repeat(32) },
		});
		const azureConfig = renderPgBackRestConfig({ stanza: SOURCE, repo: azure, pg1User: 'main_db' });
		expect(azureConfig).toContain('repo1-type=azure');
		expect(azureConfig).toContain('repo1-azure-account=devstoreaccount1');
		expect(azureConfig).toContain('repo1-azure-container=yoal-pitr');
		expect(azureConfig).toContain('repo1-azure-key-type=shared');
		expect(azureConfig).toContain('repo1-azure-endpoint=127.0.0.1');
		expect(azureConfig).toContain('repo1-storage-port=10000');
		expect(azureConfig).toContain('repo1-azure-uri-style=path');
		expect(azureConfig).toContain('repo1-storage-verify-tls=n');
		expect(azureConfig).not.toContain('repo1-s3-bucket');

		const serviceAccount = JSON.stringify({ client_email: 'backups@example.test', private_key: 'not-a-real-key' });
		const gcs = parsePitrRepo({
			store: { kind: 'gcs', bucket: 'yoal-pitr', endpoint: 'http://127.0.0.1:4443', pathPrefix: 'yoal/pitr' },
			storeCredentials: { kind: 'gcs', serviceAccountJson: serviceAccount },
		});
		const gcsConfig = renderPgBackRestConfig({ stanza: SOURCE, repo: gcs, pg1User: 'main_db' });
		expect(gcsConfig).toContain('repo1-type=gcs');
		expect(gcsConfig).toContain('repo1-gcs-bucket=yoal-pitr');
		expect(gcsConfig).toContain('repo1-gcs-key-type=service');
		expect(gcsConfig).toContain('repo1-gcs-key=/etc/pgbackrest/gcs-key.json');
		expect(gcsConfig).toContain('repo1-gcs-endpoint=127.0.0.1');
		expect(gcsConfig).toContain('repo1-storage-verify-tls=n');
		expect(renderPgBackRestKey(gcs)).toBe(serviceAccount);
		expect(renderPgBackRestKey(azure)).toBeNull();
		// A service-account key is a file, not an INI value: pretty-printed JSON is accepted.
		const pretty = JSON.stringify({ client_email: 'backups@example.test', private_key: 'not-a-real-key' }, null, 2);
		const parsedPretty = parsePitrRepo({
			store: { kind: 'gcs', bucket: 'yoal-pitr', endpoint: null, pathPrefix: '' },
			storeCredentials: { kind: 'gcs', serviceAccountJson: pretty },
		});
		expect(renderPgBackRestKey(parsedPretty)).toBe(pretty);
	});

	test('refuses a store without its credentials or with a mismatched kind', () => {
		expect(() =>
			parsePitrRepo({
				store: { kind: 'gcs', bucket: 'yoal-pitr', endpoint: null, pathPrefix: '' },
				storeCredentials: { kind: 'azure', accountKey: 'a'.repeat(32) },
			}),
		).toThrow(/another kind/);
		expect(() =>
			parsePitrRepo({
				store: { kind: 'azure', account: 'Bad', container: 'yoal-pitr', endpoint: null, pathPrefix: '' },
				storeCredentials: { kind: 'azure', accountKey: 'a'.repeat(32) },
			}),
		).toThrow(/account/);
		expect(() =>
			parsePitrRepo({
				store: { kind: 'gcs', bucket: 'yoal-pitr', endpoint: null, pathPrefix: '' },
				storeCredentials: { kind: 'gcs', serviceAccountJson: '{"client_email":"x"}' },
			}),
		).toThrow(/private_key/);
	});
});

describe('restore target', () => {
	const now = Date.parse('2026-11-05T12:00:00Z');

	test('accepts a past timestamp inside the retention window', () => {
		expect(validatePitrTargetTime(now - 60_000, now, 35)).toBe(now - 60_000);
	});

	test('rejects a future or expired timestamp', () => {
		expect(() => validatePitrTargetTime(now + 1, now, 35)).toThrow(/future/);
		expect(() => validatePitrTargetTime(now - 36 * 86_400_000, now, 35)).toThrow(/retention/);
	});

	test('formats the target the way pgBackRest parses it, never ISO T…Z', () => {
		expect(formatPitrTarget(Date.parse('2026-11-05T09:30:00.123Z'))).toBe('2026-11-05 09:30:00.123+00');
	});
});

describe('fixed pgBackRest argv', () => {
	test('backups and status run inside the database container', () => {
		const [create, backup] = renderPitrBackupArgs(SOURCE, 'diff');
		expect(create).toEqual(['--stanza=db_abc123', 'stanza-create']);
		expect(backup).toEqual(['--stanza=db_abc123', '--type=diff', 'backup']);
		expect(renderPitrExecArgs({ podmanPath: '/usr/bin/podman', workloadId: SOURCE, args: backup! })).toEqual([
			'/usr/bin/podman',
			'exec',
			'--env',
			'PGPASSFILE=/etc/pgbackrest/pgpass',
			'yoal-workload-db_abc123',
			'pgbackrest',
			'--config=/etc/pgbackrest/pgbackrest.conf',
			'--stanza=db_abc123',
			'--type=diff',
			'backup',
		]);
	});

	const oneShot = {
		podmanPath: '/usr/bin/podman',
		image: 'ghcr.io/kieranholroyd/yoal-postgres-pitr:18-1',
		targetId: TARGET,
		targetDataDir: `/var/lib/yoal-workloads/${TARGET}`,
		configDir: `/run/yoal-workloads/${SOURCE}/pgbackrest`,
	};

	test('a restore is a one-shot of the PITR image with the shared config dir', () => {
		const args = renderPitrRestoreArgs({ ...oneShot, stanza: SOURCE, targetTime: Date.parse('2026-11-05T09:30:00Z') });
		expect(args.slice(0, 5)).toEqual(['/usr/bin/podman', 'run', '--rm', '--name', `yoal-pitr-restore-${TARGET}`]);
		expect(args).toContain(`/var/lib/yoal-workloads/${TARGET}:/data:Z`);
		// The source's own container mounts the same directory: a shared label, never private.
		expect(args).toContain(`/run/yoal-workloads/${SOURCE}/pgbackrest:/etc/pgbackrest:ro,z`);
		expect(args).toContain('--read-only');
		expect(args.slice(-6)).toEqual([
			'--stanza=db_abc123',
			'--pg1-path=/data/pgdata',
			'--type=time',
			'--target=2026-11-05 09:30:00.000+00',
			'--target-action=promote',
			'restore',
		]);
	});

	test('recovery runs Postgres without TCP or archiving', () => {
		const args = renderPitrRecoveryArgs(oneShot);
		expect(args.slice(0, 6)).toEqual(['/usr/bin/podman', 'run', '--detach', '--init', '--name', `yoal-pitr-recover-${TARGET}`]);
		expect(args.slice(-5)).toEqual(['postgres', '-c', 'listen_addresses=', '-c', 'archive_mode=off']);
		expect(args).toContain('/var/run/postgresql:rw,size=8m,mode=1777');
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

async function fixture(respond?: Responder, extra: { shareRoot?: string } = {}) {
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
		...(extra.shareRoot ? { shareRoot: extra.shareRoot } : {}),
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

// ------------------------------------------------------------------ network share repositories (D292)

describe('PITR repository on a network share', () => {
	const shareRepo = { share: { name: 'storagebox', protocol: 'smb', pathPrefix: 'yoal/backups/pitr' } };

	test('parses with no credentials and renders the cifs driver at the mounted stanza folder', () => {
		const parsed = parsePitrRepo(shareRepo);
		expect(parsed).toEqual({ kind: 'share', share: 'storagebox', protocol: 'smb', pathPrefix: 'yoal/backups/pitr' });
		const config = renderPgBackRestConfig({ stanza: SOURCE, repo: parsed, pg1User: 'main_db' });
		expect(config).toContain('repo1-type=cifs');
		expect(config).toContain(`repo1-path=${PITR_CONTAINER_REPO_DIR}`);
		expect(config).not.toContain('repo1-s3');
		// An NFS export keeps pgBackRest's plain posix driver.
		const nfs = renderPgBackRestConfig({
			stanza: SOURCE,
			repo: parsePitrRepo({ share: { ...shareRepo.share, protocol: 'nfs' } }),
			pg1User: 'main_db',
		});
		expect(nfs).toContain('repo1-type=posix');
	});

	test('refuses names and folders that could escape the share', () => {
		expect(() => parsePitrRepo({ share: { ...shareRepo.share, name: '../etc' } })).toThrow('not a share name');
		expect(() => parsePitrRepo({ share: { ...shareRepo.share, pathPrefix: 'a/../../b' } })).toThrow('normalized');
		expect(() => parsePitrRepo({ share: { ...shareRepo.share, protocol: 'ftp' } })).toThrow('"nfs" or "smb"');
	});

	test('the host folder is the share, the prefix and the stanza', () => {
		expect(pitrShareRepoHostDir('/mnt/yoal-shares', parsePitrRepo(shareRepo) as never, SOURCE)).toBe(
			`/mnt/yoal-shares/storagebox/yoal/backups/pitr/${SOURCE}`,
		);
	});

	test('the unit mounts only the stanza folder, unlabelled, with the share group added', () => {
		const repoShare = { name: 'storagebox', protocol: 'smb' as const, pathPrefix: 'yoal/backups/pitr' };
		const workload = databaseWorkload(
			{ engine: 'postgres', version: '18', pitr: { stanza: SOURCE, archiveTimeoutSeconds: 60, repoShare } },
			postgresPitrImage('18'),
		);
		expect(workload.database?.pitr?.repoShare).toEqual(repoShare);
		const hostDir = `/mnt/yoal-shares/storagebox/yoal/backups/pitr/${SOURCE}`;
		const unit = renderDatabaseUnit({
			workload,
			envFile: `/run/yoal-workloads/${SOURCE}/env`,
			dataDir: `/var/lib/yoal-workloads/${SOURCE}`,
			pitr: {
				stanza: SOURCE,
				configDir: `/run/yoal-workloads/${SOURCE}/pgbackrest`,
				archiveTimeoutSeconds: 60,
				repoMount: { hostDir, gid: 979 },
			},
		});
		expect(unit).toContain(`Volume=${hostDir}:${PITR_CONTAINER_REPO_DIR}\n`);
		expect(unit).toContain('PodmanArgs="--group-add=979"');
		// Without a mounted share the unit has no repository mount at all.
		const without = renderDatabaseUnit({
			workload,
			envFile: `/run/yoal-workloads/${SOURCE}/env`,
			dataDir: `/var/lib/yoal-workloads/${SOURCE}`,
			pitr: { stanza: SOURCE, configDir: `/run/yoal-workloads/${SOURCE}/pgbackrest`, archiveTimeoutSeconds: 60, repoMount: null },
		});
		expect(without).not.toContain(PITR_CONTAINER_REPO_DIR);
		expect(without).not.toContain('group-add');
	});

	test('the workload validator refuses unknown or unsafe repoShare fields', () => {
		const pitr = (repoShare: Record<string, unknown>) => ({ stanza: SOURCE, archiveTimeoutSeconds: 60, repoShare });
		expect(() =>
			databaseWorkload({ engine: 'postgres', version: '18', pitr: pitr({ name: 'box', protocol: 'smb', pathPrefix: '..' }) }, postgresPitrImage('18')),
		).toThrow('normalized relative folder');
		expect(() =>
			databaseWorkload(
				{ engine: 'postgres', version: '18', pitr: pitr({ name: 'box', protocol: 'smb', pathPrefix: '', extra: 1 }) },
				postgresPitrImage('18'),
			),
		).toThrow('repoShare.extra is not supported');
	});

	test('restore one-shots mount the same repository folder', () => {
		const args = renderPitrRestoreArgs({
			podmanPath: '/usr/bin/podman',
			image: 'ghcr.io/kieranholroyd/yoal-postgres-pitr:18-1',
			targetId: TARGET,
			targetDataDir: `/var/lib/yoal-workloads/${TARGET}`,
			configDir: `/run/yoal-workloads/${SOURCE}/pgbackrest`,
			repoMount: { hostDir: `/mnt/yoal-shares/storagebox/pitr/${SOURCE}`, gid: 979 },
			stanza: SOURCE,
			targetTime: Date.parse('2026-11-05T09:30:00Z'),
		});
		expect(args).toContain(`/mnt/yoal-shares/storagebox/pitr/${SOURCE}:${PITR_CONTAINER_REPO_DIR}`);
		expect(args[args.indexOf('--group-add') + 1]).toBe('979');
	});
});

describe('helper PITR verbs on a network share (D292)', () => {
	test('configure refuses a share that is not mounted and writes nothing under its mount point', async () => {
		const shareRoot = await fs.mkdtemp(join(tmpdir(), 'yoal-pitr-shares-'));
		roots.push(shareRoot);
		// An empty directory where the share would be mounted: same device as its parent.
		await fs.mkdir(join(shareRoot, 'storagebox'));
		const { driver, runtimeDir } = await fixture(undefined, { shareRoot });
		await expect(
			driver.pitrConfigure(SOURCE, { share: { name: 'storagebox', protocol: 'smb', pathPrefix: 'yoal/pitr' } }, SOURCE),
		).rejects.toThrow('is not mounted on this node');
		expect(await fs.readdir(join(shareRoot, 'storagebox'))).toEqual([]);
		expect(await fs.stat(pitrPaths(runtimeDir, SOURCE).shareRepo).catch(() => null)).toBeNull();
	});
});
