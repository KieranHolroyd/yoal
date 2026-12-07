/**
 * `yoal-ai-gateway.service`: the OpenAI-compatible inference gateway (docs/AI.md §7.1, AI11). It
 * runs the agent binary's `ai-gateway` entrypoint in its own cgroup and sandbox, as the agent's
 * user, with no extra capabilities. It serves `/run/yoal/ai-gateway.sock`, which Caddy routes
 * `ai.<contentDomain>` to, and reads the state file the agent writes beside it.
 *
 * Like `yoal-mail`, the unit is static: never enabled. An ingress node's agent starts it through
 * the helper's fixed `POST /v1/ai-gateway/start` verb whenever its desired state carries
 * `aiGateway`, and stops it when that goes away. The helper writes the unit itself before starting
 * it, so joined workers that never ran the installer get it too.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const AI_GATEWAY_UNIT = 'yoal-ai-gateway.service';

export interface AiGatewayUnitPaths {
	optDir?: string;
	runDir?: string;
	/** The group of the setgid runtime directory (`d /run/yoal 2770 root caddy`). */
	socketGroup?: string;
}

export function aiGatewayUnit(paths: AiGatewayUnitPaths = {}): string {
	const optDir = paths.optDir ?? '/opt/yoal';
	const runDir = paths.runDir ?? '/run/yoal';
	const socketGroup = paths.socketGroup ?? 'caddy';
	return `[Unit]
Description=Yoal AI inference gateway
Documentation=https://github.com/KieranHolroyd/yoal/blob/main/docs/AI.md
After=network-online.target
Wants=network-online.target
# Started only by the helper's POST /v1/ai-gateway/start verb on ingress nodes. An agent update
# runs \`systemctl try-restart ${AI_GATEWAY_UNIT}\` after restarting the agent, so a running gateway
# moves to the new binary and a stopped one stays stopped.
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=yoal
Group=yoal
# ${runDir} is setgid ${socketGroup} (2770), so creating ai-gateway.sock there needs the group. The
# socket comes out 0660 yoal:${socketGroup}, so Caddy can dial it.
SupplementaryGroups=${socketGroup}
UMask=0007
WorkingDirectory=${optDir}/current/agent

# The node token (for /api/agent/ai/{wake,usage}) and, on the edge node, the control-plane socket.
# Joined workers keep the token in node.json under YOAL_DATA_DIR instead.
Environment=YOAL_DATA_DIR=/var/lib/yoal/agent
EnvironmentFile=-/etc/yoal/agent.env
Environment=YOAL_AI_GATEWAY_STATE=${runDir}/ai-gateway-state.json
Environment=YOAL_AI_GATEWAY_SOCKET=${runDir}/ai-gateway.sock
# Bun's default of 256 caps concurrent outbound streams (N0 spike S4).
Environment=BUN_CONFIG_MAX_HTTP_REQUESTS=2048

ExecStart=${optDir}/current/agent/yoal-agent ai-gateway

Restart=always
RestartSec=2
# Long enough for in-flight completions to drain and the last usage batch to flush.
TimeoutStopSec=30
KillSignal=SIGTERM
LimitNOFILE=65536
TasksMax=512
# Its own cgroup, separate from the agent's MemoryMax: an OOM kill here never picks the agent.
MemoryMax=512M

NoNewPrivileges=yes
CapabilityBoundingSet=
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

ReadWritePaths=${runDir}

# Deliberately no [Install] section: the unit is static, so \`systemctl enable\` refuses it and
# nothing starts it at boot except an ingress node's agent.
`;
}

export interface EnsureAiGatewayOptions extends AiGatewayUnitPaths {
	systemdDir?: string;
	run: (cmd: string[]) => void;
	log?: (message: string) => void;
}

/** Install or refresh the unit. Never enables or starts it. Returns whether it changed. */
export function ensureAiGatewayUnit(options: EnsureAiGatewayOptions): boolean {
	const systemdDir = options.systemdDir ?? '/etc/systemd/system';
	const path = join(systemdDir, AI_GATEWAY_UNIT);
	const body = aiGatewayUnit(options);
	if (existsSync(path) && readFileSync(path, 'utf8') === body) return false;
	writeFileSync(path, body, { mode: 0o644 });
	options.run(['systemctl', 'daemon-reload']);
	options.log?.(`installed ${AI_GATEWAY_UNIT} (started by an ingress node's agent, never enabled)`);
	return true;
}
