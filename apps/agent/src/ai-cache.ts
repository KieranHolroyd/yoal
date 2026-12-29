import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { AiModelCacheEntry, AiModelSource } from '@yoal/contracts';

/**
 * Content-addressed node-local AI model weight cache (docs/AI.md §5.4, AI6).
 *
 * Weights are downloaded and verified by the agent into `/var/lib/yoal/models/<manifestHash>/`
 * via atomic staging + rename. Model containers receive only the completed directory read-only
 * and run on an internal Podman network with zero outbound internet access.
 */

export const DEFAULT_AI_MODELS_ROOT = '/var/lib/yoal/models';
const COMPLETE_MARKER = '.yoal-complete.json';

/**
 * Model containers run under `UserNS=auto`, as a host uid that is neither the agent's user nor in
 * its group, and mount the cache read-only. The agent's unit sets UMask=0007, which strips the
 * "other" bits from every `mode:` passed to mkdir/writeFile, so the tree is chmod-ed explicitly
 * (chmod ignores the umask): directories 0755, files 0644. Weights hold no secrets.
 */
async function makeWorldReadable(dir: string): Promise<void> {
	await fs.chmod(dir, 0o755);
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) await makeWorldReadable(path);
		else if (entry.isFile()) await fs.chmod(path, 0o644);
	}
}
const HEX64 = /^[a-f0-9]{64}$/;

interface CompleteMeta {
	manifestHash: string;
	bytes: number;
	completedAt: number;
	lastUsedAt: number;
}

export interface AiModelCacheOptions {
	rootDir?: string;
	maxBytes?: number;
	fetchFn?: typeof fetch;
}

export class AiModelCache {
	readonly rootDir: string;
	readonly maxBytes: number;
	private readonly fetchFn: typeof fetch;
	private readonly inFlight = new Map<string, Promise<string>>();
	private readonly markerCache = new Map<string, { ino: number; size: number; mtimeMs: number; entry: AiModelCacheEntry }>();

	constructor(options: AiModelCacheOptions = {}) {
		this.rootDir = options.rootDir ?? DEFAULT_AI_MODELS_ROOT;
		this.maxBytes = options.maxBytes ?? 50 * 1024 * 1024 * 1024;
		this.fetchFn = options.fetchFn ?? fetch;
	}

	dirFor(manifestHash: string): string {
		if (!HEX64.test(manifestHash)) throw new Error(`Invalid manifestHash: ${manifestHash}`);
		return join(this.rootDir, manifestHash);
	}

	/** Ensure all files for `manifestHash` are downloaded, verified, and atomically published. */
	async ensureCached(
		manifestHash: string,
		source: AiModelSource,
		taskManifest?: Record<string, unknown>,
	): Promise<string> {
		if (!HEX64.test(manifestHash)) throw new Error(`Invalid manifestHash: ${manifestHash}`);
		const existing = this.inFlight.get(manifestHash);
		if (existing) return existing;

		const run = this.ensureCachedInner(manifestHash, source, taskManifest).finally(() => {
			this.inFlight.delete(manifestHash);
		});
		this.inFlight.set(manifestHash, run);
		return run;
	}

	private async ensureCachedInner(
		manifestHash: string,
		source: AiModelSource,
		taskManifest?: Record<string, unknown>,
	): Promise<string> {
		await fs.mkdir(this.rootDir, { recursive: true, mode: 0o755 });
		await fs.chmod(this.rootDir, 0o755);
		const finalDir = this.dirFor(manifestHash);
		const markerPath = join(finalDir, COMPLETE_MARKER);

		try {
			const meta = JSON.parse(await fs.readFile(markerPath, 'utf8')) as CompleteMeta;
			meta.lastUsedAt = Date.now();
			await fs.writeFile(markerPath, JSON.stringify(meta), { mode: 0o644 });
			// Repairs entries an older agent left at 0750/0640 under its umask.
			await makeWorldReadable(finalDir);
			return finalDir;
		} catch {
			// Cache miss or incomplete dir; download into staging.
		}

		if (source.kind !== 'hf' && source.kind !== 'url') {
			throw new Error(`Model source kind "${source.kind}" is not supported by the N1 agent cache yet.`);
		}

		const stagingDir = join(this.rootDir, `.staging-${manifestHash}-${Date.now()}`);
		await fs.mkdir(stagingDir, { recursive: true, mode: 0o755 });

		let totalBytes = 0;
		try {
			for (const file of source.files) {
				const safeRel = file.path;
				if (safeRel.includes('..') || safeRel.startsWith('/')) {
					throw new Error(`Refusing unsafe relative file path "${safeRel}"`);
				}
				const destPath = resolve(stagingDir, safeRel);
				if (!destPath.startsWith(resolve(stagingDir) + '/')) {
					throw new Error(`File path "${safeRel}" escapes staging directory`);
				}
				await fs.mkdir(dirname(destPath), { recursive: true, mode: 0o755 });

				const url =
					file.url ??
					(source.kind === 'hf'
						? `https://huggingface.co/${source.repo}/resolve/${source.revision}/${safeRel}`
						: '');
				if (!url) throw new Error(`Missing download URL for "${safeRel}"`);

				const written = await this.downloadAndVerify(url, destPath, file.sha256);
				totalBytes += written;
			}

			if (taskManifest) {
				const manifestBody = JSON.stringify(taskManifest, null, 2);
				await fs.writeFile(join(stagingDir, 'yoal-task.json'), manifestBody, { mode: 0o644 });
				totalBytes += Buffer.byteLength(manifestBody);
			}

			const now = Date.now();
			const meta: CompleteMeta = {
				manifestHash,
				bytes: totalBytes,
				completedAt: now,
				lastUsedAt: now,
			};
			await fs.writeFile(join(stagingDir, COMPLETE_MARKER), JSON.stringify(meta), { mode: 0o644 });
			await makeWorldReadable(stagingDir);

			await fs.rm(finalDir, { recursive: true, force: true });
			await fs.rename(stagingDir, finalDir);
			return finalDir;
		} catch (error) {
			await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
			throw error;
		}
	}

