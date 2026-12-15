import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	BuildCacheManager,
	PACKAGE_MANAGER_SPECS,
	deriveCacheKey,
	detectPackageManager,
	resolveEffectiveTrust,
} from './cache.ts';
import { BuildValidationError } from './command.ts';

const root = mkdtempSync(join(tmpdir(), 'yoal-cache-test-'));
let seq = 0;

function freshDir(prefix: string): string {
	const dir = join(root, `${prefix}-${++seq}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('resolveEffectiveTrust', () => {
	test('defaults to untrusted when trust is omitted', () => {
		expect(resolveEffectiveTrust(undefined, 'main')).toBe('untrusted');
		expect(resolveEffectiveTrust('untrusted', 'main')).toBe('untrusted');
	});

	test('allows trusted only for non-PR refs explicitly marked trusted', () => {
		expect(resolveEffectiveTrust('trusted', 'main')).toBe('trusted');
		expect(resolveEffectiveTrust('trusted', 'refs/heads/main')).toBe('trusted');
	});

	test('downgrades pull-request and merge-request refs even if marked trusted', () => {
		expect(resolveEffectiveTrust('trusted', 'refs/pull/42/head')).toBe('untrusted');
		expect(resolveEffectiveTrust('trusted', 'refs/pull/42/merge')).toBe('untrusted');
		expect(resolveEffectiveTrust('trusted', 'pull/42/head')).toBe('untrusted');
		expect(resolveEffectiveTrust('trusted', 'pr/7')).toBe('untrusted');
		expect(resolveEffectiveTrust('trusted', 'refs/merge-requests/9/head')).toBe('untrusted');
		expect(resolveEffectiveTrust('trusted', 'refs/heads/pull/42/head')).toBe('untrusted');
		expect(resolveEffectiveTrust('trusted', '')).toBe('untrusted');
	});
});

describe('deriveCacheKey', () => {
	test('is deterministic and isolates projects, trust levels, refs and package managers', () => {
		const aMainBun = deriveCacheKey({ projectId: 'prj_alpha', trust: 'trusted', ref: 'main', packageManager: 'bun' });
		const aMainBun2 = deriveCacheKey({ projectId: 'prj_alpha', trust: 'trusted', ref: 'main', packageManager: 'bun' });
		const aMainNpm = deriveCacheKey({ projectId: 'prj_alpha', trust: 'trusted', ref: 'main', packageManager: 'npm' });
		const bMainBun = deriveCacheKey({ projectId: 'prj_beta', trust: 'trusted', ref: 'main', packageManager: 'bun' });
		const aPr1Bun = deriveCacheKey({ projectId: 'prj_alpha', trust: 'untrusted', ref: 'refs/pull/1/head', packageManager: 'bun' });
		const aPr2Bun = deriveCacheKey({ projectId: 'prj_alpha', trust: 'untrusted', ref: 'refs/pull/2/head', packageManager: 'bun' });

		expect(aMainBun).toEqual(aMainBun2);
		expect(aMainBun.scopeDir).toBe('trusted');
		expect(aMainBun.id).not.toBe(aMainNpm.id);
		expect(aMainBun.projectDir).not.toBe(bMainBun.projectDir);
		expect(aMainBun.scopeDir).not.toBe(aPr1Bun.scopeDir);
		expect(aPr1Bun.scopeDir).toStartWith('untrusted-');
		expect(aPr1Bun.scopeDir).not.toBe(aPr2Bun.scopeDir);
	});

	test('prevents project id sanitization collisions and path traversal', () => {
		const k1 = deriveCacheKey({ projectId: 'proj_a/b', trust: 'trusted', ref: 'main', packageManager: 'npm' });
		const k2 = deriveCacheKey({ projectId: 'proj_ab', trust: 'trusted', ref: 'main', packageManager: 'npm' });
		const k3 = deriveCacheKey({ projectId: '../../etc/passwd', trust: 'trusted', ref: 'main', packageManager: 'npm' });

		expect(k1.projectDir).not.toBe(k2.projectDir);
		for (const key of [k1, k2, k3]) {
			expect(key.projectDir).toMatch(/^[A-Za-z0-9_-]+$/);
			expect(key.scopeDir).toMatch(/^[A-Za-z0-9_-]+$/);
		}
	});

	test('untrusted builds can never derive the trusted scope regardless of ref name', () => {
		for (const ref of ['trusted', '../trusted', 'main', 'refs/heads/main', 'refs/pull/1/head']) {
			const key = deriveCacheKey({ projectId: 'prj_1', trust: 'untrusted', ref, packageManager: 'pnpm' });
			expect(key.scopeDir).not.toBe('trusted');
			expect(key.scopeDir).toStartWith('untrusted-');
			expect(key.effectiveTrust).toBe('untrusted');
		}
	});

	test('rejects invalid projectId or unsupported package manager', () => {
		expect(() => deriveCacheKey({ projectId: '', trust: 'trusted', ref: 'main', packageManager: 'bun' })).toThrow(BuildValidationError);
		expect(() => deriveCacheKey({ projectId: 'bad\0id', trust: 'trusted', ref: 'main', packageManager: 'bun' })).toThrow(
			BuildValidationError,
		);
		expect(() =>
			deriveCacheKey({ projectId: 'x'.repeat(257), trust: 'trusted', ref: 'main', packageManager: 'bun' }),
		).toThrow(BuildValidationError);
	});
});

describe('detectPackageManager', () => {
	test('detects bun, pnpm, yarn and npm lockfiles with expected env vars', async () => {
		const cases = [
			['bun.lock', 'bun', 'BUN_INSTALL_CACHE_DIR'],
			['bun.lockb', 'bun', 'BUN_INSTALL_CACHE_DIR'],
			['pnpm-lock.yaml', 'pnpm', 'npm_config_store_dir'],
			['yarn.lock', 'yarn', 'YARN_CACHE_FOLDER'],
			['package-lock.json', 'npm', 'npm_config_cache'],
			['npm-shrinkwrap.json', 'npm', 'npm_config_cache'],
		] as const;
		for (const [lockfile, expectedPm, expectedEnv] of cases) {
			const dir = freshDir(`pm-${expectedPm}`);
			writeFileSync(join(dir, lockfile), '');
			const detected = await detectPackageManager(dir);
			expect(detected).toBe(expectedPm);
			expect(PACKAGE_MANAGER_SPECS[detected!].envVar).toBe(expectedEnv);
		}
	});

	test('falls back to repo root for monorepos and returns null when no lockfile exists', async () => {
		const repo = freshDir('monorepo');
		const sub = join(repo, 'apps', 'web');
		mkdirSync(sub, { recursive: true });
		expect(await detectPackageManager(sub, repo)).toBeNull();

		writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
		expect(await detectPackageManager(sub, repo)).toBe('pnpm');

		// A lockfile in workDir takes precedence over repo root.
		writeFileSync(join(sub, 'bun.lock'), '{}');
		expect(await detectPackageManager(sub, repo)).toBe('bun');
	});

	test('ignores symlinked lockfiles', async () => {
		const repo = freshDir('symlink-lock');
		const outside = freshDir('outside');
		writeFileSync(join(outside, 'target'), 'not-a-lockfile');
		symlinkSync(join(outside, 'target'), join(repo, 'package-lock.json'));
		expect(await detectPackageManager(repo)).toBeNull();
	});
});

describe('BuildCacheManager', () => {
	let clock = 1_700_000_000_000;
	beforeEach(() => {
		clock = 1_700_000_000_000;
	});

	test('creates isolated directories with private root permissions and metadata outside data/', async () => {
		const buildDir = freshDir('manager-iso');
		const mgr = new BuildCacheManager({ buildDir, now: () => clock });

		const projATrusted = await mgr.prepare({
			projectId: 'prj_a',
			trust: 'trusted',
			ref: 'main',
			packageManager: 'bun',
			cacheEpoch: 0,
			buildUser: null,
		});
		const projAUntrusted = await mgr.prepare({
			projectId: 'prj_a',
			trust: 'untrusted',
			ref: 'refs/pull/12/head',
			packageManager: 'bun',
			cacheEpoch: 0,
			buildUser: null,
		});
		const projBTrusted = await mgr.prepare({
			projectId: 'prj_b',
			trust: 'trusted',
			ref: 'main',
			packageManager: 'bun',
			cacheEpoch: 0,
			buildUser: null,
		});

		expect(projATrusted.hostDir).not.toBe(projAUntrusted.hostDir);
		expect(projATrusted.hostDir).not.toBe(projBTrusted.hostDir);
		expect(statSync(mgr.cachesRoot).mode & 0o777).toBe(0o700);
		expect(existsSync(join(projATrusted.entryDir, 'meta.json'))).toBe(true);
		expect(existsSync(join(projATrusted.hostDir, 'meta.json'))).toBe(false);
	});

	test('tracks buildUser ownership to avoid redundant recursive chowns', async () => {
		const buildDir = freshDir('manager-chown');
		const mgr = new BuildCacheManager({ buildDir, now: () => clock });

		const first = await mgr.prepare({
			projectId: 'prj_own',
			trust: 'trusted',
			ref: 'main',
			packageManager: 'npm',
			cacheEpoch: 0,
			buildUser: 'yoal-build',
		});
		expect(first.needsChown).toBe(true);
		await mgr.recordOwner(first, 'yoal-build');

		const second = await mgr.prepare({
			projectId: 'prj_own',
			trust: 'trusted',
			ref: 'main',
			packageManager: 'npm',
			cacheEpoch: 0,
			buildUser: 'yoal-build',
		});
		expect(second.needsChown).toBe(false);

		const changedUser = await mgr.prepare({
			projectId: 'prj_own',
			trust: 'trusted',
			ref: 'main',
			packageManager: 'npm',
			cacheEpoch: 0,
			buildUser: 'other-build',
		});
		expect(changedUser.needsChown).toBe(true);
	});

	test('clearing cache via cacheEpoch wipes all scopes for that project only', async () => {
		const buildDir = freshDir('manager-epoch');
		const mgr = new BuildCacheManager({ buildDir, now: () => clock });

		const aTrusted = await mgr.prepare({ projectId: 'prj_a', trust: 'trusted', ref: 'main', packageManager: 'bun', cacheEpoch: 0, buildUser: null });
		const aPr = await mgr.prepare({ projectId: 'prj_a', trust: 'untrusted', ref: 'refs/pull/5/head', packageManager: 'npm', cacheEpoch: 0, buildUser: null });
		const bTrusted = await mgr.prepare({ projectId: 'prj_b', trust: 'trusted', ref: 'main', packageManager: 'bun', cacheEpoch: 0, buildUser: null });

		writeFileSync(join(aTrusted.hostDir, 'pkg.tgz'), 'cached-a-trusted');
		writeFileSync(join(aPr.hostDir, 'pr.tgz'), 'cached-a-pr');
		writeFileSync(join(bTrusted.hostDir, 'b.tgz'), 'cached-b');

		// Bump epoch for project A.
		const aCleared = await mgr.prepare({ projectId: 'prj_a', trust: 'trusted', ref: 'main', packageManager: 'bun', cacheEpoch: 1, buildUser: null });
		expect(existsSync(join(aCleared.hostDir, 'pkg.tgz'))).toBe(false);
		expect(existsSync(join(aPr.hostDir, 'pr.tgz'))).toBe(false);
		// Project B is untouched.
		expect(readFileSync(join(bTrusted.hostDir, 'b.tgz'), 'utf8')).toBe('cached-b');
	});

	test('enforces per-cache LRU size cap by evicting oldest files first', async () => {
		const buildDir = freshDir('manager-lru-entry');
		const mgr = new BuildCacheManager({ buildDir, maxCacheBytes: 150, maxTotalCacheBytes: 1000, now: () => clock });

		const cache = await mgr.prepare({ projectId: 'prj_lru', trust: 'trusted', ref: 'main', packageManager: 'npm', cacheEpoch: 0, buildUser: null });
		const subDir = join(cache.hostDir, 'nested');
		mkdirSync(subDir, { recursive: true });

		const oldest = join(subDir, 'oldest.bin');
		const middle = join(cache.hostDir, 'middle.bin');
		const newest = join(cache.hostDir, 'newest.bin');
		writeFileSync(oldest, Buffer.alloc(80, 1));
		writeFileSync(middle, Buffer.alloc(80, 2));
		writeFileSync(newest, Buffer.alloc(60, 3));
		utimesSync(oldest, 1_700_000_100, 1_700_000_100);
		utimesSync(middle, 1_700_000_200, 1_700_000_200);
		utimesSync(newest, 1_700_000_300, 1_700_000_300);

		const stats = await mgr.finalize(cache);
		expect(stats.prunedFiles).toBe(1);
		expect(stats.sizeBytes).toBe(140);
		expect(existsSync(oldest)).toBe(false);
		expect(existsSync(subDir)).toBe(false); // empty dir cleaned up
		expect(existsSync(middle)).toBe(true);
		expect(existsSync(newest)).toBe(true);
	});

	test('enforces global LRU cap across caches while preserving the active cache and epoch.json', async () => {
		const buildDir = freshDir('manager-lru-global');
		const mgr = new BuildCacheManager({ buildDir, maxCacheBytes: 200, maxTotalCacheBytes: 250, now: () => clock });

		clock = 1_700_000_001_000;
		const p1 = await mgr.prepare({ projectId: 'prj_1', trust: 'trusted', ref: 'main', packageManager: 'bun', cacheEpoch: 2, buildUser: null });
		writeFileSync(join(p1.hostDir, 'a.bin'), Buffer.alloc(120, 1));
		await mgr.finalize(p1);

		clock = 1_700_000_002_000;
		const p2 = await mgr.prepare({ projectId: 'prj_2', trust: 'trusted', ref: 'main', packageManager: 'bun', cacheEpoch: 0, buildUser: null });
		writeFileSync(join(p2.hostDir, 'b.bin'), Buffer.alloc(120, 2));
		await mgr.finalize(p2);

		clock = 1_700_000_003_000;
		const p3 = await mgr.prepare({ projectId: 'prj_3', trust: 'trusted', ref: 'main', packageManager: 'bun', cacheEpoch: 0, buildUser: null });
		writeFileSync(join(p3.hostDir, 'c.bin'), Buffer.alloc(120, 3));
		const stats = await mgr.finalize(p3);

		// Total was 360 > 250, so oldest (p1) is evicted, leaving p2 + p3 (240 <= 250).
		expect(stats.evictedCaches).toBe(1);
		expect(existsSync(p1.entryDir)).toBe(false);
		expect(existsSync(join(mgr.cachesRoot, p1.key.projectDir, 'epoch.json'))).toBe(true);
		expect(existsSync(p2.entryDir)).toBe(true);
		expect(existsSync(p3.entryDir)).toBe(true);
	});

	test('strips escaping symlinks inside data/ without touching outside targets', async () => {
		const buildDir = freshDir('manager-symlink');
		const outside = freshDir('outside-secret');
		const secretFile = join(outside, 'secret.txt');
		writeFileSync(secretFile, 'do-not-delete');

		const mgr = new BuildCacheManager({ buildDir, now: () => clock });
		const cache = await mgr.prepare({ projectId: 'prj_sym', trust: 'trusted', ref: 'main', packageManager: 'yarn', cacheEpoch: 0, buildUser: null });

		writeFileSync(join(cache.hostDir, 'real.txt'), 'ok');
		symlinkSync('real.txt', join(cache.hostDir, 'safe-rel'));
		symlinkSync(secretFile, join(cache.hostDir, 'escape-abs'));
		symlinkSync('../../../../etc/passwd', join(cache.hostDir, 'escape-rel'));

		const stats = await mgr.finalize(cache);
		expect(stats.removedSymlinks).toBe(2);
		expect(existsSync(join(cache.hostDir, 'escape-abs'))).toBe(false);
		expect(existsSync(join(cache.hostDir, 'escape-rel'))).toBe(false);
		expect(existsSync(join(cache.hostDir, 'safe-rel'))).toBe(true);
		// Outside target must remain completely untouched.
		expect(readFileSync(secretFile, 'utf8')).toBe('do-not-delete');
	});
});
