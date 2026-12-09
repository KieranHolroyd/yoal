import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expiryFrom, formatRemaining, parseDuration, remoteCommand, shellQuote } from './aws.ts';

describe('remoteCommand', () => {
	// What sshd does with it: one `sh -c`. A stand-in `sudo` that just execs its arguments.
	function runRemote(command: string): string {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-aws-test-'));
		try {
			writeFileSync(join(dir, 'sudo'), '#!/bin/sh\nexec "$@"\n');
			chmodSync(join(dir, 'sudo'), 0o755);
			const result = Bun.spawnSync(['sh', '-c', command], { env: { PATH: `${dir}:${process.env.PATH}`, HOME: '/nowhere' }, stdout: 'pipe', stderr: 'pipe' });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			return result.stdout.toString();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	test('every argument reaches the remote process as it was given', () => {
		const args = ["it's", '$HOME', 'a  b', '"q"', '`id`', '; echo pwned', '', '*', 'x\ny'];
		expect(runRemote(remoteCommand(['printf', '[%s]\\n', ...args]))).toBe(args.map((arg) => `[${arg}]\n`).join(''));
	});

	test('env and workdir', () => {
		const out = runRemote(remoteCommand(['sh', '-c', 'echo "$PWD $YOAL_X"'], { env: { YOAL_X: "a b'c" }, workdir: '/tmp' }));
		expect(out).toBe("/tmp a b'c\n");
	});

	test('refuses an environment name the shell would read as code', () => {
		expect(() => remoteCommand(['true'], { env: { 'X;rm': '1' } })).toThrow();
	});

	test('plain words stay unquoted', () => {
		expect(shellQuote('/opt/yoal-lab-src')).toBe('/opt/yoal-lab-src');
		expect(shellQuote('a b')).toBe("'a b'");
	});
});

describe('expiry', () => {
	test('durations', () => {
		expect(parseDuration('3h')).toBe(3 * 3600_000);
		expect(parseDuration('90m')).toBe(90 * 60_000);
		expect(parseDuration('1h30m')).toBe(90 * 60_000);
		for (const bad of ['', 'h', '3', '3d', '-1h', '1.5h']) expect(() => parseDuration(bad)).toThrow();
	});

	test('expiry is UTC to the second, within 10 minutes and 24 hours', () => {
		const now = Date.parse('2026-12-08T10:00:00.123Z');
		expect(expiryFrom(now, 3 * 3600_000)).toBe('2026-12-08T13:00:00Z');
		expect(() => expiryFrom(now, 60_000)).toThrow();
		expect(() => expiryFrom(now, 25 * 3600_000)).toThrow();
	});

	test('remaining', () => {
		const now = Date.parse('2026-12-08T10:00:00Z');
		expect(formatRemaining('2026-12-08T12:05:00Z', now)).toBe('2h05m left');
		expect(formatRemaining('2026-12-08T10:20:00Z', now)).toBe('20m left');
		expect(formatRemaining('2026-12-08T09:00:00Z', now)).toBe('expired');
	});
});
