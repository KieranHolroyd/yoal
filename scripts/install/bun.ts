/**
 * The host's Bun follows each release (D528).
 *
 * Every Yoal service on a node runs on the host's shared Bun: the control plane, the agent and the
 * helper (both are Bun scripts), host commands and Bun process apps. It used to be installed once by
 * `install.sh` and never replaced, so a host stayed on the Bun it was installed with (prod ran 1.4.0
 * while CI built and tested on 1.4.4, and Bun bugs fixed upstream still hung restores in prod).
 *
 * Layout:
 *
 *   /opt/yoal/runtime/versions/<version>/{bun,bunx}   one verified Bun per version, kept for rollback
 *   /opt/yoal/runtime/bin/{bun,bunx}                    the path every unit and script uses
 *
 * - **Control-plane host.** Each release pins its Bun: `<release>/runtime/{bun,bunx}` (and
 *   `runtime/bin/…`) link to `versions/<pin>`, and the shared `runtime/bin/bun` links to
 *   `/opt/yoal/current/runtime/bun`. Swapping `current` therefore swaps Bun for every service at the
 *   same instant as the code, the update restarts them and checks health, and a revert or rollback
 *   to an older release brings its Bun back with it. The release's `prepare` hook installs the pin
 *   before the canary and standby boot, so the new Bun is tested before it serves.
 * - **Worker nodes** have no release links: the helper moves `runtime/bin/bun` forward to the Bun
 *   it was built with after a node update is confirmed, keeps the old one in `versions/`, and
 *   restarts the agent and itself (`apps/helper/src/host-runtime.ts`).
 *
 * Downloads come from Bun's GitHub releases and are checked against the digests pinned here before
 * anything is installed. A pin bump needs all three digests from
 * `https://github.com/oven-sh/bun/releases/download/bun-v<version>/SHASUMS256.txt`, and the same
 * version in `install.sh` (`BUN_VERSION`) and `.github/workflows/publish.yml` (`env.BUN_VERSION`);
 * `bun.test.ts` checks all three agree.
 */
import {
	chmodSync,
	copyFileSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { writeResponseBody } from '../update-self/download.ts';

export const BUN_PINNED_VERSION = '1.4.4';

export type BunAsset = 'x64' | 'x64-baseline' | 'aarch64';

/** `bun-linux-<asset>.zip` digests for {@link BUN_PINNED_VERSION}. */
export const BUN_DIGESTS: Record<BunAsset, string> = {
	x64: 'bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c',
	'x64-baseline': 'e0446eb55995772eb9894bebae9a6be368d985a8b9271ee124486f9946eedd76',
	aarch64: 'baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e',
};

export const BUN_RUNTIME_DIR = '/opt/yoal/runtime';

export interface CommandResult {
	code: number;
	stdout: string;
}
export type RunCommand = (argv: string[]) => CommandResult;

export const spawnCommand: RunCommand = (argv) => {
	try {
		const result = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'pipe' });
		return { code: result.exitCode ?? 1, stdout: new TextDecoder().decode(result.stdout).trim() };
	} catch {
		// Not found or not executable.
		return { code: 127, stdout: '' };
	}
};

/**
 * The bytes of the first file in a zip whose name ends with `/<name>` (or is `<name>`). Bun's
 * release zips hold one binary, stored or deflated; reading them here means installing Bun needs
 * no unzip, bsdtar or python3 on the host.
 */
