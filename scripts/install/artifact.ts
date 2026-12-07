/**
 * Signed CI artifact installer fast-path for `scripts/install/main.ts`.
 *
 * Every published release ships Ed25519-signed, prebuilt artifacts:
 *   - `yoal-<version>-linux-<arch>.tar.gz`       (control plane + agent + helper + CLI + updater + Caddy + Litestream)
 *   - `yoal-node-<version>-linux-<arch>.tar.gz`  (worker-only: `yoal-agent` + `yoal-helper`)
 *
 * Installing from the signed artifact avoids downloading 834 MB of dev `node_modules` and
 * compiling Vite/SvelteKit on the target VPS (50–100x faster, ~10–175x smaller disk/RAM).
 *
 * Trust rules match `yoal-update-self` and `apps/helper/src/node-update.ts`:
 *   - Missing manifest (HTTP 404) returns `null` so the caller can fall back to building from source.
 *   - A present manifest with an invalid signature, wrong repo/version, or checksum mismatch throws
 *     immediately and is never silently bypassed.
 */
import type { KeyObject } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeResponseBody } from '../update-self/download.ts';
import {
	hostPlatform,
	loadTrustedKeys,
	sha256File,
	SignatureError,
	verifyManifest,
	type BundledBinaryArtifact,
	type ManifestArtifact,
	type ReleaseManifest,
} from '../update-self/signing.ts';
import { assembleRelease } from '../update-self/updater.ts';

export type InstallArtifactScope = 'full' | 'worker';

export interface InstallArtifactOptions {
	repo: string;
	version: string;
	scope: InstallArtifactScope;
	/** Target directory to populate (created empty by this function). */
	dest: string;
	/** Host shared Bun path (`/opt/yoal/runtime/bin/bun`), linked into `runtime/` for full installs. */
	bunBin: string;
	/** Optional GitHub token (for private repos via the API release asset endpoints). */
	githubToken?: string;
	/** Platform override for tests (defaults to `hostPlatform()`, e.g. `linux-amd64`). */
	platform?: string;
	/** Trusted release-signing keys override for tests. */
	trustedKeys?: () => Map<string, KeyObject>;
	/** Fetch seam for tests. */
	fetch?: typeof fetch;
	/** Archive list seam for tests (worker scope verifies exact 2 entries before unpack). */
	listArchive?: (archive: string) => string[];
	/** Archive extraction seam for tests. */
	extractArchive?: (archive: string, dest: string) => void | Promise<void>;
	/** Existing active release directory so unchanged Caddy/Litestream binaries can be hard-linked. */
	previousRelease?: string | null;
	log?: (message: string) => void;
}

export interface InstalledArtifact {
	tag: string;
	version: string;
	commit: string;
	builtAt: string;
	artifact: ManifestArtifact;
}

const WORKER_ENTRIES = ['yoal-agent', 'yoal-helper'] as const;

