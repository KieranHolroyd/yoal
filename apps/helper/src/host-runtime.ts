import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	adoptSharedBun,
	BUN_PINNED_VERSION,
	BUN_RUNTIME_DIR,
	bunAsset,
	compareBunVersions,
	ensureBunVersion,
	isControlPlaneHost,
	resolvedBunVersion,
	setSymlink,
	spawnCommand,
	type RunCommand,
} from '../../../scripts/install/bun.ts';
import { upgradeSystemPackages, type UpgradeSystemPackagesResult } from '../../../scripts/install/system-packages.ts';

/**
 * Worker nodes keep their Bun and system packages current (D528).
 *
 * A worker updates through `node/update`, which swaps the agent and helper scripts and never runs
 * release convergence. Both scripts run on the host's shared Bun (`/opt/yoal/runtime/bin/bun`),
 * which used to stay at whatever `install.sh` put there. Now the helper brings it forward to the
 * Bun this helper was built with ({@link BUN_PINNED_VERSION}):
 *
 * - only on a worker (a control-plane host's Bun follows its release, `scripts/install/bun.ts`);
 * - only when no node update is waiting for its confirm, so a freshly swapped agent proves itself
 *   on the old Bun first and the rollback guard never has to undo two things;
 * - only forwards: an older pin never downgrades a node;
 * - the old Bun stays in `versions/`, so `ln -sfn` puts it back by hand.
 *
 * After moving the link it restarts the agent (and the builder and studio when they run), then
 * itself, from a transient unit so the restart outlives this process. A failed attempt is retried
 * no sooner than six hours later. It then upgrades the apt packages Yoal installed, at most once a
 * day (`scripts/install/system-packages.ts`).
 */

export const BUN_RETRY_MS = 6 * 3_600_000;

export interface HostRuntimeDeps {
	optDir?: string;
	root?: string;
	stateDir: string;
	systemctlPath: string;
	/** True while a node update waits for its confirm. */
	updatePending: () => Promise<boolean>;
	run?: RunCommand;
	fetch?: typeof fetch;
	now?: () => number;
	upgradePackages?: () => Promise<UpgradeSystemPackagesResult>;
	/** Test seams. */
	platform?: string;
	arch?: string;
	log: (level: 'info' | 'warn', message: string) => void;
}

export type BunOutcome =
	| { status: 'skipped'; reason: string }
	| { status: 'current'; version: string }
	| { status: 'upgraded'; from: string | null; to: string }
	| { status: 'failed'; error: string };

export class HostRuntime {
	private running: Promise<void> | null = null;
	private readonly optDir: string;
	private readonly root: string;
	private readonly run: RunCommand;
	private readonly now: () => number;

	constructor(private readonly deps: HostRuntimeDeps) {
		this.optDir = deps.optDir ?? '/opt/yoal';
		this.root = deps.root ?? BUN_RUNTIME_DIR;
		this.run = deps.run ?? spawnCommand;
		this.now = deps.now ?? Date.now;
	}

	/** Bun, then packages. Concurrent calls share one run. Never throws. */
	converge(): Promise<void> {
		this.running ??= (async () => {
			try {
				// A control-plane host's Bun and packages are its release convergence's job.
				if (isControlPlaneHost(this.optDir)) return;
				const bun = await this.convergeBun();
				if (bun.status === 'upgraded') {
					this.deps.log('info', `Bun ${bun.from ?? 'unknown'} → ${bun.to}; restarting the agent and the helper`);
					this.scheduleRestart();
					return;
				}
				if (bun.status === 'failed') this.deps.log('warn', `could not update Bun: ${bun.error}`);
				const packages = await (this.deps.upgradePackages ?? (() => upgradeSystemPackages({ marker: join(this.deps.stateDir, 'system-packages.json') })))();
				if (packages.status === 'upgraded')
					this.deps.log('info', `upgraded ${packages.upgraded.map((entry) => `${entry.name} ${entry.to}`).join(', ')}`);
				else if (packages.status === 'skipped' && /failed/.test(packages.reason)) this.deps.log('warn', `system packages: ${packages.reason}`);
			} catch (error) {
				this.deps.log('warn', `host runtime: ${error instanceof Error ? error.message : String(error)}`);
			} finally {
				this.running = null;
			}
		})();
		return this.running;
	}

	async convergeBun(): Promise<BunOutcome> {
		const platform = this.deps.platform ?? process.platform;
		if (platform !== 'linux') return { status: 'skipped', reason: `not Linux (${platform})` };
		if (isControlPlaneHost(this.optDir)) return { status: 'skipped', reason: 'a control-plane host follows its release' };
		if (await this.deps.updatePending()) return { status: 'skipped', reason: 'a node update waits for its confirm' };
		const shared = join(this.root, 'bin', 'bun');
		if (!existsSync(shared)) return { status: 'skipped', reason: `${shared} is not installed (a development node)` };
		const from = resolvedBunVersion(shared, this.run);
		if (from && compareBunVersions(from, BUN_PINNED_VERSION) >= 0) return { status: 'current', version: from };
		const marker = join(this.deps.stateDir, 'bun-attempt.json');
		try {
			const last = JSON.parse(readFileSync(marker, 'utf8')) as { version?: string; at?: number };
			if (last.version === BUN_PINNED_VERSION && typeof last.at === 'number' && this.now() - last.at < BUN_RETRY_MS)
				return { status: 'skipped', reason: 'the last attempt failed less than six hours ago' };
		} catch {
			// No earlier attempt.
		}
		const asset = bunAsset(this.deps.arch ?? process.arch);
		if (!asset) return { status: 'skipped', reason: `no Bun build for ${process.arch}` };
		try {
			adoptSharedBun(this.root, this.run);
			const { path } = await ensureBunVersion({ asset, root: this.root, run: this.run, fetch: this.deps.fetch, log: (message) => this.deps.log('info', message) });
			setSymlink(join(this.root, 'bin', 'bunx'), join(this.root, 'versions', BUN_PINNED_VERSION, 'bunx'));
			setSymlink(shared, path);
			return { status: 'upgraded', from, to: BUN_PINNED_VERSION };
		} catch (error) {
			mkdirSync(this.deps.stateDir, { recursive: true });
			writeFileSync(marker, `${JSON.stringify({ version: BUN_PINNED_VERSION, at: this.now() })}\n`);
			return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
		}
	}

	/** Restart from a transient unit: restarting the helper ends this process. */
	private scheduleRestart(): void {
		const systemctl = this.deps.systemctlPath;
		const script = `${systemctl} restart yoal-agent; ${systemctl} try-restart yoal-builder yoal-studio; ${systemctl} restart yoal-helper`;
		const result = this.run([
			systemctl.replace(/systemctl$/, 'systemd-run'),
			'--unit',
			`yoal-bun-restart-${this.now()}`,
			'--on-active=3',
			'--collect',
			'/bin/sh',
			'-c',
			script,
		]);
		if (result.code !== 0) this.deps.log('warn', 'could not schedule the restart; the new Bun is used from the next restart');
	}
}
