import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { assembleRelease } from '../update-self/updater.ts';
import { BUN_PINNED_VERSION, bunAsset, compareBunVersions, ensureBunVersion, prepareReleaseBun } from './bun.ts';
import { upgradeSystemPackages } from './system-packages.ts';

const repo = join(import.meta.dir, '..', '..');
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in Bun: a script that prints its version. */
function fakeBun(path: string, version: string): void {
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, `#!/bin/sh\necho ${version}\n`);
	chmodSync(path, 0o755);
}

/** /opt/yoal as install.sh and an older stage-0 leave it: a plain shared Bun, releases linked to it. */
function host(sharedVersion = '1.4.0') {
	const opt = mkdtempSync(join(tmpdir(), 'yoal-bun-'));
	dirs.push(opt);
	const root = join(opt, 'runtime');
	fakeBun(join(root, 'bin', 'bun'), sharedVersion);
	const release = (name: string) => {
		const dir = join(opt, 'releases', name);
		mkdirSync(join(dir, 'runtime', 'bin'), { recursive: true });
		for (const link of ['runtime/bun', 'runtime/bunx', 'runtime/bin/bun', 'runtime/bin/bunx']) symlinkSync(join(root, 'bin', 'bun'), join(dir, link));
		return dir;
	};
	const old = release('r0');
	const next = release('r1');
	symlinkSync(old, join(opt, 'current'));
	return { opt, root, old, next };
}

function switchCurrent(opt: string, to: string): void {
	rmSync(join(opt, 'current'));
	symlinkSync(to, join(opt, 'current'));
}

describe('the pin', () => {
	test('install.sh and the publish workflow use the same Bun as the pin', () => {
		expect(readFileSync(join(repo, 'install.sh'), 'utf8')).toContain(`BUN_VERSION="\${YOAL_BUN_VERSION:-${BUN_PINNED_VERSION}}"`);
		expect(readFileSync(join(repo, '.github/workflows/publish.yml'), 'utf8')).toContain(`BUN_VERSION: '${BUN_PINNED_VERSION}'`);
	});

	test('x64 without AVX2 gets the baseline build', () => {
		expect(bunAsset('x86_64', 'flags\t\t: fpu sse4_2 avx avx2 bmi2')).toBe('x64');
		expect(bunAsset('x86_64', 'flags\t\t: fpu sse4_2 avx')).toBe('x64-baseline');
		expect(bunAsset('aarch64', null)).toBe('aarch64');
		expect(bunAsset('mips', null)).toBeNull();
		expect(compareBunVersions('1.4.0', '1.4.4')).toBeLessThan(0);
		expect(compareBunVersions('1.10.0', '1.4.4')).toBeGreaterThan(0);
	});

	test('a download that does not match the pinned digest is refused and leaves nothing', async () => {
		const opt = mkdtempSync(join(tmpdir(), 'yoal-bun-'));
		dirs.push(opt);
		const fetch = (async () => new Response('not bun')) as unknown as typeof globalThis.fetch;
		await expect(ensureBunVersion({ asset: 'x64', root: opt, fetch })).rejects.toThrow('digest mismatch');
		expect(existsSync(join(opt, 'versions', BUN_PINNED_VERSION))).toBe(false);
	});
});

