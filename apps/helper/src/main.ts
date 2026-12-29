import { loadHelperConfig } from './config.ts';
import { PublicDbManager } from './public-db.ts';
import { startHelperServer, type RunningHelper } from './server.ts';
import { spawnRunner, SystemdDriver } from './systemd.ts';
import { JournalTail } from './journal-tail.ts';
import { NodeUpdater } from './node-update.ts';
import { HostRuntime } from './host-runtime.ts';
import { ControlRollbacker } from './control-rollback.ts';
import { defaultRunner, WireguardManager } from './wireguard.ts';
import { NetworkManager } from './network.ts';
import { EndpointNetworks } from './endpoint-networks.ts';
import { localAccount, ShareMounter } from './shares.ts';
import { DiskMounter } from './disks.ts';
import { DEFAULT_POOL_PATHS, PoolInstaller, PoolManager, spawnPoolRunner } from './pools.ts';
import { AgentEnvManager } from './node-env.ts';
import { ContainerConsole } from './container-console.ts';
import { DEFAULT_SUBID_FILES } from './userns.ts';
import { JobDriver } from './jobs.ts';
import { PipelineJobDriver, resolveBuildsRoot } from './pipeline-jobs.ts';
import { ensureStorageTools } from './storage-tools.ts';
import { ensureCaddyRestartDropIn } from './caddy-restart.ts';
import { KeepalivedManager } from './keepalived.ts';
import { checkCommand } from './check.ts';
import { dirname, join } from 'node:path';

/**
 * `yoal-helper`: the only privileged Yoal process (D26). It listens on a root-owned,
 * group-restricted unix socket, validates every field itself and renders fixed units. The agent
 * never runs as root.
 */

export function log(level: 'info' | 'warn' | 'error', message: string): void {
	const line = `[yoal-helper ${new Date().toISOString()}] ${level.toUpperCase()} ${message}`;
	if (level === 'error') console.error(line);
	else if (level === 'warn') console.warn(line);
	else console.log(line);
}

/**
 * What a test-only entry point may add to the helper: routes in front of the fixed verbs, set up
 * before the socket opens. The release entry (this file's `import.meta.main` branch) passes nothing.
 */
export interface HelperExtension {
	routes?: (request: Request, url: URL) => Promise<Response | null>;
}

export interface RunHelperOptions {
	extend?: (context: { systemctlPath: string; log: typeof log }) => Promise<HelperExtension>;
}