	private async downloadAndVerify(url: string, destPath: string, expectedSha256?: string): Promise<number> {
		const res = await this.fetchFn(url, { redirect: 'follow' });
		if (!res.ok || !res.body) {
			throw new Error(`Download failed (${res.status}) for ${url}`);
		}
		const hasher = createHash('sha256');
		// A file handle, not a stream: a full disk then fails this await instead of raising an error
		// event nobody listens to while the next chunk is on its way.
		const out = await fs.open(destPath, 'w', 0o644);
		let bytes = 0;

		try {
			const reader = res.body.getReader();
			while (true) {
				const { value, done } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;
				hasher.update(value);
				bytes += value.byteLength;
				for (let offset = 0; offset < value.byteLength; ) {
					offset += (await out.write(value, offset, value.byteLength - offset)).bytesWritten;
				}
			}
		} catch (error) {
			await res.body.cancel(error).catch(() => {});
			throw error;
		} finally {
			await out.close();
		}

		const actualSha = hasher.digest('hex');
		if (expectedSha256 && actualSha !== expectedSha256.toLowerCase()) {
			throw new Error(
				`SHA-256 mismatch for ${url}: expected ${expectedSha256.toLowerCase()}, got ${actualSha}`,
			);
		}
		return bytes;
	}

	/** Report all complete cached model revisions for `Heartbeat.aiModelCache`. */
	async listEntries(): Promise<AiModelCacheEntry[]> {
		let names: string[];
		try {
			names = await fs.readdir(this.rootDir);
		} catch {
			this.markerCache.clear();
			return [];
		}
		const entries: AiModelCacheEntry[] = [];
		const seen = this.markerCache.size > 0 ? new Set<string>() : null;
		for (const name of names) {
			if (!HEX64.test(name)) continue;
			seen?.add(name);
			const markerPath = join(this.rootDir, name, COMPLETE_MARKER);
			try {
				const info = await fs.stat(markerPath);
				const cached = this.markerCache.get(name);
				if (cached && cached.ino === info.ino && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
					entries.push(cached.entry);
					continue;
				}
				const raw = await fs.readFile(markerPath, 'utf8');
				const meta = JSON.parse(raw) as CompleteMeta;
				const entry: AiModelCacheEntry = {
					manifestHash: name,
					bytes: Math.max(0, Math.floor(meta.bytes ?? 0)),
					lastUsedAt: Math.max(0, Math.floor(meta.lastUsedAt ?? 0)),
				};
				this.markerCache.set(name, { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, entry });
				entries.push(entry);
			} catch {
				this.markerCache.delete(name);
				// Ignore incomplete/corrupt directories.
			}
		}
		if (seen) {
			for (const key of this.markerCache.keys()) {
				if (!seen.has(key)) this.markerCache.delete(key);
			}
		}
		return entries.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
	}

	/** Evict oldest unused model directories when total cache size exceeds `maxBytes`. */
	async pruneLru(activeManifestHashes: ReadonlySet<string>): Promise<string[]> {
		const entries = await this.listEntries();
		let total = entries.reduce((sum, e) => sum + e.bytes, 0);
		if (total <= this.maxBytes) return [];

		// Oldest lastUsedAt first.
		const evictable = [...entries]
			.filter((e) => !activeManifestHashes.has(e.manifestHash))
			.sort((a, b) => a.lastUsedAt - b.lastUsedAt);

		const removed: string[] = [];
		for (const entry of evictable) {
			if (total <= this.maxBytes) break;
			await fs.rm(this.dirFor(entry.manifestHash), { recursive: true, force: true }).catch(() => {});
			total -= entry.bytes;
			removed.push(entry.manifestHash);
		}
		return removed;
	}
}