describe('a control-plane host', () => {
	test('prepare pins the new release, keeps the running one on its Bun, and the swap carries Bun', async () => {
		const { opt, root, old, next } = host('1.4.0');
		fakeBun(join(root, 'versions', BUN_PINNED_VERSION, 'bun'), BUN_PINNED_VERSION);
		const shared = join(root, 'bin', 'bun');

		expect(await prepareReleaseBun({ release: next, optDir: opt, root, asset: 'x64' })).toBe(true);
		// The plain file became versions/1.4.0, the old release runs it, the new one runs the pin.
		expect(realpathSync(join(old, 'runtime', 'bun'))).toBe(realpathSync(join(root, 'versions', '1.4.0', 'bun')));
		expect(readlinkSync(join(next, 'runtime', 'bun'))).toBe(join(root, 'versions', BUN_PINNED_VERSION, 'bun'));
		expect(readlinkSync(join(next, 'runtime', 'bin', 'bunx'))).toBe(join(root, 'versions', BUN_PINNED_VERSION, 'bunx'));
		// The shared Bun follows `current`; until the switch nothing changes for running services.
		expect(lstatSync(shared).isSymbolicLink()).toBe(true);
		expect(readlinkSync(shared)).toBe(join(opt, 'current', 'runtime', 'bun'));
		expect(realpathSync(shared)).toBe(realpathSync(join(root, 'versions', '1.4.0', 'bun')));

		switchCurrent(opt, next);
		expect(realpathSync(shared)).toBe(realpathSync(join(root, 'versions', BUN_PINNED_VERSION, 'bun')));
		// A revert to the old release brings its Bun back.
		switchCurrent(opt, old);
		expect(realpathSync(shared)).toBe(realpathSync(join(root, 'versions', '1.4.0', 'bun')));

		switchCurrent(opt, next);
		expect(await prepareReleaseBun({ release: next, optDir: opt, root, asset: 'x64' })).toBe(false);
	});

	test('a host already on the pin downloads nothing', async () => {
		const { opt, root, next } = host(BUN_PINNED_VERSION);
		const fetch = (async () => {
			throw new Error('no network expected');
		}) as unknown as typeof globalThis.fetch;
		expect(await prepareReleaseBun({ release: next, optDir: opt, root, asset: 'x64', fetch })).toBe(true);
		await prepareReleaseBun({ release: next, optDir: opt, root, asset: 'x64', fetch });
		expect(realpathSync(join(next, 'runtime', 'bun'))).toBe(realpathSync(join(root, 'versions', BUN_PINNED_VERSION, 'bun')));
	});

	test('a release an older stage-0 assembles after the change links to a real Bun, never back through current', async () => {
		const { opt, root, next } = host('1.4.0');
		fakeBun(join(root, 'versions', BUN_PINNED_VERSION, 'bun'), BUN_PINNED_VERSION);
		await prepareReleaseBun({ release: next, optDir: opt, root, asset: 'x64' });
		switchCurrent(opt, next);
		const later = join(opt, 'releases', 'r2');
		mkdirSync(join(later, 'repo'), { recursive: true });
		assembleRelease(later, join(root, 'bin', 'bun'));
		expect(readlinkSync(join(later, 'runtime', 'bun'))).toBe(realpathSync(join(root, 'versions', BUN_PINNED_VERSION, 'bun')));
		switchCurrent(opt, later);
		expect(realpathSync(join(root, 'bin', 'bun'))).toBe(realpathSync(join(root, 'versions', BUN_PINNED_VERSION, 'bun')));
	});
});

describe('system packages', () => {
	function fakeApt(upgrades: Record<string, string>) {
		const calls: string[][] = [];
		let upgraded = false;
		const versions: Record<string, string> = { podman: '5.4.0', nftables: '1.1.1', fio: '3.38' };
		const run = (argv: string[]) => {
			calls.push(argv);
			if (argv[0] === 'dpkg-query') {
				const current = upgraded ? { ...versions, ...upgrades } : versions;
				const lines = Object.entries(current).map(([name, version]) => `${name}\tinstalled\t${version}`);
				return { code: 1, stdout: lines.join('\n'), stderr: 'some packages are not installed' };
			}
			if (argv.includes('--only-upgrade')) upgraded = true;
			return { code: 0, stdout: '', stderr: '' };
		};
		return { run, calls };
	}

	test('only installed packages are upgraded, once a day, and the change is reported', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-apt-'));
		dirs.push(dir);
		const marker = join(dir, 'marker.json');
		const apt = fakeApt({ podman: '5.7.0' });
		const result = await upgradeSystemPackages({ run: apt.run, marker, env: {}, exists: () => true, now: 1_000 });
		expect(result).toEqual({ status: 'upgraded', upgraded: [{ name: 'podman', from: '5.4.0', to: '5.7.0' }] });
		const install = apt.calls.find((argv) => argv.includes('--only-upgrade'))!;
		expect(install.slice(-3)).toEqual(['podman', 'nftables', 'fio']);
		expect(install).toContain('Dpkg::Options::=--force-confold');
		const again = await upgradeSystemPackages({ run: apt.run, marker, env: {}, exists: () => true, now: 2_000 });
		expect(again).toEqual({ status: 'skipped', reason: 'checked within the last day' });
	});

	test('YOAL_AUTO_UPGRADE_PACKAGES=0 turns it off, and a non-apt host is left alone', async () => {
		const apt = fakeApt({});
		expect(await upgradeSystemPackages({ run: apt.run, env: { YOAL_AUTO_UPGRADE_PACKAGES: '0' }, exists: () => true })).toMatchObject({ status: 'skipped' });
		expect(await upgradeSystemPackages({ run: apt.run, env: {}, exists: () => false })).toEqual({ status: 'skipped', reason: 'not an apt host' });
		expect(apt.calls).toEqual([]);
	});
});
