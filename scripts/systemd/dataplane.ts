/**
 * `yoal-dataplane.service`: the isolated node-local data-path process (docs/HA-PLANES.md H30).
 *
 * Runs the agent binary's `dataplane` entrypoint (`yoal-agent dataplane`) in its own cgroup and
 * sandbox, with NO access to the root helper socket and NO control-plane token. It holds the live
 * `ServiceForwarder` (loopback + container gateway endpoints & provider overlay TLS listeners),
 * `ReplicaLinkForwarder` (Postgres WAL streaming), and `PublicDatabaseProxy` listeners, plus
 * autonomous DB consumer primary discovery (H31).
 *
 * Because it is separate from `yoal-agent.service`, killing, crashing or upgrading `yoal-agent`
 * drops zero active database connections and zero replication streams (I18). On reboot it boots
 * directly from `/var/lib/yoal/agent/dataplane-state.json` without waiting for the control plane.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DATAPLANE_UNIT = 'yoal-dataplane.service';
export const DEFAULT_DATAPLANE_STATE_PATH = '/var/lib/yoal/agent/dataplane-state.json';
export const DEFAULT_DATAPLANE_SOCKET = '/run/yoal/dataplane.sock';

export interface DataplaneUnitPaths {
	optDir?: string;
	varDir?: string;
	runDir?: string;
	/** Group of the setgid runtime directory (`/run/yoal`). */
	socketGroup?: string;
}

export function dataplaneUnit(paths: DataplaneUnitPaths = {}): string {
	const optDir = paths.optDir ?? '/opt/yoal';
	const varDir = paths.varDir ?? '/var/lib/yoal';
	const runDir = paths.runDir ?? '/run/yoal';
	const socketGroup = paths.socketGroup ?? 'caddy';
	const statePath = join(varDir, 'agent', 'dataplane-state.json');
	const socketPath = join(runDir, 'dataplane.sock');
	return `[Unit]
Description=Yoal node data plane (isolated service endpoints and replication forwarders)
Documentation=https://github.com/KieranHolroyd/yoal/blob/main/docs/HA-PLANES.md
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=notify
NotifyAccess=all
WatchdogSec=30s
User=yoal
Group=yoal
SupplementaryGroups=${socketGroup}
UMask=0007
WorkingDirectory=${optDir}/current/agent

Environment=YOAL_DATA_DIR=${join(varDir, 'agent')}
Environment=YOAL_DATAPLANE_STATE=${statePath}
Environment=YOAL_DATAPLANE_SOCKET=${socketPath}

ExecStart=${optDir}/current/agent/yoal-agent dataplane

Restart=always
RestartSec=1
TimeoutStopSec=15
KillSignal=SIGTERM
LimitNOFILE=65535
TasksMax=256
MemoryMax=256M

NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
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
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service io_uring_setup io_uring_enter io_uring_register
SystemCallErrorNumber=EPERM

ReadWritePaths=${runDir} ${join(varDir, 'agent')}

[Install]
WantedBy=multi-user.target
`;
}

export interface EnsureDataplaneUnitOptions extends DataplaneUnitPaths {
	systemdDir?: string;
	run: (cmd: string[]) => void;
	log?: (message: string) => void;
}

/** Write `yoal-dataplane.service` when changed and reload systemd. Returns whether it changed. */
export function ensureDataplaneUnit(options: EnsureDataplaneUnitOptions): boolean {
	const path = join(options.systemdDir ?? '/etc/systemd/system', DATAPLANE_UNIT);
	const body = dataplaneUnit(options);
	if (existsSync(path) && readFileSync(path, 'utf8') === body) return false;
	writeFileSync(path, body, { mode: 0o644 });
	options.run(['systemctl', 'daemon-reload']);
	options.log?.(`installed ${DATAPLANE_UNIT}`);
	return true;
}
