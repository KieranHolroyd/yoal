import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Shell scripts that ship inside images: run them here with POSIX sh and the system bash, so the
 * tests also pass on macOS (bash 3.2, BSD date).
 */

const REPO = join(import.meta.dir, '..');
const CPU_THREADS = join(REPO, 'docker/yoal-tasks/cpu-threads.sh');
const BASHRC = join(REPO, 'docker/cloud-shell/bashrc');

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'yoal-docker-scripts-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(argv: string[], env: Record<string, string>): string {
	const result = Bun.spawnSync(argv, { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ...env }, stdin: 'ignore' });
	if (result.exitCode !== 0) throw new Error(`${argv.join(' ')} exited ${result.exitCode}: ${result.stderr.toString()}`);
	return result.stdout.toString();
}

describe('yoal-tasks cpu-threads.sh (D469)', () => {
	const threads = (env: Record<string, string> = {}) => Number(run(['/bin/sh', CPU_THREADS], { YOAL_CGROUP_ROOT: dir, ...env }).trim());
	/** What the script falls back to without a quota: every CPU this process may use. */
	const cpus = () => threads({ YOAL_CGROUP_ROOT: join(dir, 'none') });

	test('the platform value wins when it is a positive integer', () => {
		writeFileSync(join(dir, 'cpu.max'), '100000 100000\n');
		expect(threads({ YOAL_CPU_THREADS: '6' })).toBe(6);
		expect(threads({ YOAL_CPU_THREADS: '500' })).toBe(128);
		// Garbage is ignored, not trusted: these fall through to the 1-CPU quota.
		expect(threads({ YOAL_CPU_THREADS: '0' })).toBe(1);
		expect(threads({ YOAL_CPU_THREADS: 'four' })).toBe(1);
	});

	test('cgroup v2 cpu.max: the quota rounded up, never more than the CPUs', () => {
		writeFileSync(join(dir, 'cpu.max'), '150000 100000\n');
		expect(threads()).toBe(Math.min(2, cpus()));
		writeFileSync(join(dir, 'cpu.max'), '50000 100000\n');
		expect(threads()).toBe(1);
		writeFileSync(join(dir, 'cpu.max'), '6400000 100000\n');
		expect(threads()).toBe(Math.min(64, cpus()));
	});

	test('cgroup v2 without a quota uses every CPU', () => {
		writeFileSync(join(dir, 'cpu.max'), 'max 100000\n');
		expect(threads()).toBe(cpus());
	});

	test('cgroup v1 quota and period, in either controller directory', () => {
		mkdirSync(join(dir, 'cpu,cpuacct'));
		writeFileSync(join(dir, 'cpu,cpuacct/cpu.cfs_quota_us'), '200000\n');
		writeFileSync(join(dir, 'cpu,cpuacct/cpu.cfs_period_us'), '100000\n');
		expect(threads()).toBe(Math.min(2, cpus()));
		writeFileSync(join(dir, 'cpu,cpuacct/cpu.cfs_quota_us'), '-1\n');
		expect(threads()).toBe(cpus());
	});

	test('without a cgroup it is the CPU count, at least 1', () => {
		expect(cpus()).toBeGreaterThanOrEqual(1);
		expect(Number.isInteger(cpus())).toBe(true);
	});

	test('with no way to count CPUs it falls back to 4', () => {
		// An empty PATH hides nproc and getconf.
		const out = Bun.spawnSync(['/bin/sh', CPU_THREADS], { env: { PATH: join(dir, 'empty'), YOAL_CGROUP_ROOT: dir } });
		expect(out.stdout.toString().trim()).toBe('4');
	});
});

describe('cloud shell bashrc greeting (D467)', () => {
	/** A fixed clock (the script's YOAL_SHELL_NOW test hook). */
	const NOW = 1_800_000_000;
	const greet = (env: Record<string, string>) =>
		run(['/bin/bash', '--norc', '--noprofile', '-c', `PS1='$ '; source '${BASHRC}'`], {
			HOME: dir,
			TZ: 'UTC',
			YOAL_SHELL_NOW: String(NOW),
			...env,
		});
	const clock = (epoch: number, format = '%H:%M') =>
		run(['/bin/sh', '-c', `date -u -d "@${epoch}" "+${format}" 2>/dev/null || date -u -r ${epoch} "+${format}"`], {}).trim();

	test('says when the shell stops if nobody types, with the timezone', () => {
		const out = greet({ YOAL_TOKEN: 'k', YOAL_SHELL_IDLE_STOP_MINUTES: '20', YOAL_SHELL_SESSION_ENDS_AT: String(NOW + 12 * 3600) });
		expect(out).toContain(`Cloud shell stops at ${clock(NOW + 20 * 60)} if idle (UTC; after 20 minutes without typing).`);
		expect(out).toContain('The CLI is signed in as you.');
	});

	test('the session limit wins when it comes first', () => {
		const out = greet({ YOAL_TOKEN: 'k', YOAL_SHELL_IDLE_STOP_MINUTES: '240', YOAL_SHELL_SESSION_ENDS_AT: String(NOW + 600) });
		expect(out).toContain(`Cloud shell stops at ${clock(NOW + 600)} (UTC): its session limit comes before the idle stop.`);
		expect(out).not.toContain('if idle');
	});

	test('an older control plane sets no idle stop: no stop line', () => {
		expect(greet({ YOAL_TOKEN: 'k' })).not.toContain('Cloud shell stops');
	});

	test('without a key it points at the dashboard to ask for access', () => {
		const out = greet({ YOAL_URL: 'https://control.example.com', YOAL_ACCESS_URL: 'https://control.example.com/settings/access' });
		expect(out).toContain('The CLI is not signed in');
		expect(out).toContain('Ask for access in the dashboard: https://control.example.com/settings/access');
		expect(out).toContain('yoal login --token <key>');
	});

	test('a key saved with yoal login counts as signed in', () => {
		mkdirSync(join(dir, '.config/yoal'), { recursive: true });
		writeFileSync(join(dir, '.config/yoal/config.json'), '{"url":"https://c","token":"yoal_x"}');
		const out = greet({ YOAL_URL: 'https://control.example.com' });
		expect(out).toContain('The CLI uses the key you saved with');
		expect(out).not.toContain('Ask for access');
	});

	test('leaves no helper functions behind', () => {
		const out = run(['/bin/bash', '--norc', '--noprofile', '-c', `PS1='$ '; source '${BASHRC}' >/dev/null; declare -F | grep -c __yoal_ || true`], {
			HOME: dir,
		});
		expect(out.trim()).toBe('0');
	});
});
