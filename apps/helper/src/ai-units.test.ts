import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	AI_INTERNAL_NETWORK,
	AI_MODELS_ROOT,
	AI_SERVER_BRIDGE,
	parseWorkload,
} from './validate.ts';
import { AI_SERVER_UNIT_REVISION, renderContainerUnit, renderNetworkUnit } from './units.ts';
import { aiGatewayUnit } from '../../../scripts/systemd/ai-gateway.ts';

const validManifestHash = 'e'.repeat(64);

function sampleWorkload(overrides: Record<string, unknown> = {}) {
	return {
		id: 'ais_0123456789abcdef',
		projectId: 'ais_0123456789abcdef',
		projectSlug: 'ai-nsfw-cpu',
		deploymentId: 'ais_0123456789abcdef',
		release: validManifestHash,
		runtime: 'container',
		status: 'running',
		upstream: '127.0.0.1:14800',
		image: 'ghcr.io/kieranholroyd/yoal-tasks:0.1',
		port: 14800,
		healthPath: '/healthz',
		memoryMb: 512,
		cpus: 2,
		socketActivation: false,
		activationVersion: 'f'.repeat(64),
		env: {},
		secrets: [],
		aiServer: {
			engine: 'yoal-tasks',
			engineVersion: '0.1',
			modelName: 'nsfw',
			manifestHash: validManifestHash,
			containerPort: 8000,
			readinessPath: '/healthz',
			args: [],
			engineEnv: { YOAL_MODEL_DIR: '/models/nsfw', YOAL_CPU_THREADS: '4' },
			shmSizeMb: 64,
		},
		...overrides,
	};
}

describe('Helper AI server validation & Quadlet rendering (AI8)', () => {
	test('only the Python images are stopped with SIGINT; other engines keep SIGTERM', () => {
		const base = sampleWorkload();
		const workload = parseWorkload({
			...base,
			image: 'ghcr.io/ggml-org/llama.cpp:server-b4000',
			aiServer: { ...base.aiServer, engine: 'llama.cpp', engineVersion: 'b4000' },
		});
		const unit = renderContainerUnit({
			workload,
			image: workload.image!,
			envFile: '/run/yoal/workloads/ais_0123456789abcdef/env',
			dataDir: '/var/lib/yoal/workloads/ais_0123456789abcdef',
			secretsDir: null,
		});
		expect(unit).not.toContain('stop-signal');
		expect(unit).not.toContain('SuccessExitStatus');
		expect(unit).not.toContain('RunInit');
		expect(unit).toContain('PodmanArgs="--stop-timeout=30"');
	});

	test('the rendered template is pinned to AI_SERVER_UNIT_REVISION', () => {
		// Running AI servers only pick up a template change when the agent's fingerprint moves, and
		// the fingerprint carries AI_SERVER_UNIT_REVISION. If this fails, you changed the template:
		// bump AI_SERVER_UNIT_REVISION here (units.ts) and in packages/contracts/src/ai.ts, then
		// update both values below.
		const workload = parseWorkload(sampleWorkload());
		const unit = renderContainerUnit({
			workload,
			image: workload.image!,
			envFile: '/run/yoal/workloads/ais_0123456789abcdef/env',
			dataDir: '/var/lib/yoal/workloads/ais_0123456789abcdef',
			secretsDir: null,
		});
		const hash = createHash('sha256').update(unit).digest('hex');
		expect({ revision: AI_SERVER_UNIT_REVISION, hash }).toEqual({ revision: 4, hash: '18dbd61da7084387d8e4aa87e707339263efb26ff71e6f6f6d0963b8453ff1c4' });
	});

	test('renders read-only, UserNS=auto, internal no-egress network and read-only weights mount', () => {
		const workload = parseWorkload(sampleWorkload());
		const unit = renderContainerUnit({
			workload,
			image: workload.image!,
			envFile: '/run/yoal/workloads/ais_0123456789abcdef/env',
			dataDir: '/var/lib/yoal/workloads/ais_0123456789abcdef',
			secretsDir: null,
		});

		expect(unit).toContain('ReadOnly=true');
		expect(unit).toContain('UserNS=auto:size=65536');
		expect(unit).toContain('DropCapability=all');
		expect(unit).toContain('NoNewPrivileges=true');
		// PID 1 ignores an unhandled SIGTERM but Python always handles SIGINT; no host init binary.
		expect(unit).not.toContain('RunInit');
		expect(unit).toContain('PodmanArgs="--stop-signal=SIGINT"');
		expect(unit).toContain('SuccessExitStatus=130');
		expect(unit).toContain('PodmanArgs="--stop-timeout=30"');
		expect(unit).toContain(`Network=${AI_INTERNAL_NETWORK}.network`);
		expect(unit).toContain('PublishPort=127.0.0.1:14800:8000');
		expect(unit).toContain('Environment=HF_HUB_OFFLINE=1');
		expect(unit).toContain('Environment=TRANSFORMERS_OFFLINE=1');
		expect(unit).toContain(`Volume=${AI_MODELS_ROOT}/${validManifestHash}:/models/nsfw:ro,Z`);
		expect(unit).toContain('ShmSize=64m');

		const netUnit = renderNetworkUnit(AI_INTERNAL_NETWORK);
		expect(netUnit).toContain(`NetworkName=${AI_INTERNAL_NETWORK}`);
		expect(netUnit).toContain('DisableDNS=true');
		expect(netUnit).toContain(`PodmanArgs=--interface-name ${AI_SERVER_BRIDGE}`);
		expect(netUnit).not.toContain('Internal=true');
	});

	test('rejects forbidden args, dev mode env, disallowed images and non-ais_ ids', () => {
		expect(() =>
			parseWorkload(
				sampleWorkload({
					aiServer: {
						...sampleWorkload().aiServer,
						args: ['--trust-remote-code'],
					},
				}),
			),
		).toThrow(/forbidden/i);

		expect(() =>
			parseWorkload(
				sampleWorkload({
					aiServer: {
						...sampleWorkload().aiServer,
						engineEnv: { VLLM_SERVER_DEV_MODE: '1' },
					},
				}),
			),
		).toThrow(/forbidden/i);

		expect(() =>
			parseWorkload(
				sampleWorkload({
					image: 'docker.io/evil/image:latest',
				}),
			),
		).toThrow(/not allowed/i);

		expect(() =>
			parseWorkload(
				sampleWorkload({
					id: 'wld_12345',
				}),
			),
		).toThrow(/must start with "ais_"/i);
	});

	test('renders the static yoal-ai-gateway unit on the agent binary with a caddy-readable socket', () => {
		const unit = aiGatewayUnit();
		expect(unit).toContain('ExecStart=/opt/yoal/current/agent/yoal-agent ai-gateway');
		expect(unit).toContain('Environment=BUN_CONFIG_MAX_HTTP_REQUESTS=2048');
		expect(unit).toContain('Environment=YOAL_AI_GATEWAY_STATE=/run/yoal/ai-gateway-state.json');
		expect(unit).toContain('Environment=YOAL_AI_GATEWAY_SOCKET=/run/yoal/ai-gateway.sock');
		expect(unit).toContain('SupplementaryGroups=caddy');
		expect(unit).toContain('UMask=0007');
		expect(unit).toContain('EnvironmentFile=-/etc/yoal/agent.env');
		expect(unit).toContain('ReadWritePaths=/run/yoal');
		expect(unit).toContain('ProtectSystem=strict');
		expect(unit).toContain('NoNewPrivileges=yes');
		// Static: only an ingress node's agent starts it, through the helper.
		expect(unit.split('\n')).not.toContain('[Install]');
	});
});
