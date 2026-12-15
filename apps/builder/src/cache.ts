import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, rmdir, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { BuildTrust } from '@yoal/contracts';
import { BuildValidationError } from './command.ts';

/**
 * Isolated per-project package-manager dependency cache for git builds (D504).
 *
 * Layout under `<YOAL_BUILD_DIR>/caches` (daemon-owned `0700`, untraversable by `yoal-build`):
 *   caches/
 *     <projectKey>/               (0700 root)
 *       epoch.json                (0600 root — tracks `BuildService.clearCache` epoch)
 *       <scope>/                  (0700 root — `trusted` or `untrusted-<refHash>`)
 *         <pm>/                   (0700 root — `bun` | `pnpm` | `yarn` | `npm`)
 *           meta.json             (0600 root — lastUsedAt, sizeBytes, owner; never mounted)
 *           data/                 (0700 yoal-build — the ONLY directory bind-mounted into the unit)
 *
 * Security invariants:
 * - Never shared across projects (`projectKey` hashes `projectId`).
 * - Never shared across trust levels (`trusted` vs `untrusted-<refHash>`), and PR/MR refs
 *   cannot name their way into `trusted` even if a caller mislabels them.
 * - Metadata (`epoch.json`, `meta.json`) stays outside `data/`, so untrusted build code cannot
 *   forge LRU timestamps or bypass cache clearing.
 * - All directory walks use `lstat` and remove escaping symlinks without following them.
 */

export const PACKAGE_MANAGERS = ['bun', 'pnpm', 'yarn', 'npm'] as const;
export type PackageManager = (typeof PACKAGE_MANAGERS)[number];

export interface PackageManagerSpec {
	name: PackageManager;
	envVar: 'BUN_INSTALL_CACHE_DIR' | 'npm_config_cache' | 'npm_config_store_dir' | 'YARN_CACHE_FOLDER';
	/** Mount target relative to the sandbox's scratch `$HOME`. */
	homeRelPath: string;
	/** Lockfiles selecting this package manager, in priority order. */
	lockfiles: readonly string[];
}

export const PACKAGE_MANAGER_SPECS: Readonly<Record<PackageManager, PackageManagerSpec>> = {
	bun: {
		name: 'bun',
		envVar: 'BUN_INSTALL_CACHE_DIR',
		homeRelPath: '.bun/install/cache',
		lockfiles: ['bun.lock', 'bun.lockb'],
	},
	pnpm: {
		name: 'pnpm',
		envVar: 'npm_config_store_dir',
		homeRelPath: '.local/share/pnpm/store',
		lockfiles: ['pnpm-lock.yaml'],
	},
	yarn: {
		name: 'yarn',
		envVar: 'YARN_CACHE_FOLDER',
		homeRelPath: '.cache/yarn',
		lockfiles: ['yarn.lock'],
	},
	npm: {
		name: 'npm',
		envVar: 'npm_config_cache',
		homeRelPath: '.npm',
		lockfiles: ['package-lock.json', 'npm-shrinkwrap.json'],
	},
};

/** Default per-cache size cap (512 MiB). */
export const DEFAULT_CACHE_MAX_BYTES = 512 * 1024 * 1024;
/** Default total cache cap across all projects on one Builder node (4 GiB). */
export const DEFAULT_CACHE_TOTAL_MAX_BYTES = 4 * 1024 * 1024 * 1024;

const UNTRUSTED_REF = /^(?:refs\/(?:pull|merge-requests|for)\/|(?:pull|pr)\/)/i;

