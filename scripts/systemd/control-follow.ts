/**
 * `yoal-control-follow.service` — Litestream 0.5 continuous follower and stall watchdog for a
 * warm control-plane standby (docs/build-plan/CONTROL-STANDBY-BUILD.md P2, docs/HA-PLANES.md P4).
 *
 * Enabled only on standby control-plane nodes (`YOAL_CONTROL_ROLE=standby`). Runs before
 * `yoal-control-plane.service`, restores `yoal.db`, follows changes via `litestream restore -f`,
 * and keeps `<varDir>/ha-control-replica.json` current. Stopped and disabled by the root helper's
 * `control-promote` when this standby wins the control lease (D303).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_CONTROL_PLANE_PATHS, PRIMARY_UNIT, type ControlPlanePaths } from './control-plane.ts';

export const CONTROL_FOLLOW_UNIT = 'yoal-control-follow.service';

export function controlFollowUnit(paths: ControlPlanePaths = DEFAULT_CONTROL_PLANE_PATHS): string {
	const root = `${paths.optDir}/current`;
	return `[Unit]
Description=Yoal control-plane Litestream follower (warm standby)
After=network-online.target
Wants=network-online.target
Before=${PRIMARY_UNIT}
StartLimitIntervalSec=0

[Service]
Type=simple
User=yoal
Group=yoal
UMask=0027
EnvironmentFile=${paths.envFile}
Environment=YOAL_DATA_DIR=${paths.varDir}
# The follower picks the Litestream lineage itself (0.5 when the release ships it and
# litestream-v5.yml exists, else 0.3; scripts/release/litestream-lineage.ts).
Environment=YOAL_OPT_DIR=${paths.optDir}
Environment=YOAL_ETC_DIR=${dirname(paths.envFile)}
ExecStart=${root}/runtime/bun ${root}/repo/scripts/control-follow.ts
Restart=always
RestartSec=2
TimeoutStopSec=10
KillSignal=SIGTERM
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
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
CapabilityBoundingSet=
AmbientCapabilities=
ReadWritePaths=${paths.varDir}

[Install]
WantedBy=multi-user.target
`;
}

export function ensureControlFollowUnit(
	paths: ControlPlanePaths = DEFAULT_CONTROL_PLANE_PATHS,
	systemdDir = '/etc/systemd/system',
): boolean {
	const unitPath = `${systemdDir}/${CONTROL_FOLLOW_UNIT}`;
	const content = controlFollowUnit(paths);
	if (existsSync(unitPath) && readFileSync(unitPath, 'utf8') === content) return false;
	writeFileSync(unitPath, content, { mode: 0o644 });
	return true;
}
