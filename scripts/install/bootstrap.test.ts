import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * install.sh refuses a host it cannot run on before it downloads or installs anything, and
 * `--check` changes nothing (D320). Fake `uname`, `id`, `curl` and `apt-get` on PATH stand in for
 * the host, and the fake downloaders leave a marker if anything calls them.
 */

const INSTALL_SH = resolve(import.meta.dir, '../../install.sh');
const work = mkdtempSync(join(tmpdir(), 'yoal-bootstrap-test-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const CHECK_NAMES = ['os', 'arch', 'root', 'distro', 'systemd', 'apt', 'tools', 'disk', 'memory', 'ports', 'network'];

function fakeHost(name: string, host: { os: string; arch: string; uid: number }): { bin: string; marker: string } {
	const bin = join(work, name, 'bin');
	const marker = join(work, name, 'touched');
	Bun.spawnSync({ cmd: ['mkdir', '-p', bin] });
	const script = (body: string) => `#!/bin/sh\n${body}\n`;
	const files: Record<string, string> = {
		uname: script(`case "$1" in -m) echo ${host.arch} ;; *) echo ${host.os} ;; esac`),
		id: script(`echo ${host.uid}`),
		curl: script(`echo curl >> ${marker}; exit 1`),
		'apt-get': script(`echo apt-get >> ${marker}; exit 1`),
	};
	for (const [file, body] of Object.entries(files)) {
		writeFileSync(join(bin, file), body);
		chmodSync(join(bin, file), 0o755);
	}
	return { bin, marker };
}

function runInstall(args: string[], env: Record<string, string> = {}, bin?: string) {
	const optDir = join(work, `opt-${Math.random().toString(36).slice(2)}`);
	const result = Bun.spawnSync({
		cmd: ['sh', INSTALL_SH, ...args],
		env: {
			PATH: bin ? `${bin}:${process.env.PATH}` : process.env.PATH!,
			HOME: work,
			YOAL_OPT_DIR: optDir,
			YOAL_CHANNEL: 'canary',
			...env,
		},
		stdout: 'pipe',
		stderr: 'pipe',
	});
	return {
		code: result.exitCode,
		out: result.stdout.toString() + result.stderr.toString(),
		optDirCreated: existsSync(optDir),
	};
}

describe('install.sh preflight', () => {
	test('refuses arm64 before any download or apt work', () => {
		const { bin, marker } = fakeHost('arm', { os: 'Linux', arch: 'aarch64', uid: 0 });
		const run = runInstall([], {}, bin);
		expect(run.code).toBe(1);
		expect(run.out).toContain('arm64 is not supported');
		expect(existsSync(marker)).toBe(false);
		expect(run.optDirCreated).toBe(false);
	});

	test('refuses a non-Linux host first', () => {
		const { bin, marker } = fakeHost('mac', { os: 'Darwin', arch: 'arm64', uid: 0 });
		const run = runInstall([], {}, bin);
		expect(run.code).toBe(1);
		expect(run.out).toContain('Linux only');
		expect(existsSync(marker)).toBe(false);
	});

	test('refuses a non-root user before any download or apt work', () => {
		const { bin, marker } = fakeHost('user', { os: 'Linux', arch: 'x86_64', uid: 1000 });
		const run = runInstall([], {}, bin);
		expect(run.code).toBe(1);
		expect(run.out).toContain('run as root');
		expect(existsSync(marker)).toBe(false);
		expect(run.optDirCreated).toBe(false);
	});
});

describe('install.sh --check', () => {
	test('lists every check, collects every failure and changes nothing', () => {
		const { bin, marker } = fakeHost('check-bad', { os: 'Linux', arch: 'aarch64', uid: 1000 });
		const run = runInstall(['--check'], { YOAL_CHECK_SKIP: 'network' }, bin);
		expect(run.code).toBe(1);
		for (const name of CHECK_NAMES) expect(run.out).toMatch(new RegExp(`\\[(ok|warn|fail|skip)\\]\\s+${name}:`));
		expect(run.out).toMatch(/\[fail\]\s+arch: arm64 is not supported/);
		expect(run.out).toMatch(/\[fail\]\s+root: run as root/);
		expect(run.out).toContain('Nothing was changed.');
		expect(existsSync(marker)).toBe(false);
		expect(run.optDirCreated).toBe(false);
	});

	test('exits 0 when nothing fails', () => {
		const run = runInstall(['--check'], { YOAL_CHECK_SKIP: CHECK_NAMES.join(',') });
		expect(run.code).toBe(0);
		expect(run.out).toContain('all checks passed');
		expect(run.optDirCreated).toBe(false);
	});

	test('the bootstrap network check uses curl only to read, and only when asked', () => {
		const { bin, marker } = fakeHost('check-net', { os: 'Linux', arch: 'x86_64', uid: 0 });
		const run = runInstall(['--check'], { YOAL_CHECK_SKIP: 'distro,systemd,apt,tools,disk,memory,ports' }, bin);
		// The fake curl fails, so GitHub counts as unreachable; apt-get was never called.
		expect(run.out).toMatch(/\[fail\]\s+network: cannot reach https:\/\/api\.github\.com/);
		expect(run.code).toBe(1);
		expect(Bun.file(marker).size).toBeGreaterThan(0);
		expect(readFileSync(marker, 'utf8')).not.toContain('apt-get');
		expect(run.optDirCreated).toBe(false);
	});
});
