import { afterEach, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	READ_ONLY_SETTING_SQL,
	MEMBER_STATUS_SQL,
	REPLICATION_STATUS_SQL,
	assertPrimaryDatabaseId,
	assertReplicaWorkloadId,
	parseReplicationPassword,
	parseSlots,
} from './replication.ts';
import {
	COMMAND_KILL_GRACE_MS,
	COMMAND_TIMEOUT_CODE,
	DATABASE_PROBE_TIMEOUT_MS,
	SystemdDriver,
	spawnRunner,
	type CommandRunOptions,
	type PostgresProbe,
	type CommandRunner,
	type RunResult,
} from './systemd.ts';

const PRIMARY = 'db_0123456789abcdef0123456789abcdef';
const REPLICA = 'db_dbr_0123456789abcdef0123456789abcdef';
const PASSWORD = 'Abcdefghijklmnop_qrstu-vwxyz';
const directories: string[] = [];

afterEach(async () => {
	await Promise.all(directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('validation', () => {
	test('ids, slots and passwords are checked before anything renders', () => {
		expect(assertReplicaWorkloadId(REPLICA)).toBe(REPLICA);
		expect(() => assertReplicaWorkloadId(PRIMARY)).toThrow(/db_dbr_/);
		expect(() => assertPrimaryDatabaseId(REPLICA)).toThrow(/not be a replica/);
		expect(parseSlots(['yoal_b', 'yoal_a'])).toEqual(['yoal_a', 'yoal_b']);
		expect(() => parseSlots(['yoal_a', 'yoal_a'])).toThrow(/repeat/);
		expect(() => parseSlots(["yoal_a'; DROP ROLE x; --"])).toThrow(/must match/);
		expect(() => parseSlots(Array.from({ length: 9 }, (_, index) => `yoal_${index}`))).toThrow(/at most 8/);
		expect(parseReplicationPassword(null, [])).toBeNull();
		expect(() => parseReplicationPassword(PASSWORD, [])).toThrow(/null/);
		expect(() => parseReplicationPassword("x'; --", ['yoal_a'])).toThrow(/base64url/);
	});
});

/** Answers psql and podman like a live primary/replica would. */
class ReplicationRunner implements CommandRunner {
	calls: Array<{ argv: string[]; options?: CommandRunOptions }> = [];
	recovery = 't';
	status = '[]';
	failStop = false;
	throwRecoveryAfterPromote = false;
	async run(argv: string[], options?: CommandRunOptions): Promise<RunResult> {
		this.calls.push({ argv, ...(options ? { options } : {}) });
		const sql = argv[argv.indexOf('-c') + 1] ?? '';
		if (this.failStop && argv[1] === 'stop') return { code: 1, stdout: '', stderr: 'stop failed' };
		if (this.throwRecoveryAfterPromote && this.recovery === 'f' && sql === 'SELECT pg_is_in_recovery()')
			throw new Error('probe RPC lost');
		if (argv.includes('psql') && sql === 'SELECT pg_is_in_recovery()') return { code: 0, stdout: `${this.recovery}\n`, stderr: '' };
		if (argv.includes('psql') && sql.startsWith('SELECT pg_current_wal_lsn')) return { code: 0, stdout: '0/5000060\n', stderr: '' };
		if (argv.includes('psql') && sql === REPLICATION_STATUS_SQL) return { code: 0, stdout: this.status, stderr: '' };
		if (argv.includes('pg_ctl')) {
			this.recovery = 'f';
			return { code: 0, stdout: 'server promoted\n', stderr: '' };
		}
		return { code: 0, stdout: '', stderr: '' };
	}
}

async function driverFixture(options: { postgresProbe?: PostgresProbe; readOnlyConfirmMs?: number } = {}) {
	const root = await fs.mkdtemp(join(tmpdir(), 'yoal-helper-replication-'));
	directories.push(root);
	const runtimeDir = join(root, 'run');
	const stateDir = join(root, 'state');
	const replicationDir = join(root, 'agent', 'replication');
	await fs.mkdir(replicationDir, { recursive: true });
	await fs.mkdir(join(root, 'releases'), { recursive: true });
	const runner = new ReplicationRunner();
	const driver = new SystemdDriver({
		runner,
		chown: async () => undefined,
		unitDir: join(root, 'units'),
		quadletDir: join(root, 'quadlet'),
		...(options.postgresProbe ? { postgresProbe: options.postgresProbe } : {}),
		...(options.readOnlyConfirmMs !== undefined ? { readOnlyConfirmMs: options.readOnlyConfirmMs } : {}),
		runtimeDir,
		stateDir,
		replicationDir,
		releaseDirs: [join(root, 'releases')],
		volumeRegistryFile: join(root, 'volumes.json'),
		bunPath: '/usr/local/bin/bun',
		restorePollMs: 0,
	});
	const envFor = async (id: string) => {
		await fs.mkdir(join(runtimeDir, id), { recursive: true });
		await fs.writeFile(join(runtimeDir, id, 'env'), 'POSTGRES_USER=orders\nPOSTGRES_DB=orders\nPOSTGRES_PASSWORD=owner-secret\n');
	};
	return { root, runtimeDir, stateDir, replicationDir, quadletDir: join(root, 'quadlet'), runner, driver, envFor };
}

describe('probe timeouts', () => {
	test('the spawn runner kills a command that outlives its timeout and reports code 124', async () => {
		const started = Date.now();
		const result = await spawnRunner().run(['sleep', '5'], { timeoutMs: 100 });
		expect(result.code).toBe(COMMAND_TIMEOUT_CODE);
		expect(result.stderr).toContain('timed out after 100 ms');
		expect(Date.now() - started).toBeLessThan(2000);
		expect((await spawnRunner().run(['true'], { timeoutMs: 1000 })).code).toBe(0);
	});

	test('a child that ignores SIGTERM is killed after the grace period', async () => {
		const started = Date.now();
		const result = await spawnRunner().run(['sh', '-c', 'trap "" TERM; sleep 30'], { timeoutMs: 100 });
		expect(result.code).toBe(COMMAND_TIMEOUT_CODE);
		expect(Date.now() - started).toBeGreaterThanOrEqual(COMMAND_KILL_GRACE_MS);
		expect(Date.now() - started).toBeLessThan(COMMAND_KILL_GRACE_MS + 3000);
	}, 15_000);

	test('the periodic member and replication probes are bounded, so a wedged podman exec cannot pile up', async () => {
		const f = await driverFixture();
		await f.envFor(REPLICA);
		await f.envFor(PRIMARY);
		await f.driver.memberStatus(REPLICA).catch(() => undefined);
		await f.driver.replicationStatus(PRIMARY);
		const psql = f.runner.calls.filter((call) => call.argv.includes('psql'));
		expect(psql).toHaveLength(2);
		for (const call of psql) expect(call.options?.timeoutMs).toBe(DATABASE_PROBE_TIMEOUT_MS);
	});

	test('a container that publishes its port is probed over loopback TCP, never through podman exec', async () => {
		const probes: Array<{ port: number; user: string; database: string; sql: string; timeoutMs: number }> = [];
		const f = await driverFixture({
			postgresProbe: async (target, sql, timeoutMs) => {
				probes.push({ port: target.port, user: target.user, database: target.database, sql, timeoutMs });
				return sql === MEMBER_STATUS_SQL
					? '{"inRecovery":true,"lsn":"0/5000060","streaming":true,"readOnly":false}'
					: '[]';
			},
		});
		await f.envFor(REPLICA);
		await f.envFor(PRIMARY);
		await fs.mkdir(f.quadletDir, { recursive: true });
		for (const [id, port] of [[REPLICA, 15435], [PRIMARY, 15432]] as const)
			await fs.writeFile(join(f.quadletDir, `yoal-workload-${id}.container`), `[Container]\nImage=postgres:17\nPublishPort=127.0.0.1:${port}:5432\n`);
		expect(await f.driver.memberStatus(REPLICA)).toEqual({ inRecovery: true, lsn: '0/5000060', streaming: true, readOnly: false });
		expect(await f.driver.replicationStatus(PRIMARY)).toEqual({ slots: [] });
		expect(probes.map((probe) => [probe.port, probe.user, probe.database, probe.timeoutMs])).toEqual([
			[15435, 'orders', 'orders', DATABASE_PROBE_TIMEOUT_MS],
			[15432, 'orders', 'orders', DATABASE_PROBE_TIMEOUT_MS],
		]);
		expect(f.runner.calls.some((call) => call.argv.includes('exec'))).toBe(false);
	});
});

describe('read-only fence and switchover drain', () => {
	async function fixture(answers: string[], readOnlyConfirmMs = 2_000) {
		const shown: string[] = [];
		const f = await driverFixture({
			readOnlyConfirmMs,
			postgresProbe: async (_target, sql) => {
				shown.push(sql);
				return answers.length > 1 ? answers.shift()! : answers[0]!;
			},
		});
		await f.envFor(PRIMARY);
		await fs.mkdir(f.quadletDir, { recursive: true });
		await fs.writeFile(join(f.quadletDir, `yoal-workload-${PRIMARY}.container`), '[Container]\nImage=postgres:17\nPublishPort=127.0.0.1:15432:5432\n');
		const scripts = () => f.runner.calls.filter((call) => call.argv.includes('psql') && call.options?.stdin).map((call) => call.options!.stdin!);
		return { f, shown, scripts };
	}

	test('the flag is confirmed from later commands, never inside the script that reloads it', async () => {
		// The reload lands a moment after pg_reload_conf(): the first reads still see the old value.
		const { f, shown, scripts } = await fixture(['off', 'off', 'on']);
		await f.driver.writesStop(PRIMARY);
		const [setScript, waitScript] = scripts();
		expect(setScript).toContain('ALTER SYSTEM SET default_transaction_read_only = on;');
		expect(setScript).toContain('SELECT pg_reload_conf();');
		expect(setScript).not.toContain('current_setting');
		expect(waitScript).toContain('pg_stat_activity');
		expect(shown).toEqual([READ_ONLY_SETTING_SQL, READ_ONLY_SETTING_SQL, READ_ONLY_SETTING_SQL]);
	});

	test('a flag that never lands fails the fence with what the database still says', async () => {
		const { f, scripts } = await fixture(['off'], 300);
		await expect(f.driver.fenceWorkload(PRIMARY, 'readonly')).rejects.toThrow(/still off, not on/);
		// It never waits on in-flight transactions for a fence that did not take.
		expect(scripts()).toHaveLength(1);
	});

	test('resume clears the flag and confirms it is off', async () => {
		const { f, scripts } = await fixture(['on', 'off']);
		await f.driver.writesResume(PRIMARY);
		expect(scripts()).toEqual([expect.stringContaining('ALTER SYSTEM RESET default_transaction_read_only;')]);
	});
});

describe('SystemdDriver replication verbs', () => {
	test('a failure after pg_ctl promote is latched as promoted, never thrown', async () => {
		const f = await driverFixture();
		await f.envFor(REPLICA);
		await fs.mkdir(join(f.stateDir, REPLICA, 'pgdata'), { recursive: true });
		await fs.writeFile(join(f.stateDir, REPLICA, 'pgdata', 'PG_VERSION'), '17\n');
		f.runner.failStop = true;
		const result = await f.driver.replicaPromote(REPLICA, { databaseId: PRIMARY });
		expect(result).toMatchObject({ promoted: true, error: expect.stringContaining('systemctl stop failed') });
		// The data dir is still under the replica id: the hand-over can be retried idempotently.
		expect((await fs.stat(join(f.stateDir, REPLICA, 'pgdata'))).isDirectory()).toBe(true);
	});

	test('the promoted primary does not inherit a read-only flag from its base backup', async () => {
		const f = await driverFixture();
		await f.envFor(REPLICA);
		const pgdata = join(f.stateDir, REPLICA, 'pgdata');
		await fs.mkdir(pgdata, { recursive: true });
		await fs.writeFile(join(pgdata, 'PG_VERSION'), '17\n');
		await fs.writeFile(
			join(pgdata, 'postgresql.auto.conf'),
			"# Do not edit this file manually!\nwal_keep_size = '512MB'\ndefault_transaction_read_only = 'on'\nwal_sender_timeout = '60s'\n",
		);
		const result = await f.driver.replicaPromote(REPLICA, { databaseId: PRIMARY });
		expect(result).toMatchObject({ promoted: true });
		expect(await fs.readFile(join(f.stateDir, PRIMARY, 'pgdata', 'postgresql.auto.conf'), 'utf8')).toBe(
			"# Do not edit this file manually!\nwal_keep_size = '512MB'\nwal_sender_timeout = '60s'\n",
		);
	});

	test('promote refuses to overwrite another copy of the database', async () => {
		const f = await driverFixture();
		await f.envFor(REPLICA);
		await fs.mkdir(join(f.stateDir, REPLICA, 'pgdata'), { recursive: true });
		await fs.mkdir(join(f.stateDir, PRIMARY), { recursive: true });
		await expect(f.driver.replicaPromote(REPLICA, { databaseId: PRIMARY })).rejects.toThrow(/already exists/);
		expect(f.runner.calls.some((call) => call.argv.includes('pg_ctl'))).toBe(false);
	});
});
