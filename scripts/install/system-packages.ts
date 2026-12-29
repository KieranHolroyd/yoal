/**
 * Keep the distribution packages Yoal installed up to date (D528).
 *
 * `install.sh` installs Podman and its network stack, the storage tools and WireGuard with apt,
 * and nothing upgraded them afterwards. Now every control-plane update (release convergence) and
 * every confirmed worker update (the helper) upgrades the ones that are installed to the newest
 * version the host's apt sources offer, at most once a day. Caddy and Litestream are not here:
 * each release ships its own build of those.
 *
 * Only packages already installed are upgraded (`--only-upgrade`); nothing is added or removed,
 * held packages stay held, and config files the operator changed are kept (`--force-confold`).
 * `YOAL_AUTO_UPGRADE_PACKAGES=0` in the environment turns it off.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Every apt package the installer may add. Keep in step with scripts/install/main.ts. */
export const YOAL_SYSTEM_PACKAGES = [
	'podman',
	'uidmap',
	'passt',
	'netavark',
	'aardvark-dns',
	'nftables',
	'fio',
	'nfs-common',
	'cifs-utils',
	'wireguard-tools',
] as const;

export const SYSTEM_PACKAGES_MARKER = '/var/lib/yoal/system-packages.json';
const DAY_MS = 86_400_000;

export interface PackageCommandResult {
	code: number;
	stdout: string;
	stderr: string;
}
export type PackageRunner = (argv: string[], env?: Record<string, string>) => PackageCommandResult | Promise<PackageCommandResult>;

export const spawnPackageCommand: PackageRunner = (argv, env) => {
	const result = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'pipe', env: env ? { ...process.env, ...env } : undefined });
	const text = (bytes: Uint8Array | undefined) => (bytes ? new TextDecoder().decode(bytes).trim() : '');
	return { code: result.exitCode ?? 1, stdout: text(result.stdout), stderr: text(result.stderr) };
};

export interface UpgradeSystemPackagesOptions {
	run?: PackageRunner;
	now?: number;
	marker?: string;
	env?: Record<string, string | undefined>;
	exists?: (path: string) => boolean;
	log?: (message: string) => void;
	/** Ignore the once-a-day limit. */
	force?: boolean;
}

export type UpgradeSystemPackagesResult =
	| { status: 'skipped'; reason: string }
	| { status: 'current'; checked: string[] }
	| { status: 'upgraded'; upgraded: Array<{ name: string; from: string; to: string }> };

const APT_ENV = { DEBIAN_FRONTEND: 'noninteractive', NEEDRESTART_MODE: 'a' };
const APT_OPTS = ['-o', 'Dpkg::Options::=--force-confold', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'DPkg::Lock::Timeout=120'];

/** `name → version` for the listed packages that are installed. */
async function installedVersions(run: PackageRunner, names: readonly string[]): Promise<Map<string, string>> {
	const result = await run(['dpkg-query', '-W', '-f', '${Package}\\t${db:Status-Status}\\t${Version}\\n', ...names]);
	const versions = new Map<string, string>();
	// dpkg-query exits 1 when some names are unknown, but still prints the ones it knows.
	for (const line of result.stdout.split('\n')) {
		const [name, status, version] = line.split('\t');
		if (name && status === 'installed' && version) versions.set(name, version);
	}
	return versions;
}

/** Upgrade the installed Yoal packages, at most once a day. Never throws. */
export async function upgradeSystemPackages(options: UpgradeSystemPackagesOptions = {}): Promise<UpgradeSystemPackagesResult> {
	const env = options.env ?? process.env;
	const run = options.run ?? spawnPackageCommand;
	const exists = options.exists ?? existsSync;
	const marker = options.marker ?? SYSTEM_PACKAGES_MARKER;
	const now = options.now ?? Date.now();
	const log = options.log ?? (() => undefined);
	try {
		if (env.YOAL_AUTO_UPGRADE_PACKAGES === '0') return { status: 'skipped', reason: 'YOAL_AUTO_UPGRADE_PACKAGES=0' };
		if (!exists('/usr/bin/apt-get') || !exists('/usr/bin/dpkg-query')) return { status: 'skipped', reason: 'not an apt host' };
		if (!options.force) {
			try {
				const last = JSON.parse(readFileSync(marker, 'utf8')) as { checkedAt?: number };
				if (typeof last.checkedAt === 'number' && now - last.checkedAt < DAY_MS)
					return { status: 'skipped', reason: 'checked within the last day' };
			} catch {
				// No marker yet.
			}
		}
		const before = await installedVersions(run, YOAL_SYSTEM_PACKAGES);
		const names = [...before.keys()];
		if (names.length === 0) return { status: 'skipped', reason: 'none of the packages are installed' };

		const update = await run(['apt-get', 'update', '-qq', ...APT_OPTS], APT_ENV);
		if (update.code !== 0) throw new Error(`apt-get update failed: ${update.stderr.split('\n').pop() ?? update.code}`);
		const upgrade = await run(['apt-get', 'install', '-y', '-qq', '--only-upgrade', '--no-install-recommends', ...APT_OPTS, ...names], APT_ENV);
		if (upgrade.code !== 0) throw new Error(`apt-get install --only-upgrade failed: ${upgrade.stderr.split('\n').pop() ?? upgrade.code}`);
		mkdirSync(dirname(marker), { recursive: true });
		writeFileSync(marker, `${JSON.stringify({ checkedAt: now })}\n`);

		const after = await installedVersions(run, names);
		const upgraded = names
			.filter((name) => after.get(name) && after.get(name) !== before.get(name))
			.map((name) => ({ name, from: before.get(name)!, to: after.get(name)! }));
		if (upgraded.length === 0) return { status: 'current', checked: names };
		log(`upgraded ${upgraded.map((entry) => `${entry.name} ${entry.from} → ${entry.to}`).join(', ')}`);
		return { status: 'upgraded', upgraded };
	} catch (error) {
		return { status: 'skipped', reason: error instanceof Error ? error.message : String(error) };
	}
}
