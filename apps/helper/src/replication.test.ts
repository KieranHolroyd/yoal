import { afterEach, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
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

async function driverFixture() {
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
	return { root, runtimeDir, stateDir, replicationDir, runner, driver, envFor };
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

	test('promote refuses to overwrite another copy of the database', async () => {
		const f = await driverFixture();
		await f.envFor(REPLICA);
		await fs.mkdir(join(f.stateDir, REPLICA, 'pgdata'), { recursive: true });
		await fs.mkdir(join(f.stateDir, PRIMARY), { recursive: true });
		await expect(f.driver.replicaPromote(REPLICA, { databaseId: PRIMARY })).rejects.toThrow(/already exists/);
		expect(f.runner.calls.some((call) => call.argv.includes('pg_ctl'))).toBe(false);
	});
});
