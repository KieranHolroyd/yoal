/**
 * Control-plane systemd units, shared by the installer and the self-updater.
 *
 * Zero-downtime updates use two units and one stable socket path:
 *
 *   yoal-control-plane.service          primary: runs /opt/yoal/current, socket control-primary.sock
 *   yoal-control-plane-standby.service  standby: runs /opt/yoal/standby, socket control-standby.sock
 *   /run/yoal/control.sock              symlink to whichever socket serves now
 *
 * Caddy, the agent, the CLI and every script keep talking to control.sock. The updater boots the
 * incoming release as the standby, proves it healthy, and renames control.sock to point at it
 * (one atomic rename; new connections follow, open ones finish on the old process). After a
 * bake it restarts the primary on the new release and points control.sock back. The standby is
 * never enabled, so a reboot always comes up on the primary and `current`.
 *
 * Both want (never require) yoal-clickhouse.service, the hot telemetry store: they start after it
 * when it is installed and boot fine without it (telemetry then reports unavailable).
 *
 * The standby runs with YOAL_STANDBY=1: no maintenance loop, no operation resume. Exactly one
 * process (the primary) owns background work at any time.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLICKHOUSE_UNIT } from './clickhouse.ts';
import { credentialDirective, sealedPathFor } from '../install/master-key.ts';

/** Where the helper mounts network shares; equals contracts `SHARE_MOUNT_ROOT`. */
const SHARE_MOUNT_ROOT = '/mnt/yoal-shares';

export const PRIMARY_UNIT = 'yoal-control-plane.service';
export const STANDBY_UNIT = 'yoal-control-plane-standby.service';
export const GUARD_UNIT = 'yoal-update-guard.service';

export interface ControlPlanePaths {
	optDir: string;
	runDir: string;
	varDir: string;
	envFile: string;
	/**
	 * The plaintext path (`/etc/yoal/master.key`). The unit body always names it; when the key
	 * is sealed (`master.key.cred` beside it) a drop-in switches the unit to
	 * `LoadCredentialEncrypted=` (see `ensureMasterKeyDropIns`).
	 */
	masterKeyFile: string;
	/** Command run at boot by the guard (stage-0 updater). */
	updateCommand: string;
}

export const DEFAULT_CONTROL_PLANE_PATHS: ControlPlanePaths = {
	optDir: '/opt/yoal',
	runDir: '/run/yoal',
	varDir: '/var/lib/yoal',
	envFile: '/etc/yoal/yoal.env',
	masterKeyFile: '/etc/yoal/master.key',
	updateCommand: '/usr/local/sbin/yoal-update-self',
};

export function socketPaths(runDir = DEFAULT_CONTROL_PLANE_PATHS.runDir) {
	return {
		public: join(runDir, 'control.sock'),
		primary: join(runDir, 'control-primary.sock'),
		standby: join(runDir, 'control-standby.sock'),
	};
}

function serviceBody(input: {
	description: string;
	slot: 'current' | 'standby';
	socketName: string;
	paths: ControlPlanePaths;
	extraEnv?: string[];
	preStart?: string;
	timeoutStopSec?: number;
	install: boolean;
}): string {
	const { paths } = input;
	const root = `${paths.optDir}/${input.slot}`;
	return `[Unit]
Description=${input.description}
After=network-online.target caddy.service ${GUARD_UNIT} ${CLICKHOUSE_UNIT}
Wants=network-online.target ${CLICKHOUSE_UNIT}
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=yoal
Group=yoal
SupplementaryGroups=caddy
UMask=0007
WorkingDirectory=${root}/repo/apps/control-plane
EnvironmentFile=${paths.envFile}
Environment=NODE_ENV=production
Environment=SOCKET_PATH=${paths.runDir}/${input.socketName}
Environment=PROTOCOL_HEADER=x-forwarded-proto
Environment=HOST_HEADER=x-forwarded-host
Environment=BODY_SIZE_LIMIT=520M
Environment=YOAL_MASTER_KEY_FILE=%d/master-key
${(input.extraEnv ?? []).map((line) => `Environment=${line}\n`).join('')}LoadCredential=master-key:${paths.masterKeyFile}
${input.preStart ? `ExecStartPre=${input.preStart}\n` : ''}ExecStart=${root}/runtime/bun ${root}/repo/apps/control-plane/build/index.js
Restart=on-failure
RestartSec=2
TimeoutStopSec=${input.timeoutStopSec ?? 10}
KillSignal=SIGTERM
LimitNOFILE=65535
TasksMax=256
# Headroom above the ~820 MB Bun footprint keeps JSC below its ~80% continuous-GC threshold (docs/IDLE-COST.md H1).
MemoryMax=2G
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes
ProtectClock=yes
ProtectHostname=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectProc=invisible
ProcSubset=pid
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service io_uring_setup io_uring_enter io_uring_register
SystemCallErrorNumber=EPERM
CapabilityBoundingSet=
AmbientCapabilities=
ReadWritePaths=${paths.varDir} ${paths.runDir}
# Backup targets on network shares (D291): the helper mounts them here, owned by yoal. The "-"
# keeps a node without shares starting; the mount root is root-owned 0755, so an unmounted share
# has no directory the control plane could write into.
ReadWritePaths=-${SHARE_MOUNT_ROOT}
${input.install ? '\n[Install]\nWantedBy=multi-user.target\n' : ''}`;
}

/**
 * Point control.sock at the primary unless the standby is serving through it. During an update
 * it names the standby, so a primary (re)start must not steal traffic back before the primary is
 * healthy; in every other case (reboot: /run is empty; a legacy real socket file; a link left
 * on a standby that has since stopped) the primary owns it. `$$` is systemd's escape for `$`.
 */
