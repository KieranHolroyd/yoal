import { UNIT_HEADER } from './units.ts';

/**
 * Standalone `yoal-ai-gateway.service` systemd unit rendered on `ingress` nodes only
 * (docs/AI.md §7.1, AI11, Q3).
 *
 * Sets `BUN_CONFIG_MAX_HTTP_REQUESTS=2048` (N0 spike S4 caught that Bun's default 256 caps
 * concurrent outbound streams).
 */

export const AI_GATEWAY_UNIT = 'yoal-ai-gateway.service';
export const AI_GATEWAY_STATE_PATH = '/run/yoal/ai-gateway-state.json';
export const AI_GATEWAY_SOCKET_PATH = '/run/yoal/ai-gateway.sock';

export function renderAiGatewayUnit(options: {
	bunPath?: string;
	entrypointPath?: string;
	statePath?: string;
	socketPath?: string;
	envFile?: string;
	memoryMaxMb?: number;
} = {}): string {
	const bunPath = options.bunPath ?? '/opt/yoal/runtime/bin/bun';
	const entrypoint = options.entrypointPath ?? '/opt/yoal/current/ai-gateway/process.js';
	const statePath = options.statePath ?? AI_GATEWAY_STATE_PATH;
	const socketPath = options.socketPath ?? AI_GATEWAY_SOCKET_PATH;
	const memoryMaxMb = options.memoryMaxMb ?? 512;

	return `${UNIT_HEADER}[Unit]
Description=Yoal AI inference gateway (ingress-only OpenAI-compatible proxy)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=10

[Service]
Type=simple
User=yoal
Group=yoal
ExecStart=${bunPath} ${entrypoint}
Environment=BUN_CONFIG_MAX_HTTP_REQUESTS=2048
Environment=YOAL_AI_GATEWAY_STATE=${statePath}
Environment=YOAL_AI_GATEWAY_SOCKET=${socketPath}
${options.envFile ? `EnvironmentFile=-${options.envFile}\n` : ''}Restart=always
RestartSec=2
TimeoutStopSec=30
MemoryMax=${memoryMaxMb}M
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/run/yoal

[Install]
WantedBy=multi-user.target
`;
}