let cachedPigz: boolean | null = null;
function hasPigz(): boolean {
	if (cachedPigz === null) {
		cachedPigz = Bun.spawnSync({ cmd: ['sh', '-c', 'command -v pigz'], stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
	}
	return cachedPigz;
}

function defaultListArchive(archive: string): string[] {
	const result = Bun.spawnSync({ cmd: ['tar', '-tzf', archive], stdout: 'pipe', stderr: 'pipe' });
	if (result.exitCode !== 0) {
		throw new Error(`tar -tzf failed: ${new TextDecoder().decode(result.stderr).trim()}`);
	}
	return new TextDecoder()
		.decode(result.stdout)
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean);
}

async function defaultExtractArchive(archive: string, dest: string): Promise<void> {
	const cmd = hasPigz()
		? ['tar', '--use-compress-program=pigz', '-xf', archive, '-C', dest, '--no-same-owner']
		: ['tar', '-xzf', archive, '-C', dest, '--no-same-owner'];
	const child = Bun.spawn({ cmd, stdout: 'pipe', stderr: 'pipe' });
	const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (code !== 0) {
		throw new Error(`tar extract failed: ${stderr.trim()}`);
	}
}

function linkOrCopy(source: string, dest: string, mode: number): void {
	mkdirSync(dirname(dest), { recursive: true });
	rmSync(dest, { force: true });
	try {
		linkSync(source, dest);
	} catch {
		copyFileSync(source, dest);
	}
	chmodSync(dest, mode);
}

function readCachedHash(binaryPath: string): string | null {
	try {
		const raw = readFileSync(`${binaryPath}.sha256`, 'utf8').trim().toLowerCase();
		return /^[0-9a-f]{64}$/.test(raw) ? raw : null;
	} catch {
		return null;
	}
}

interface ReleaseAssetUrls {
	manifestUrl: string;
	signatureUrl: string;
	assetUrl: (fileName: string) => string;
	headers: Record<string, string>;
}

/**
 * Public repos fetch release assets directly from `github.com/<repo>/releases/download/v<ver>/`
 * with zero GitHub API calls (avoiding the 60 req/hr unauthenticated rate limit). Private repos
 * with a token resolve the release asset URLs via the GitHub Releases API.
 */
async function resolveAssetUrls(
	repo: string,
	tag: string,
	githubToken: string | undefined,
	fetcher: typeof fetch,
): Promise<ReleaseAssetUrls | null> {
	if (!githubToken) {
		const base = `https://github.com/${repo}/releases/download/${tag}`;
		return {
			manifestUrl: `${base}/manifest.json`,
			signatureUrl: `${base}/manifest.json.sig`,
			assetUrl: (fileName) => `${base}/${fileName}`,
			headers: { 'User-Agent': 'yoal-installer' },
		};
	}
	const response = await fetcher(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, {
		headers: {
			Accept: 'application/vnd.github+json',
			Authorization: `Bearer ${githubToken}`,
			'User-Agent': 'yoal-installer',
			'X-GitHub-Api-Version': '2022-11-28',
		},
		signal: AbortSignal.timeout(20_000),
	});
	if (response.status === 404) return null;
	if (!response.ok) throw new Error(`GitHub ${response.status} reading release ${repo}@${tag}`);
	const body = (await response.json()) as {
		assets?: Array<{ name: string; url: string }>;
	};
	const assets = new Map((body.assets ?? []).map((asset) => [asset.name, asset.url]));
	const manifestUrl = assets.get('manifest.json');
	const signatureUrl = assets.get('manifest.json.sig');
	if (!manifestUrl || !signatureUrl) return null;
	return {
		manifestUrl,
		signatureUrl,
		assetUrl: (fileName) => {
			const url = assets.get(fileName);
			if (!url) throw new Error(`${tag} has no asset named ${fileName}`);
			return url;
		},
		headers: {
			Accept: 'application/octet-stream',
			Authorization: `Bearer ${githubToken}`,
			'User-Agent': 'yoal-installer',
			'X-GitHub-Api-Version': '2022-11-28',
		},
	};
}

/**
 * Download, verify, and unpack the signed CI release artifact into `dest`.
 * Returns `null` when no signed release exists for `version` (e.g. unreleased commit or local
 * checkout), so the installer can fall back to building from source.
 */
export async function tryInstallSignedArtifact(options: InstallArtifactOptions): Promise<InstalledArtifact | null> {
	if (!/^\d+\.\d+\.\d+$/.test(options.version)) return null;
	if (!/^[\w.-]+\/[\w.-]+$/.test(options.repo)) throw new Error(`Invalid repository "${options.repo}"`);
	const fetcher = options.fetch ?? fetch;
	const log = options.log ?? (() => undefined);
	const tag = `v${options.version}`;

	const urls = await resolveAssetUrls(options.repo, tag, options.githubToken, fetcher);
	if (!urls) return null;

	// Fetch manifest and signature in parallel.
	const [manifestRes, sigRes] = await Promise.all([
		fetcher(urls.manifestUrl, { headers: urls.headers, redirect: 'follow', signal: AbortSignal.timeout(30_000) }),
		fetcher(urls.signatureUrl, { headers: urls.headers, redirect: 'follow', signal: AbortSignal.timeout(30_000) }),
	]);
	if (manifestRes.status === 404 || sigRes.status === 404) return null;
	if (!manifestRes.ok) throw new Error(`GET ${urls.manifestUrl} answered ${manifestRes.status}`);
	if (!sigRes.ok) throw new Error(`GET ${urls.signatureUrl} answered ${sigRes.status}`);

	const [manifestBytes, sigBytes] = await Promise.all([
		manifestRes.arrayBuffer().then((buf) => new Uint8Array(buf)),
		sigRes.arrayBuffer().then((buf) => new Uint8Array(buf)),
	]);
	if (manifestBytes.byteLength > 1024 * 1024 || sigBytes.byteLength > 64 * 1024) {
		throw new Error(`${tag}'s manifest or signature is unexpectedly large`);
	}

	const keys = (options.trustedKeys ?? loadTrustedKeys)();
	let manifest: ReleaseManifest;
	try {
		manifest = verifyManifest(manifestBytes, new TextDecoder().decode(sigBytes), keys);
	} catch (error) {
		if (error instanceof SignatureError) throw new Error(`${tag} is not trusted: ${error.message}`);
		throw error;
	}
	if (manifest.version !== options.version) {
		throw new Error(`${tag}'s signed manifest describes ${manifest.version}; refusing a mislabelled release`);
	}
	if (manifest.repo.toLowerCase() !== options.repo.toLowerCase()) {
		throw new Error(`${tag}'s signed manifest is for ${manifest.repo}, not ${options.repo}`);
	}

	const platform = options.platform ?? hostPlatform();
	const table = options.scope === 'worker' ? manifest.nodeArtifacts : manifest.artifacts;
	const entry = table?.[platform];
	if (!entry) return null;

	const archive = `${options.dest}.download.tar.gz`;
	const extraArchives: string[] = [];
	const staging = `${options.dest}.staging`;
	rmSync(archive, { force: true });
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { recursive: true });
	const downloadAndVerify = async (spec: ManifestArtifact, destArchive: string): Promise<void> => {
		const downloadRes = await fetcher(urls.assetUrl(spec.file), {
			headers: urls.headers,
			redirect: 'follow',
			signal: AbortSignal.timeout(15 * 60_000),
		});
		if (!downloadRes.ok) throw new Error(`GET ${spec.file} answered ${downloadRes.status}`);
		const stats = await writeResponseBody(downloadRes, destArchive, { maxBytes: spec.size });
		if (stats.bytes !== spec.size) {
			throw new Error(`${spec.file} is ${stats.bytes} bytes; the signed manifest says ${spec.size}`);
		}
		if (stats.sha256 !== spec.sha256) {
			throw new Error(`${spec.file} does not match its signed checksum (got ${stats.sha256.slice(0, 16)}…)`);
		}
	};
	try {
		const extract = options.extractArchive ?? defaultExtractArchive;
		const coreEntry = options.scope === 'full' ? manifest.coreArtifacts?.[platform] : undefined;
		const bundledBins = options.scope === 'full' ? manifest.bundledBinaries?.[platform] : undefined;

		if (options.scope === 'full' && coreEntry && bundledBins) {
			const reused: string[] = [];
			const needed: Array<{ key: 'caddy' | 'litestream'; spec: BundledBinaryArtifact }> = [];
			for (const key of ['caddy', 'litestream'] as const) {
				const spec = bundledBins[key];
				if (!spec) continue;
				const prevBin = options.previousRelease ? join(options.previousRelease, key, key) : null;
				const prevHash = prevBin && existsSync(prevBin) ? readCachedHash(prevBin) ?? sha256File(prevBin) : null;
				if (prevBin && prevHash === spec.binarySha256) {
					const destBin = join(staging, key, key);
					linkOrCopy(prevBin, destBin, 0o755);
					writeFileSync(`${destBin}.sha256`, `${spec.binarySha256}\n`, { mode: 0o644 });
					reused.push(key);
				} else {
					needed.push({ key, spec });
				}
			}
			const totalMiB = ((coreEntry.size + needed.reduce((s, n) => s + n.spec.size, 0)) / 1024 ** 2).toFixed(1);
			log(
				`downloading signed release ${coreEntry.file}${needed.length ? ` + ${needed.map((n) => n.key).join(', ')}` : ''} (${totalMiB} MiB` +
					`${reused.length ? `; reusing ${reused.join(', ')}` : ''})`,
			);
			const tasks: Promise<void>[] = [
				downloadAndVerify(coreEntry, archive).then(() => extract(archive, staging)),
			];
			for (const { key, spec } of needed) {
				const binArchive = `${options.dest}.download-${key}.tar.gz`;
				extraArchives.push(binArchive);
				const binDir = join(staging, key);
				mkdirSync(binDir, { recursive: true });
				tasks.push(
					downloadAndVerify(spec, binArchive).then(async () => {
						await extract(binArchive, binDir);
						const destBin = join(binDir, key);
						if (existsSync(destBin)) {
							chmodSync(destBin, 0o755);
							writeFileSync(`${destBin}.sha256`, `${spec.binarySha256}\n`, { mode: 0o644 });
						}
					}),
				);
			}
			await Promise.all(tasks);
			log('signature and checksum verified');
			assembleRelease(staging, options.bunBin);
			if (!existsSync(join(staging, 'repo', 'apps', 'control-plane', 'build', 'index.js'))) {
				throw new Error(`${coreEntry.file} is missing repo/apps/control-plane/build/index.js`);
			}
			if (!existsSync(join(staging, 'agent', 'yoal-agent'))) {
				throw new Error(`${coreEntry.file} is missing agent/yoal-agent`);
			}
		} else {
			const sizeMiB = (entry.size / 1024 ** 2).toFixed(1);
			log(`downloading signed ${options.scope === 'worker' ? 'node bundle' : 'release'} ${entry.file} (${sizeMiB} MiB)`);
			await downloadAndVerify(entry, archive);
			log('signature and checksum verified');

			if (options.scope === 'worker') {
				const list = options.listArchive ?? defaultListArchive;
				const entries = list(archive);
				if (JSON.stringify([...entries].sort()) !== JSON.stringify([...WORKER_ENTRIES].sort())) {
					throw new Error(`${entry.file} must contain exactly ${WORKER_ENTRIES.join(' and ')}; found ${entries.join(', ') || 'nothing'}`);
				}
				const unpacked = join(staging, '.unpacked');
				mkdirSync(unpacked, { recursive: true });
				await extract(archive, unpacked);
				mkdirSync(join(staging, 'agent'), { recursive: true });
				mkdirSync(join(staging, 'helper'), { recursive: true });
				renameSync(join(unpacked, 'yoal-agent'), join(staging, 'agent', 'yoal-agent'));
				renameSync(join(unpacked, 'yoal-helper'), join(staging, 'helper', 'yoal-helper'));
				chmodSync(join(staging, 'agent', 'yoal-agent'), 0o755);
				chmodSync(join(staging, 'helper', 'yoal-helper'), 0o755);
				rmSync(unpacked, { recursive: true, force: true });
			} else {
				await extract(archive, staging);
				assembleRelease(staging, options.bunBin);
				if (!existsSync(join(staging, 'repo', 'apps', 'control-plane', 'build', 'index.js'))) {
					throw new Error(`${entry.file} is missing repo/apps/control-plane/build/index.js`);
				}
				if (!existsSync(join(staging, 'agent', 'yoal-agent'))) {
					throw new Error(`${entry.file} is missing agent/yoal-agent`);
				}
			}
		}

		rmSync(options.dest, { recursive: true, force: true });
		renameSync(staging, options.dest);
		return {
			tag,
			version: manifest.version,
			commit: manifest.commit,
			builtAt: manifest.createdAt,
			artifact: entry,
		};
	} finally {
		rmSync(archive, { force: true });
		for (const extra of extraArchives) rmSync(extra, { force: true });
		rmSync(staging, { recursive: true, force: true });
	}
}