export async function runHelper(options: RunHelperOptions = {}): Promise<void> {
	const config = loadHelperConfig();
	const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
	if (uid !== 0) {
		throw new Error(`yoal-helper must run as root (uid 0); running as uid ${uid}`);
	}

	// One journal follower answers the agent's log polls instead of a journalctl per unit per poll.
	const journalTail = new JournalTail({
		journalctlPath: config.journalctlPath,
		log: (level, message) => log(level, message),
	});
	const firewall = new NetworkManager();
	const driver = new SystemdDriver({
		runner: spawnRunner(),
		unitDir: config.unitDir,
		quadletDir: config.quadletDir,
		runtimeDir: config.runtimeDir,
		stateDir: config.stateDir,
		replicationDir: config.replicationDir,
		releaseDirs: config.releaseDirs,
		workerdDir: config.workerdDir,
		bunPath: config.bunPath,
		nodePath: config.nodePath,
		systemctlPath: config.systemctlPath,
		journalctlPath: config.journalctlPath,
		journalTail,
		podmanPath: config.podmanPath,
		opensslPath: config.opensslPath,
		apparmorProfile: config.apparmorProfile,
		containerSubids: DEFAULT_SUBID_FILES,
		socketMode: config.workloadSocketMode,
		socketGroup: config.workloadSocketGroup,
		aiEgressGuard: async () => {
			await firewall.applyAiEgressGuard();
		},
	});

	let helper: RunningHelper | null = null;
	let containers: ContainerConsole | null = null;
	let stopping = false;
	let resolveStop: (() => void) | null = null;
	const stopped = new Promise<void>((resolve) => {
		resolveStop = resolve;
	});
	const stop = async (): Promise<void> => {
		if (stopping) return;
		stopping = true;
		resolveStop?.();
		log('info', 'Shutting down');
		// Workloads stay running: the agent owns their lifecycle, the helper only renders them.
		await containers?.closeAll().catch(() => undefined);
		journalTail.close();
		await helper?.stop().catch(() => undefined);
		helper = null;
	};

	const signals = process as unknown as {
		once(event: 'SIGTERM' | 'SIGINT', listener: () => void): void;
	};
	signals.once('SIGTERM', () => void stop());
	signals.once('SIGINT', () => void stop());

	// D528: a worker's Bun and apt packages follow the helper it runs (control-plane hosts follow
	// their release instead). Declared before the updater so a confirm can trigger it.
	let hostRuntime: HostRuntime | null = null;
	const nodeUpdate = new NodeUpdater({
		paths: config.nodeUpdate,
		currentVersion: config.version,
		systemctlPath: config.systemctlPath,
		log: (level, message) => log(level, `node update: ${message}`),
		onConfirmed: () => void hostRuntime?.converge(),
	});
	hostRuntime = new HostRuntime({
		stateDir: config.stateDir,
		systemctlPath: config.systemctlPath,
		updatePending: async () => (await nodeUpdate.guardStatus()).guard !== null,
		log: (level, message) => log(level, `host runtime: ${message}`),
	});
	const publicDb = new PublicDbManager();
	const wireguard = new WireguardManager({ firewall });
	containers = new ContainerConsole({
		podmanPath: config.podmanPath,
		systemctlPath: config.systemctlPath,
		quadletDir: config.quadletDir,
		runner: spawnRunner(),
		log: (level, message) => log(level, `container console: ${message}`),
	});
	// Routes a test-only entry point adds (it passes `extend`); the release entry never does.
	const extension = await options.extend?.({ systemctlPath: config.systemctlPath, log });
	const keepalivedRunner = spawnRunner();
	helper = await startHelperServer(config, driver, {
		...(extension?.routes ? { extraRoutes: extension.routes } : {}),
		// keepalived/VRRP for the `vip` steering driver (HA-PLAN H18). No daemon is added here:
		// the distribution's keepalived.service is the only long-running process.
		keepalived: new KeepalivedManager({
			paths: {
				systemctlPath: config.systemctlPath,
				ipPath: Bun.which('ip') ?? '/usr/sbin/ip',
			},
			runner: (argv) => keepalivedRunner.run(argv),
		}),
		nodeUpdate,
		// The dashboard's platform rollback (D450): refuses on any host without a release layout.
		controlRollback: new ControlRollbacker({
			systemctlPath: config.systemctlPath,
			log: (level, message) => log(level, `control rollback: ${message}`),
		}),
		wireguard,
		endpointGuard: { apply: () => firewall.applyEndpointGuard() },
		// The gateway of each organisation's container network, for the endpoint forwarder (D522).
		endpointNetworks: new EndpointNetworks({
			podmanPath: config.podmanPath,
			ipPath: Bun.which('ip') ?? '/usr/sbin/ip',
			runner: defaultRunner,
			ensure: (names) => driver.ensureNetworks(names),
			allowInput: async (subnet, gateway) => void (await firewall.allowEndpointInput(subnet, gateway)),
			log: (level, message) => log(level, `endpoint networks: ${message}`),
		}),
		// Public database access (D241): the per-port allowlist table and the `*.db` certificate copy.
		publicDb: {
			firewall: (rules) => publicDb.applyFirewall(rules),
			copyTls: (names) => publicDb.copyTls(names),
		},
		// SMB files are presented as the agent's user so the control plane can keep backups there (D291).
		shares: new ShareMounter({ owner: () => localAccount('yoal') }),
		disks: new DiskMounter(),
		// Disk pools (D268): the signed `yoal-pool` artifact, resolved and verified disks only.
		pools: new PoolManager({
			paths: { unitDir: config.unitDir, systemctl: config.systemctlPath },
			installer: new PoolInstaller({
				root: DEFAULT_POOL_PATHS.root,
				override: process.env.YOAL_HELPER_POOL_BINARY?.trim() || null,
				log: (level, message) => log(level, `pools: ${message}`),
			}),
			registry: () => driver.volumeRegistry(),
			verify: (input) => driver.verifyVolume(input),
			log: (level, message) => log(level, `pools: ${message}`),
		}),
		// The dashboard's agent.env settings (System → Environment → Values → Nodes).
		agentEnv: new AgentEnvManager({
			systemctl: async (args) => (await spawnPoolRunner([config.systemctlPath, ...args])).code,
			log: (message) => log('info', message),
		}),
		volumeProfiler: driver.volumeProfiler(),
		containers,
		appVolumes: driver.appVolumeData({ log: (level, message) => log(level, `app volumes: ${message}`) }),
		// Job runs (plan 09): systemd-run sits beside systemctl on every supported distribution.
		jobs: new JobDriver({
			runner: spawnRunner(),
			runtimeDir: config.runtimeDir,
			releaseDirs: config.releaseDirs,
			bunPath: config.bunPath,
			nodePath: config.nodePath,
			systemdRunPath: join(dirname(config.systemctlPath), 'systemd-run'),
			systemctlPath: config.systemctlPath,
			journalctlPath: config.journalctlPath,
			podmanPath: config.podmanPath,
			apparmorProfile: config.apparmorProfile,
			resolveAppVolumeMounts: (workload) => driver.resolveAppVolumeMounts(workload),
			resolveDataDir: (workload) => driver.resolveDataDir(workload),
		}),
		// Pipeline job containers (docs/PIPELINES.md W5/W6): the Builder never runs Podman itself.
		pipelineJobs: new PipelineJobDriver({
			runner: spawnRunner(),
			podmanPath: config.podmanPath,
			runtimeDir: config.runtimeDir,
			buildsRoot: () => resolveBuildsRoot({ override: process.env.YOAL_HELPER_BUILDS_DIR?.trim() || null, unitDir: config.unitDir }),
			stepBinary: config.nodeUpdate.agentBinary,
			apparmorProfile: config.apparmorProfile,
			subidFiles: DEFAULT_SUBID_FILES,
			log: (level, message) => log(level, message),
		}),
	});
	if (stopping) await helper.stop();
	log('info', `Listening on unix/${config.socketPath} (units ${config.unitDir})`);

	// Storage tools for disk profiling and share mounts (docs/STORAGE.md §5.1): a node that updated
	// in place gets them on its first start of a new helper version. Off the request path.
	if (config.installStorageTools) {
		const runner = spawnRunner();
		void ensureStorageTools({
			stateDir: config.stateDir,
			version: config.version,
			run: (argv, env) => runner.run(argv, env ? { env } : {}),
			log: (level, message) => log(level, `storage tools: ${message}`),
		});
	}

	// Off the request path, and only when nothing waits on a node update's confirm.
	if (options.extend === undefined) void hostRuntime.converge();

	// Every node's caddy.service restarts on failure (F10). Workers update through `node/update`,
	// which never runs release convergence, so the helper makes sure of it on each start. Fixed
	// content, off the request path; Caddy is not restarted.
	void ensureCaddyRestartDropIn({
		unitDir: config.unitDir,
		systemctlPath: config.systemctlPath,
		runner: spawnRunner(),
		log: (level, message) => log(level, `caddy: ${message}`),
	}).catch((error: unknown) =>
		log('warn', `caddy: could not write the restart drop-in: ${error instanceof Error ? error.message : String(error)}`),
	);

	// D96 retired the D60 studio console; clear any console sidecar a node kept from before the upgrade. Best
	// effort and off the request path: a failure is logged and retried on the next helper start.
	void driver
		.removeLegacyConsoles()
		.then((ids) => {
			if (ids.length > 0) log('info', `Removed leftover studio console sidecars (D60): ${ids.join(', ')}`);
		})
		.catch((error: unknown) =>
			log('warn', `Could not remove leftover studio console sidecars (D60): ${error instanceof Error ? error.message : String(error)}`),
		);

	// Keep the process alive until a signal resolves the stop promise.
	await stopped;
}

if (import.meta.main && process.argv[2] === 'check') {
	// `yoal-helper check [--json]` (D445): a read-only preflight; the socket is never opened.
	const runner = spawnRunner();
	process.exitCode = await checkCommand(process.argv.slice(3), {
		loadConfig: () => loadHelperConfig(),
		run: (argv) => runner.run(argv, { timeoutMs: 10_000 }),
	});
} else if (import.meta.main) {
	await runHelper().catch((error: unknown) => {
		console.error(
			`[yoal-helper] fatal: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	});
}