function primaryPreStart(runDir: string): string {
	const link = `${runDir}/control.sock`;
	return `+/bin/sh -c 'l=${link}; if [ "$$(readlink "$$l" 2>/dev/null)" = control-standby.sock ] && systemctl is-active --quiet ${STANDBY_UNIT}; then exit 0; fi; ln -sfn control-primary.sock "$$l.tmp" && mv -Tf "$$l.tmp" "$$l"'`;
}

export function controlPlaneUnits(paths: ControlPlanePaths = DEFAULT_CONTROL_PLANE_PATHS): Record<string, string> {
	return {
		[PRIMARY_UNIT]: serviceBody({
			description: 'Yoal control plane (dashboard, REST, MCP)',
			slot: 'current',
			socketName: 'control-primary.sock',
			paths,
			extraEnv: ['SHUTDOWN_TIMEOUT=2'],
			preStart: primaryPreStart(paths.runDir),
			timeoutStopSec: 10,
			install: true,
		}),
		[STANDBY_UNIT]: serviceBody({
			description: 'Yoal control plane standby (serves during zero-downtime updates)',
			slot: 'standby',
			socketName: 'control-standby.sock',
			paths,
			extraEnv: ['YOAL_STANDBY=1', 'SHUTDOWN_TIMEOUT=1'],
			timeoutStopSec: 5,
			install: false,
		}),
		[GUARD_UNIT]: `[Unit]
Description=Yoal update guard (reverts an update interrupted by a crash or reboot)
Documentation=https://github.com/KieranHolroyd/yoal/blob/main/docs/OPS.md
DefaultDependencies=no
After=local-fs.target
Before=${PRIMARY_UNIT} ${STANDBY_UNIT} yoal-litestream.service
ConditionPathExists=${paths.optDir}/update-state.json

[Service]
Type=oneshot
# Filesystem-only: restores the committed release pointers if an update never finished. It never
# waits on the control plane (which is ordered after it), and a failure here never blocks boot.
ExecStart=-${paths.updateCommand} recover --boot
TimeoutStartSec=60

[Install]
WantedBy=multi-user.target
`,
	};
}

export interface EnsureControlPlaneUnitsInput {
	systemdDir: string;
	paths?: ControlPlanePaths;
	run: (cmd: string[]) => void;
	log: (message: string) => void;
	dryRun?: boolean;
}

/** Drop-in file name, under `<unit>.d/`, for both control-plane slots. */
export const MASTER_KEY_DROP_IN = 'yoal-master-key.conf';

/**
 * Drop-in that swaps the plaintext credential for the sealed one. A drop-in rather than the unit
 * body because a stage-0 updater from before sealing rewrites the body with its own template;
 * the drop-in survives that. The empty `LoadCredential=` clears the body's plaintext entry.
 */
export function masterKeyDropIn(sealedPath: string): string {
	return `# Installed by Yoal: the master key is sealed with systemd-creds (docs/OPS.md §1, §10).
[Service]
LoadCredential=
${credentialDirective({ kind: 'sealed', path: sealedPath })}
`;
}

/**
 * Write the drop-ins when the key is sealed, remove them when it is not. Returns the files that
 * changed; the caller runs `systemctl daemon-reload`.
 */
export function ensureMasterKeyDropIns(input: {
	systemdDir: string;
	masterKeyFile: string;
	dryRun?: boolean;
	exists?: (path: string) => boolean;
}): string[] {
	const exists = input.exists ?? existsSync;
	const sealed = sealedPathFor(input.masterKeyFile);
	const body = exists(sealed) ? masterKeyDropIn(sealed) : null;
	const changed: string[] = [];
	for (const unit of [PRIMARY_UNIT, STANDBY_UNIT]) {
		const dir = join(input.systemdDir, `${unit}.d`);
		const path = join(dir, MASTER_KEY_DROP_IN);
		const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
		if (current === body) continue;
		changed.push(path);
		if (input.dryRun) continue;
		if (body === null) rmSync(path, { force: true });
		else {
			mkdirSync(dir, { recursive: true });
			writeFileSync(path, body, { mode: 0o644 });
		}
	}
	return changed;
}

/** Write the units if they differ. Returns true when anything changed (daemon-reload ran). */
export function ensureControlPlaneUnits(input: EnsureControlPlaneUnitsInput): boolean {
	const changed: string[] = [];
	for (const [name, body] of Object.entries(controlPlaneUnits(input.paths))) {
		const path = join(input.systemdDir, name);
		if (existsSync(path) && readFileSync(path, 'utf8') === body) continue;
		changed.push(name);
		if (!input.dryRun) writeFileSync(path, body, { mode: 0o644 });
	}
	const dropIns = ensureMasterKeyDropIns({
		systemdDir: input.systemdDir,
		masterKeyFile: (input.paths ?? DEFAULT_CONTROL_PLANE_PATHS).masterKeyFile,
		dryRun: input.dryRun,
	});
	changed.push(...dropIns.map((path) => path.slice(input.systemdDir.length + 1)));
	if (!changed.length) return false;
	if (input.dryRun) {
		input.log(`would write ${changed.join(', ')}`);
		return true;
	}
	input.run(['systemctl', 'daemon-reload']);
	input.run(['systemctl', 'enable', GUARD_UNIT]);
	input.log(`control-plane units updated (${changed.join(', ')})`);
	return true;
}

/** Atomically point `link` at `targetName` (a sibling file name, kept relative). */
export function pointSocket(link: string, targetName: string, ops: {
	symlink: (target: string, path: string) => void;
	rename: (from: string, to: string) => void;
	rm: (path: string) => void;
}): void {
	const tmp = `${link}.tmp-${process.pid}`;
	ops.rm(tmp);
	ops.symlink(targetName, tmp);
	ops.rename(tmp, link);
}