function shortHash(value: string): string {
	return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/**
 * Defense-in-depth trust resolution on the Builder. Fails closed to `'untrusted'` when trust is
 * omitted (e.g. an older control plane) or when `ref` is a pull-request / merge-request ref.
 */
export function resolveEffectiveTrust(trust: BuildTrust | undefined, ref: string): BuildTrust {
	if (trust !== 'trusted') return 'untrusted';
	const trimmed = ref.trim();
	const norm = trimmed.replace(/^refs\/heads\//, '');
	if (!trimmed || UNTRUSTED_REF.test(trimmed) || UNTRUSTED_REF.test(norm)) return 'untrusted';
	return 'trusted';
}

export interface CacheKeyInput {
	projectId: string;
	trust?: BuildTrust;
	ref: string;
	packageManager: PackageManager;
}

export interface CacheKey {
	projectDir: string;
	scopeDir: string;
	pmDir: PackageManager;
	/** Canonical key `<projectDir>/<scopeDir>/<pmDir>`. */
	id: string;
	effectiveTrust: BuildTrust;
}

/**
 * Derive a collision-free, path-safe cache key from `(projectId, trust, ref, packageManager)`.
 * Two different projects never collide, and an untrusted build can never derive `'trusted'`.
 */
export function deriveCacheKey(input: CacheKeyInput): CacheKey {
	const projectId = input.projectId.trim();
	if (!projectId) throw new BuildValidationError('projectId is required for build cache key');
	if (projectId.length > 256 || projectId.includes('\0'))
		throw new BuildValidationError('Invalid projectId for build cache key');
	if (!PACKAGE_MANAGERS.includes(input.packageManager))
		throw new BuildValidationError(`Unsupported package manager "${String(input.packageManager)}"`);

	const prefix = projectId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'proj';
	const projectDir = `${prefix}-${shortHash(projectId)}`;
	const effectiveTrust = resolveEffectiveTrust(input.trust, input.ref);
	const scopeDir =
		effectiveTrust === 'trusted' ? 'trusted' : `untrusted-${shortHash(input.ref.trim() || 'unknown')}`;
	const pmDir = input.packageManager;
	return {
		projectDir,
		scopeDir,
		pmDir,
		id: `${projectDir}/${scopeDir}/${pmDir}`,
		effectiveTrust,
	};
}

/**
 * Detect the project's package manager from lockfiles in `workDir`, falling back to `repoRoot`
 * (monorepos whose lockfile lives at the repository root). Uses `lstat` and matches regular files
 * only, never following untrusted symlinks.
 */
export async function detectPackageManager(workDir: string, repoRoot?: string): Promise<PackageManager | null> {
	const dirs = repoRoot && repoRoot !== workDir ? [workDir, repoRoot] : [workDir];
	for (const dir of dirs) {
		for (const pm of PACKAGE_MANAGERS) {
			for (const lockfile of PACKAGE_MANAGER_SPECS[pm].lockfiles) {
				try {
					const stat = await lstat(join(dir, lockfile));
					if (stat.isFile()) return pm;
				} catch {
					// Not present in this directory.
				}
			}
		}
	}
	return null;
}

export interface BuildCacheOptions {
	buildDir: string;
	/** Maximum size of one `(project, scope, pm)` cache directory in bytes. */
	maxCacheBytes?: number;
	/** Maximum combined size across all git-build caches in `<buildDir>/caches`. */
	maxTotalCacheBytes?: number;
	/** Injectable clock for deterministic LRU tests. */
	now?: () => number;
}

export interface PrepareCacheInput {
	projectId: string;
	trust?: BuildTrust;
	ref: string;
	packageManager: PackageManager;
	cacheEpoch?: number;
	buildUser: string | null;
}

export interface PreparedCache {
	key: CacheKey;
	packageManager: PackageManager;
	envVar: PackageManagerSpec['envVar'];
	homeRelPath: string;
	/** Host directory mounted into the build (`.../data`). */
	hostDir: string;
	/** Parent entry directory holding `meta.json` and `data/` (never mounted). */
	entryDir: string;
	/** True when `hostDir` should be chowned to `buildUser` before the build runs. */
	needsChown: boolean;
}

export interface CacheFinalizeStats {
	sizeBytes: number;
	prunedFiles: number;
	prunedBytes: number;
	removedSymlinks: number;
	evictedCaches: number;
}

interface CacheMeta {
	projectId: string;
	scope: string;
	packageManager: PackageManager;
	epoch: number;
	lastUsedAt: number;
	sizeBytes: number;
	owner: string | null;
}

interface EpochRecord {
	epoch: number;
	updatedAt: number;
}

interface WalkedFile {
	path: string;
	size: number;
	lastUsedMs: number;
}

async function readJsonFile<T>(path: string): Promise<T | null> {
	try {
		return JSON.parse(await readFile(path, 'utf8')) as T;
	} catch {
		return null;
	}
}

async function writePrivateJson(path: string, value: unknown): Promise<void> {
	await writeFile(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
	await chmod(path, 0o600).catch(() => undefined);
}

function isInsideRoot(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch {
		return false;
	}
}

export class BuildCacheManager {
	readonly cachesRoot: string;
	readonly maxCacheBytes: number;
	readonly maxTotalCacheBytes: number;
	private readonly now: () => number;

	constructor(options: BuildCacheOptions) {
		this.cachesRoot = join(options.buildDir, 'caches');
		const total = Math.max(1, Math.floor(options.maxTotalCacheBytes ?? DEFAULT_CACHE_TOTAL_MAX_BYTES));
		const perCache = Math.max(1, Math.floor(options.maxCacheBytes ?? DEFAULT_CACHE_MAX_BYTES));
		this.maxTotalCacheBytes = total;
		this.maxCacheBytes = Math.min(perCache, total);
		this.now = options.now ?? (() => Date.now());
	}

	/**
	 * Prepare the isolated cache directory for one build job. If `cacheEpoch` changed for this
	 * project, all cached directories for the project are deleted before creating the fresh one.
	 */
	async prepare(input: PrepareCacheInput): Promise<PreparedCache> {
		const key = deriveCacheKey({
			projectId: input.projectId,
			trust: input.trust,
			ref: input.ref,
			packageManager: input.packageManager,
		});
		const spec = PACKAGE_MANAGER_SPECS[input.packageManager];
		const epoch =
			typeof input.cacheEpoch === 'number' && Number.isInteger(input.cacheEpoch) && input.cacheEpoch >= 0
				? input.cacheEpoch
				: 0;

		await mkdir(this.cachesRoot, { recursive: true, mode: 0o700 });
		await chmod(this.cachesRoot, 0o700).catch(() => undefined);

		const projectPath = join(this.cachesRoot, key.projectDir);
		await mkdir(projectPath, { recursive: true, mode: 0o700 });
		await chmod(projectPath, 0o700).catch(() => undefined);

		await this.reconcileProjectEpoch(projectPath, epoch);

		const scopePath = join(projectPath, key.scopeDir);
		const entryDir = join(scopePath, key.pmDir);
		const hostDir = join(entryDir, 'data');

		await mkdir(scopePath, { recursive: true, mode: 0o700 });
		await mkdir(entryDir, { recursive: true, mode: 0o700 });

		const existed = await pathExists(hostDir);
		await mkdir(hostDir, { recursive: true, mode: 0o700 });

		const metaPath = join(entryDir, 'meta.json');
		const existingMeta = await readJsonFile<CacheMeta>(metaPath);
		const needsChown = Boolean(input.buildUser) && (!existed || existingMeta?.owner !== input.buildUser);

		const meta: CacheMeta = {
			projectId: input.projectId.trim(),
			scope: key.scopeDir,
			packageManager: key.pmDir,
			epoch,
			lastUsedAt: this.now(),
			sizeBytes: existingMeta?.sizeBytes ?? 0,
			owner: existed ? (existingMeta?.owner ?? null) : null,
		};
		await writePrivateJson(metaPath, meta);

		return {
			key,
			packageManager: key.pmDir,
			envVar: spec.envVar,
			homeRelPath: spec.homeRelPath,
			hostDir,
			entryDir,
			needsChown,
		};
	}

	/** Record that `hostDir` has been handed over to `buildUser` so subsequent builds skip `chown -R`. */
	async recordOwner(prepared: PreparedCache, buildUser: string): Promise<void> {
		const metaPath = join(prepared.entryDir, 'meta.json');
		const existing = await readJsonFile<CacheMeta>(metaPath);
		if (!existing) return;
		await writePrivateJson(metaPath, { ...existing, owner: buildUser });
	}

	/**
	 * Post-build maintenance: strip escaping symlinks, enforce the per-cache LRU size cap, update
	 * metadata, and evict least-recently-used caches if the node-wide total exceeds its cap.
	 */
	async finalize(prepared: PreparedCache): Promise<CacheFinalizeStats> {
		const { files, totalBytes, removedSymlinks } = await this.scanAndSanitize(prepared.hostDir);
		let remainingBytes = totalBytes;
		let prunedFiles = 0;
		let prunedBytes = 0;

		if (remainingBytes > this.maxCacheBytes) {
			files.sort((a, b) => a.lastUsedMs - b.lastUsedMs || a.path.localeCompare(b.path));
			for (const file of files) {
				if (remainingBytes <= this.maxCacheBytes) break;
				try {
					await unlink(file.path);
					remainingBytes -= file.size;
					prunedFiles += 1;
					prunedBytes += file.size;
				} catch {
					// File may already be gone.
				}
			}
			await this.removeEmptyDirs(prepared.hostDir, false);
		}

		const metaPath = join(prepared.entryDir, 'meta.json');
		const existing = await readJsonFile<CacheMeta>(metaPath);
		if (existing) {
			await writePrivateJson(metaPath, {
				...existing,
				lastUsedAt: this.now(),
				sizeBytes: Math.max(0, remainingBytes),
			});
		}

		const evictedCaches = await this.pruneGlobal(prepared.entryDir);

		return {
			sizeBytes: Math.max(0, remainingBytes),
			prunedFiles,
			prunedBytes,
			removedSymlinks,
			evictedCaches,
		};
	}

	private async reconcileProjectEpoch(projectPath: string, requestedEpoch: number): Promise<void> {
		const epochPath = join(projectPath, 'epoch.json');
		const stored = await readJsonFile<EpochRecord>(epochPath);
		const storedEpoch =
			stored && typeof stored.epoch === 'number' && Number.isInteger(stored.epoch) && stored.epoch >= 0
				? stored.epoch
				: null;

		const shouldClear =
			(storedEpoch !== null && requestedEpoch !== storedEpoch) || (storedEpoch === null && requestedEpoch > 0);
		if (shouldClear) {
			const entries = await readdir(projectPath, { withFileTypes: true }).catch(() => []);
			for (const entry of entries) {
				if (entry.name === 'epoch.json') continue;
				await rm(join(projectPath, entry.name), { recursive: true, force: true }).catch(() => undefined);
			}
		}
		if (shouldClear || storedEpoch === null) {
			await writePrivateJson(epochPath, { epoch: requestedEpoch, updatedAt: this.now() } satisfies EpochRecord);
		}
	}

	/** Walk `hostDir` using `lstat` only, unlinking any symlink that escapes `hostDir`. */
	private async scanAndSanitize(
		hostDir: string,
	): Promise<{ files: WalkedFile[]; totalBytes: number; removedSymlinks: number }> {
		const realRoot = await realpath(hostDir).catch(() => hostDir);
		const files: WalkedFile[] = [];
		let totalBytes = 0;
		let removedSymlinks = 0;

		const walk = async (dir: string): Promise<void> => {
			const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
			for (const entry of entries) {
				const fullPath = join(dir, entry.name);
				let stat;
				try {
					stat = await lstat(fullPath);
				} catch {
					continue;
				}
				if (stat.isSymbolicLink()) {
					let escaping = true;
					try {
						const linkTarget = await readlink(fullPath);
						if (!isAbsolute(linkTarget)) {
							const resolved = resolve(dirname(fullPath), linkTarget);
							if (isInsideRoot(realRoot, resolved)) escaping = false;
						}
					} catch {
						escaping = true;
					}
					if (escaping) {
						await unlink(fullPath).catch(() => undefined);
						removedSymlinks += 1;
					}
					continue;
				}
				if (stat.isDirectory()) {
					await walk(fullPath);
					continue;
				}
				if (stat.isFile()) {
					files.push({
						path: fullPath,
						size: stat.size,
						lastUsedMs: Math.max(stat.atimeMs, stat.mtimeMs),
					});
					totalBytes += stat.size;
				}
			}
		};

		await walk(realRoot);
		return { files, totalBytes, removedSymlinks };
	}

	private async removeEmptyDirs(dir: string, removeSelf: boolean): Promise<boolean> {
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
		let hasRemaining = false;
		for (const entry of entries) {
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				const removed = await this.removeEmptyDirs(fullPath, true);
				if (!removed) hasRemaining = true;
			} else {
				hasRemaining = true;
			}
		}
		if (!hasRemaining && removeSelf) {
			try {
				await rmdir(dir);
				return true;
			} catch {
				return false;
			}
		}
		return false;
	}

	/** Evict least-recently-used cache entries across projects until total size fits `maxTotalCacheBytes`. */
	private async pruneGlobal(keepEntryDir: string): Promise<number> {
		const entries: Array<{ entryDir: string; scopePath: string; lastUsedAt: number; sizeBytes: number }> = [];
		const projectDirs = await readdir(this.cachesRoot, { withFileTypes: true }).catch(() => []);
		for (const project of projectDirs) {
			if (!project.isDirectory()) continue;
			const projectPath = join(this.cachesRoot, project.name);
			const scopes = await readdir(projectPath, { withFileTypes: true }).catch(() => []);
			for (const scope of scopes) {
				if (!scope.isDirectory()) continue;
				const scopePath = join(projectPath, scope.name);
				const pms = await readdir(scopePath, { withFileTypes: true }).catch(() => []);
				for (const pm of pms) {
					if (!pm.isDirectory()) continue;
					const entryDir = join(scopePath, pm.name);
					const meta = await readJsonFile<CacheMeta>(join(entryDir, 'meta.json'));
					const sizeBytes =
						meta && typeof meta.sizeBytes === 'number' && Number.isFinite(meta.sizeBytes) && meta.sizeBytes >= 0
							? meta.sizeBytes
							: (await this.scanAndSanitize(join(entryDir, 'data'))).totalBytes;
					const lastUsedAt =
						meta && typeof meta.lastUsedAt === 'number' && Number.isFinite(meta.lastUsedAt) ? meta.lastUsedAt : 0;
					entries.push({ entryDir, scopePath, lastUsedAt, sizeBytes });
				}
			}
		}

		let grandTotal = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
		if (grandTotal <= this.maxTotalCacheBytes) return 0;

		const evictable = entries
			.filter((entry) => entry.entryDir !== keepEntryDir)
			.sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.entryDir.localeCompare(b.entryDir));

		let evicted = 0;
		const touchedScopes = new Set<string>();
		for (const entry of evictable) {
			if (grandTotal <= this.maxTotalCacheBytes) break;
			await rm(entry.entryDir, { recursive: true, force: true }).catch(() => undefined);
			grandTotal -= entry.sizeBytes;
			evicted += 1;
			touchedScopes.add(entry.scopePath);
		}

		for (const scopePath of touchedScopes) {
			const remaining = await readdir(scopePath).catch(() => []);
			if (remaining.length === 0) await rmdir(scopePath).catch(() => undefined);
		}
		return evicted;
	}
}
