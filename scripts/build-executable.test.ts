import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildExecutable, POLYGLOT_HEADER, stripLeadingShebang, wrapExecutableBundle } from './build-executable.ts';

const REPO = resolve(import.meta.dir, '..');

describe('build-executable', () => {
	test('stripLeadingShebang removes a top-line hashbang and keeps normal code intact', () => {
		expect(stripLeadingShebang('#!/usr/bin/env bun\n// @bun\nconsole.log(1);\n')).toBe('// @bun\nconsole.log(1);\n');
		expect(stripLeadingShebang('// @bun\nconsole.log(1);\n')).toBe('// @bun\nconsole.log(1);\n');
	});

	test('wrapExecutableBundle puts the POSIX/Bun polyglot header at byte 0 with // @bun', () => {
		const wrapped = wrapExecutableBundle('#!/usr/bin/env bun\n// @bun\nconsole.log(42);');
		expect(wrapped.startsWith(`${POLYGLOT_HEADER}\n// @bun\nconsole.log(42);`)).toBe(true);
		expect(wrapped.indexOf('#!')).toBe(0);
		expect(wrapped.lastIndexOf('#!')).toBe(0);
	});

	test('builds a directly executable stage-0 updater with --define and symlink invocation', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-build-exec-'));
		try {
			const outfile = join(dir, 'yoal-updated');
			const built = await buildExecutable({
				entry: join(REPO, 'scripts', 'update-self', 'main.ts'),
				outfile,
				define: { YOAL_UPDATER_BUILD: '"deadbeef1234"' },
			});
			// Bundled updater should be ~200 KiB, not an ~85 MiB embedded Bun runtime.
			expect(built.bytes).toBeLessThan(2 * 1024 * 1024);
			expect((statSync(outfile).mode & 0o111) !== 0).toBe(true);
			expect(readFileSync(outfile, 'utf8').startsWith('#!/bin/sh\n')).toBe(true);

			const run = (bin: string, args: string[]) =>
				Bun.spawnSync({
					cmd: [bin, ...args],
					env: { ...process.env, YOAL_BUN_BIN: process.execPath },
					stdout: 'pipe',
					stderr: 'pipe',
				});

			const direct = run(outfile, ['--version']);
			expect(direct.exitCode).toBe(0);
			expect(new TextDecoder().decode(direct.stdout).trim()).toMatch(/^\d+\.\d+\.\d+\+deadbeef1234$/);

			// Symlink invocation (mirrors yoal-builder -> yoal-agent) must preserve argv.
			const link = join(dir, 'yoal-updated-link');
			symlinkSync('yoal-updated', link);
			chmodSync(outfile, 0o755);
			const viaLink = run(link, ['--version']);
			expect(viaLink.exitCode).toBe(0);
			expect(new TextDecoder().decode(viaLink.stdout).trim()).toMatch(/^\d+\.\d+\.\d+\+deadbeef1234$/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
