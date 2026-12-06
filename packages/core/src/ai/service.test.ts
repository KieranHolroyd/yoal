import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AI_SERVERS_CAPABILITY, DEFAULT_FEATURES } from '@yoal/contracts';
import { createDb, nodes } from '@yoal/db';
import { buildPrincipal } from '../orgs.ts';
import { createCore, type Core } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import { assertSafeModelFiles, computeManifestHash, getEngineDriver } from './engines.ts';

function makeHarness() {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-ai-'));
	const opened = createDb({ path: ':memory:' });
	const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
	const core: Core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.20.0',
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: store,
			masterKey: new Uint8Array(32).fill(9),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.20.0',
			features: { ...DEFAULT_FEATURES },
		},
	});
	const admin = buildPrincipal({ kind: 'user', userId: 'user_admin', orgId: 'org_1', role: 'owner', platformAdmin: true });
	const deployer = buildPrincipal({ kind: 'user', userId: 'user_dev', orgId: 'org_1', role: 'deployer', platformAdmin: false });

	const addNode = (id: string, name: string, sliceMemoryMb = 16_384, withAiCap = true) => {
		const now = Date.now();
		opened.db
			.insert(nodes)
			.values({
				id,
				name,
				mode: 'worker',
				status: 'online',
				tokenHash: `hash_${id}`,
				sliceMemoryMb,
				capabilitiesJson: JSON.stringify(withAiCap ? ['brokers', AI_SERVERS_CAPABILITY] : ['brokers']),
				lastHeartbeatAt: now,
				createdAt: now,
				updatedAt: now,
			})
			.run();
	};

	return {
		dir,
		core,
		admin,
		deployer,
		addNode,
		cleanup: () => {
			opened.sqlite.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

describe('AI engine seam & format allowlist (AI3, AI4)', () => {
	test('rejects pickled weight formats while allowing ctranslate2 model.bin and kokoro voices', () => {
		expect(() =>
			assertSafeModelFiles('safetensors', {
				kind: 'hf',
				repo: 'org/bad',
				revision: 'a'.repeat(40),
				files: [{ path: 'pytorch_model.bin', bytes: 100 }],
			}),
		).toThrow();
		expect(() =>
			assertSafeModelFiles('onnx', {
				kind: 'hf',
				repo: 'org/bad',
				revision: 'a'.repeat(40),
				files: [{ path: 'weights.pt', bytes: 100 }],
			}),
		).toThrow();
		expect(() =>
			assertSafeModelFiles('ctranslate2', {
				kind: 'hf',
				repo: 'mobiuslabsgmbh/faster-whisper-large-v3-turbo',
				revision: 'a'.repeat(40),
				files: [{ path: 'model.bin', bytes: 100 }],
			}),
		).not.toThrow();
		expect(() =>
			assertSafeModelFiles('onnx', {
				kind: 'url',
				files: [
					{ path: 'kokoro-v1.0.onnx', bytes: 100, url: 'https://example.com/a.onnx' },
					{ path: 'voices-v1.0.bin', bytes: 100, url: 'https://example.com/v.bin' },
				],
			}),
		).not.toThrow();
	});

	test('renders allowlisted args for llama.cpp, tei, yoal-tasks, whisper and vllm', () => {
		const llama = getEngineDriver('llama.cpp').render({
			modelName: 'qwen3-4b',
			modelDir: '/models/qwen3-4b',
			engineVersion: 'b5400',
			device: 'cpu',
			cpus: 4,
			memoryMb: 5120,
			maxConcurrency: 2,
			options: { modelFile: 'Qwen3-4B-Q4_K_M.gguf', maxModelLen: 4096 },
		});
		expect(llama.args).toContain('--model');
		expect(llama.args).toContain('/models/qwen3-4b/Qwen3-4B-Q4_K_M.gguf');
		expect(llama.args).toContain('--metrics');
		expect(llama.readinessPath).toBe('/health');

		const vllm = getEngineDriver('vllm');
		expect(vllm.deniedAdminPaths).toContain('/sleep');
		expect(vllm.deniedAdminPaths).toContain('/collective_rpc');
		expect(vllm.nativePaths).not.toContain('/sleep');

		const h1 = computeManifestHash({ kind: 'oci', ref: 'x@sha256:1' }, { head: 'ocr' });
		const h2 = computeManifestHash({ kind: 'oci', ref: 'x@sha256:1' }, { head: 'ocr' });
		expect(h1).toBe(h2);
		expect(h1).toHaveLength(64);
	});
});

describe('AiService lifecycle (N1)', () => {
	const h = makeHarness();
	afterAll(() => h.cleanup());

	test('platform admin enables catalogue models, non-platform user is forbidden', () => {
		expect(() => h.core.ai.enableCatalogueEntry(h.deployer, 'falconsai-nsfw-int8')).toThrow();
		const enabled = h.core.ai.enableCatalogueEntry(h.admin, 'falconsai-nsfw-int8');
		expect(enabled.name).toBe('nsfw');
		expect(enabled.engine).toBe('yoal-tasks');
		expect(enabled.licence.acceptedBy).toBe('user_admin');

		const cat = h.core.ai.listCatalogue(h.deployer);
		expect(cat.find((e) => e.id === 'falconsai-nsfw-int8')?.enabled).toBe(true);
	});

	test('creates CPU server, prefers warm-cached node, emits desired workload, attaches to project and purges', async () => {
		h.addNode('nod_cold', 'worker-cold', 16_384, true);
		h.addNode('nod_warm', 'worker-warm', 16_384, true);

		const model = h.core.ai.getModel(h.admin, 'nsfw');
		// Report warm model cache on nod_warm via heartbeat
		h.core.ai.applyModelCache('nod_warm', [
			{ manifestHash: model.manifestHash, bytes: model.bytes, lastUsedAt: Date.now() },
		]);

		// GPU requests are refused in N1
		expect(() =>
			h.core.ai.createServer(h.admin, {
				name: 'gpu-try',
				model: 'nsfw',
				device: { kind: 'gpu', count: 1 },
			}),
		).toThrow(/phase N6/i);

		const server = h.core.ai.createServer(h.admin, {
			name: 'nsfw-cpu',
			model: 'nsfw',
			memoryMb: 512,
			cpus: 2,
		});
		expect(server.nodeId).toBe('nod_warm');
		expect(server.hostPort).toBeGreaterThanOrEqual(14800);
		expect(server.status).toBe('pending');
		expect(h.core.ai.reservedByNode().get('nod_warm')).toBe(512);

		// Desired state carries the offline aiServer profile + source for agent cache
		const desired = h.core.ai.desiredForNode('nod_warm');
		expect(desired).toHaveLength(1);
		expect(desired[0]!.id).toBe(server.id);
		expect(desired[0]!.aiServer?.manifestHash).toBe(model.manifestHash);
		expect(desired[0]!.aiServer?.source?.kind).toBe('hf');
		expect(desired[0]!.aiServer?.taskManifest?.head).toBe('classify-image');

		// Heartbeat running -> ready
		h.core.ai.applyHeartbeat('nod_warm', [{ id: server.id, status: 'running' }]);
		expect(h.core.ai.getServer(h.admin, 'nsfw-cpu').status).toBe('ready');

		// Private direct-access attachment injects YOAL_AI_* env vars
		const project = await h.core.projects.create(h.admin, { name: 'Demo App', slug: 'demo-app', runtime: 'process', placement: 'auto' });
		const projRow = h.core.projects.requireRow(h.admin, project.slug);
		const attached = h.core.ai.attach(h.admin, projRow, { server: 'nsfw-cpu' });
		expect(attached.attachment.envPrefix).toBe('YOAL_AI_NSFW_CPU');

		const env = h.core.ai.consumerEnv(projRow.id, 'nod_warm', 'process');
		expect(env.YOAL_AI_NSFW_CPU_URL).toBe(`http://127.0.0.1:${server.hostPort}`);
		expect(env.YOAL_AI_NSFW_CPU_MODEL).toBe('nsfw');

		// Refuses delete while attached
		expect(() => h.core.ai.deleteServer(h.admin, 'nsfw-cpu')).toThrow(/still attached/i);

		// Detach, delete + purge cycle
		h.core.ai.detach(h.admin, projRow, 'nsfw-cpu');
		h.core.ai.deleteServer(h.admin, 'nsfw-cpu', { purge: true });
		expect(h.core.ai.purgesForNode('nod_warm')).toEqual([server.id]);
		h.core.ai.applyPurged('nod_warm', [server.id]);
		expect(h.core.ai.purgesForNode('nod_warm')).toEqual([]);
	});
});