export function zipEntry(zip: Uint8Array, name: string): Uint8Array | null {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	// End of central directory: the last 0x06054b50 within the trailing 64 KiB comment window.
	let eocd = -1;
	for (let i = zip.byteLength - 22; i >= Math.max(0, zip.byteLength - 65_557); i--) {
		if (view.getUint32(i, true) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new Error('not a zip file');
	const entries = view.getUint16(eocd + 10, true);
	let offset = view.getUint32(eocd + 16, true);
	for (let n = 0; n < entries; n++) {
		if (view.getUint32(offset, true) !== 0x02014b50) throw new Error('corrupt zip central directory');
		const method = view.getUint16(offset + 10, true);
		const compressedSize = view.getUint32(offset + 20, true);
		const nameLength = view.getUint16(offset + 28, true);
		const extraLength = view.getUint16(offset + 30, true);
		const commentLength = view.getUint16(offset + 32, true);
		const localOffset = view.getUint32(offset + 42, true);
		const entryName = new TextDecoder().decode(zip.subarray(offset + 46, offset + 46 + nameLength));
		offset += 46 + nameLength + extraLength + commentLength;
		if (entryName !== name && !entryName.endsWith(`/${name}`)) continue;
		if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error('corrupt zip local header');
		const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
		const data = zip.subarray(dataStart, dataStart + compressedSize);
		if (method === 0) return data;
		if (method === 8) return inflateRawSync(data);
		throw new Error(`unsupported zip compression method ${method}`);
	}
	return null;
}

/** The release asset for this machine. x64 without AVX2 needs the baseline build. */
export function bunAsset(machine: string, cpuinfo: string | null = readCpuinfo()): BunAsset | null {
	const value = machine.trim().toLowerCase();
	if (value === 'arm64' || value === 'aarch64') return 'aarch64';
	if (value === 'x64' || value === 'amd64' || value === 'x86_64') {
		if (cpuinfo !== null && !/^flags\s*:.*\bavx2\b/m.test(cpuinfo)) return 'x64-baseline';
		return 'x64';
	}
	return null;
}

function readCpuinfo(): string | null {
	try {
		return readFileSync('/proc/cpuinfo', 'utf8');
	} catch {
		return null;
	}
}

export function bunZipUrl(version: string, asset: BunAsset): string {
	if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid Bun version: ${version}`);
	return `https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-${asset}.zip`;
}

/** `1.4.0` < `1.4.4`. Non-numeric parts compare as 0. */
export function compareBunVersions(a: string, b: string): number {
	const left = a.split('.').map((part) => Number.parseInt(part, 10) || 0);
	const right = b.split('.').map((part) => Number.parseInt(part, 10) || 0);
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const diff = (left[i] ?? 0) - (right[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

export function versionDir(root: string, version: string): string {
	return join(root, 'versions', version);
}

/** The version a Bun binary reports, or null when it does not run. */
export function bunVersionOf(binary: string, run: RunCommand = spawnCommand): string | null {
	const result = run([binary, '--version']);
	const version = result.stdout.trim().split(/\s+/)[0] ?? '';
	return result.code === 0 && /^\d+\.\d+\.\d+/.test(version) ? version : null;
}

/** Replace `path` with a symlink to `target` in one rename. */
export function setSymlink(path: string, target: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.yoal-new`;
	rmSync(temporary, { force: true });
	symlinkSync(target, temporary);
	renameSync(temporary, path);
}

function linkTarget(path: string): string | null {
	try {
		return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
	} catch {
		return null;
	}
}

export interface EnsureBunOptions {
	version?: string;
	asset: BunAsset;
	sha256?: string;
	root?: string;
	fetch?: typeof fetch;
	run?: RunCommand;
	log?: (message: string) => void;
}

/**
 * Make `<root>/versions/<version>/bun` exist, verified and runnable. Idempotent: a present binary
 * that reports the version short-circuits without touching the network. Returns its path.
 */
export async function ensureBunVersion(options: EnsureBunOptions): Promise<{ path: string; installed: boolean }> {
	const version = options.version ?? BUN_PINNED_VERSION;
	const root = options.root ?? BUN_RUNTIME_DIR;
	const run = options.run ?? spawnCommand;
	const log = options.log ?? (() => undefined);
	const home = versionDir(root, version);
	const target = join(home, 'bun');
	if (existsSync(target) && bunVersionOf(target, run) === version) {
		ensureBunx(home);
		return { path: target, installed: false };
	}
	const expected = (options.sha256 ?? (version === BUN_PINNED_VERSION ? BUN_DIGESTS[options.asset] : '')).toLowerCase();
	if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error(`No pinned digest for Bun ${version} (${options.asset})`);

	const url = bunZipUrl(version, options.asset);
	log(`downloading Bun ${version} from ${url}`);
	const response = await (options.fetch ?? fetch)(url, { signal: AbortSignal.timeout(10 * 60_000) });
	if (!response.ok) throw new Error(`Bun download failed: HTTP ${response.status} from ${url}`);

	mkdirSync(join(root, 'versions'), { recursive: true, mode: 0o755 });
	const workDir = mkdtempSync(join(tmpdir(), 'yoal-bun-'));
	const partial = join(root, 'versions', `.${version}.partial`);
	rmSync(partial, { recursive: true, force: true });
	try {
		const zip = join(workDir, 'bun.zip');
		const stats = await writeResponseBody(response, zip);
		if (stats.sha256 !== expected) throw new Error(`Bun download digest mismatch: expected ${expected}, got ${stats.sha256}`);
		const binary = zipEntry(readFileSync(zip), 'bun');
		if (!binary) throw new Error('The Bun zip has no bun binary');
		mkdirSync(partial, { recursive: true, mode: 0o755 });
		writeFileSync(join(partial, 'bun'), binary, { mode: 0o755 });
		chmodSync(join(partial, 'bun'), 0o755);
		if (bunVersionOf(join(partial, 'bun'), run) !== version) throw new Error(`The downloaded Bun does not run or is not ${version}`);
		ensureBunx(partial);
		rmSync(home, { recursive: true, force: true });
		renameSync(partial, home);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
		rmSync(partial, { recursive: true, force: true });
	}
	log(`installed Bun ${version} at ${target}`);
	return { path: target, installed: true };
}

function ensureBunx(home: string): void {
	const bunx = join(home, 'bunx');
	if (linkTarget(bunx) !== 'bun') setSymlink(bunx, 'bun');
}

/**
 * A shared `runtime/bin/bun` that is still the plain file `install.sh` wrote becomes
 * `versions/<its version>/bun` (a hard link, so nothing that runs it notices). Returns that path,
 * or null when the shared Bun is already a link.
 */
export function adoptSharedBun(root: string = BUN_RUNTIME_DIR, run: RunCommand = spawnCommand): string | null {
	const shared = join(root, 'bin', 'bun');
	let stat;
	try {
		stat = lstatSync(shared);
	} catch {
		return null;
	}
	if (!stat.isFile()) return null;
	const version = bunVersionOf(shared, run);
	if (!version) throw new Error(`${shared} does not run`);
	const home = versionDir(root, version);
	const target = join(home, 'bun');
	if (!existsSync(target)) {
		mkdirSync(home, { recursive: true, mode: 0o755 });
		try {
			linkSync(shared, target);
		} catch {
			copyFileSync(shared, target);
			chmodSync(target, 0o755);
		}
	}
	ensureBunx(home);
	return target;
}

const RELEASE_LINKS = ['runtime/bun', 'runtime/bunx', 'runtime/bin/bun', 'runtime/bin/bunx'];

/** Point a release's runtime links at one Bun. True when anything changed. */
export function pinRelease(release: string, bunPath: string): boolean {
	const bunx = join(dirname(bunPath), 'bunx');
	let changed = false;
	for (const relative of RELEASE_LINKS) {
		const target = relative.endsWith('bunx') ? bunx : bunPath;
		const path = join(release, relative);
		if (linkTarget(path) === target) continue;
		setSymlink(path, target);
		changed = true;
	}
	return changed;
}

/**
 * Releases whose runtime still links to the shared Bun (every release assembled before D528, and
 * any an older stage-0 assembles) are pinned to `bunPath`, so making the shared Bun follow
 * `current` can never loop back through them. Returns the releases changed.
 */
export function pinReleasesOnShared(releasesDir: string, root: string, bunPath: string, except: string[] = []): string[] {
	const shared = join(root, 'bin', 'bun');
	const changed: string[] = [];
	let names: string[] = [];
	try {
		names = readdirSync(releasesDir);
	} catch {
		return changed;
	}
	for (const name of names) {
		const release = join(releasesDir, name);
		if (except.includes(release)) continue;
		const target = linkTarget(join(release, 'runtime', 'bun'));
		if (target === null) continue;
		if (target !== shared && !target.startsWith(join(root, 'bin'))) continue;
		if (pinRelease(release, bunPath)) changed.push(release);
	}
	return changed;
}

/** Control-plane host: the shared Bun follows `<optDir>/current/runtime/{bun,bunx}`. */
export function followCurrent(root: string, optDir: string): boolean {
	let changed = false;
	for (const name of ['bun', 'bunx']) {
		const path = join(root, 'bin', name);
		const target = join(optDir, 'current', 'runtime', name);
		if (linkTarget(path) === target) continue;
		setSymlink(path, target);
		changed = true;
	}
	return changed;
}

export interface PrepareReleaseBunOptions {
	release: string;
	optDir: string;
	root?: string;
	asset: BunAsset;
	version?: string;
	fetch?: typeof fetch;
	run?: RunCommand;
	log?: (message: string) => void;
}

/**
 * The `prepare` step on a control-plane host, before `release` first boots: install its pinned
 * Bun, pin it, pin every older release to the Bun it runs today, then let the shared Bun follow
 * `current`. Nothing that runs now changes Bun until `current` moves. True when anything changed.
 */
export async function prepareReleaseBun(options: PrepareReleaseBunOptions): Promise<boolean> {
	const root = options.root ?? BUN_RUNTIME_DIR;
	const run = options.run ?? spawnCommand;
	// What the shared Bun resolves to right now is what every other release runs today. Adopting it
	// first also means a host already on the pinned version downloads nothing.
	const adopted = adoptSharedBun(root, run);
	const { path, installed } = await ensureBunVersion({
		version: options.version,
		asset: options.asset,
		root,
		fetch: options.fetch,
		run,
		log: options.log,
	});
	let changed = installed || adopted !== null;
	let today = adopted;
	if (!today) {
		try {
			today = realpathSync(join(root, 'bin', 'bun'));
		} catch {
			today = null;
		}
	}
	if (today) {
		const pinned = pinReleasesOnShared(join(options.optDir, 'releases'), root, today, [options.release]);
		if (pinned.length > 0) {
			options.log?.(`pinned ${pinned.length} older ${pinned.length === 1 ? 'release' : 'releases'} to ${today}`);
			changed = true;
		}
	}
	if (pinRelease(options.release, path)) changed = true;
	// Only once `current` cannot resolve back to the shared path (it is pinned above, or it is this
	// release) does the shared Bun start following it.
	const current = join(options.optDir, 'current');
	const currentBun = linkTarget(join(current, 'runtime', 'bun'));
	if (currentBun && !currentBun.startsWith(join(root, 'bin')) && followCurrent(root, options.optDir)) changed = true;
	return changed;
}

/** Whether `optDir/current` is a release link (a control-plane host) rather than a worker's directory. */
export function isControlPlaneHost(optDir: string): boolean {
	try {
		return lstatSync(join(optDir, 'current')).isSymbolicLink();
	} catch {
		return false;
	}
}

/** The Bun version a path resolves to, read from the `versions/<v>` directory it lands in. */
export function resolvedBunVersion(path: string, run: RunCommand = spawnCommand): string | null {
	try {
		const real = realpathSync(path);
		const match = /\/versions\/(\d+\.\d+\.\d+)\/bun$/.exec(real);
		if (match) return match[1]!;
		return statSync(real).isFile() ? bunVersionOf(real, run) : null;
	} catch {
		return null;
	}
}

if (import.meta.main) {
	const asset = bunAsset(process.arch);
	if (!asset) {
		console.error(`No Bun build for ${process.arch}`);
		process.exit(1);
	}
	const { path } = await ensureBunVersion({ asset, log: console.log });
	console.log(path);
}
