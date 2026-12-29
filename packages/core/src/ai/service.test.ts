import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AI_SERVERS_CAPABILITY, DEFAULT_FEATURES, OPEN_WEBUI_TEMPLATE_ID, buildAppTemplate, type FunctionManifest } from '@yoal/contracts';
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
		sqlite: opened.sqlite,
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
			tasks: ['chat'],
			engineVersion: 'b13741',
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

		expect(llama.image).toBe('ghcr.io/ggml-org/llama.cpp:server-b13741');
		// All slots share the context; divided by --parallel, a 1,100-token prompt was refused.
		expect(llama.args).toContain('--kv-unified');
		expect(llama.args).not.toContain('--embedding');

		const gguf = (task: 'embed' | 'rerank') =>
			getEngineDriver('llama.cpp').render({
				modelName: 'm',
				modelDir: '/models/m',
				tasks: [task],
				engineVersion: 'b13741',
				device: 'cpu',
				cpus: 4,
				memoryMb: 2048,
				maxConcurrency: 4,
				options: { modelFile: 'm.gguf' },
			}).args;
		expect(gguf('embed').join(' ')).toContain('--embedding --pooling last');
		expect(gguf('rerank')).toContain('--reranking');
		expect(gguf('rerank')).not.toContain('--kv-unified');

		// TEI counts texts: one full batch from each of the four callers must fit.
		const tei = getEngineDriver('tei').render({
			modelName: 'e',
			modelDir: '/models/e',
			tasks: ['embed'],
			engineVersion: '1.9',
			device: 'cpu',
			cpus: 2,
			memoryMb: 512,
			maxConcurrency: 4,
			options: { maxClientBatchSize: 256 },
		}).args;
		expect(tei[tei.indexOf('--max-concurrent-requests') + 1]).toBe('1024');
		expect(tei[tei.indexOf('--max-client-batch-size') + 1]).toBe('256');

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

	test('syncCatalogueModels refreshes an enabled model from the shipped catalogue and bumps desired state', () => {
		const current = h.core.ai.getModel(h.admin, 'nsfw');
		// What an older release enabled: the int8 export onnxruntime's CPU provider cannot load.
		const stale = (json: string) => json.replaceAll('model_uint8.onnx', 'model_int8.onnx');
		const row = h.sqlite
			.query<{ source_json: string; options_json: string; task_manifest_json: string }, []>(
				"SELECT source_json, options_json, task_manifest_json FROM ai_models WHERE catalogue_id = 'falconsai-nsfw-int8'",
			)
			.get()!;
		h.sqlite.run(
			"UPDATE ai_models SET source_json = ?, options_json = ?, task_manifest_json = ?, manifest_hash = ? WHERE catalogue_id = 'falconsai-nsfw-int8'",
			[stale(row.source_json), stale(row.options_json), stale(row.task_manifest_json), 'f'.repeat(64)],
		);
		const before = h.core.projects.stateVersion();

		expect(h.core.ai.syncCatalogueModels()).toBe(1);
		const synced = h.core.ai.getModel(h.admin, 'nsfw');
		expect(synced.manifestHash).toBe(current.manifestHash);
		expect(JSON.stringify(synced.source)).toContain('onnx/model_uint8.onnx');
		expect(synced.licence.acceptedBy).toBe('user_admin');
		expect(h.core.projects.stateVersion()).toBe(before + 1);

		// Already current: nothing to write, no desired-state churn.
		expect(h.core.ai.syncCatalogueModels()).toBe(0);
		expect(h.core.projects.stateVersion()).toBe(before + 1);
	});

	test('syncCatalogueModels leaves a model alone when its licence terms changed', () => {
		h.sqlite.run(
			"UPDATE ai_models SET licence_json = json_set(licence_json, '$.spdx', 'Other'), manifest_hash = ? WHERE catalogue_id = 'falconsai-nsfw-int8'",
			['f'.repeat(64)],
		);
		expect(h.core.ai.syncCatalogueModels()).toBe(0);
		expect(h.core.ai.getModel(h.admin, 'nsfw').manifestHash).toBe('f'.repeat(64));
		// Restore for the tests that follow.
		h.core.ai.enableCatalogueEntry(h.admin, 'falconsai-nsfw-int8');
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
		const project = await h.core.projects.create(h.admin, {
			name: 'Demo App',
			slug: 'demo-app',
			runtime: 'process',
			placement: 'auto',
			productionAccess: 'public',
			previewAccess: 'public',
		});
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

	test('N2 gateway: yoal_ai_ keys, project gateway attachment, default shared yoal/nsfw, ingress-only projection, usage and idle reaper', async () => {
		// Non-ingress node gets NO gateway config (Q3)
		expect(h.core.ai.gateway.desiredForNode('nod_warm', false)).toBeNull();

		// Default shared yoal/nsfw is provisioned stopped (`idle.mode: stop`, AI29 / Q2)
		const shared = h.core.ai.gateway.listSharedModels(h.admin);
		const nsfw = shared.find((s) => s.routeName === 'yoal/nsfw');
		expect(nsfw).toBeDefined();
		expect(nsfw!.idleMode).toBe('stop');
		expect(nsfw!.status).toBe('stopped');
		expect(nsfw!.enabledForOrg).toBe(true);

		// Mint `yoal_ai_` key
		const minted = h.core.ai.gateway.createKey(h.admin, {
			name: 'prod-ai-key',
			models: ['yoal/nsfw'],
			limits: { rpm: 120, dailyTokenBudget: 50_000 },
		});
		expect(minted.key.startsWith('yoal_ai_')).toBe(true);
		expect(minted.accessKey.prefix).toBe('yoal_ai_');

		// Project gateway attachment injects YOAL_AI_URL, YOAL_AI_KEY, OPENAI_BASE_URL, OPENAI_API_KEY
		const proj = h.core.projects.requireRow(h.admin, 'demo-app');
		const attached = h.core.ai.gateway.attachProject(h.admin, proj, { injectOpenaiEnv: true });
		expect(attached.baseUrl).toBe('https://ai.sites.test/v1');
		const gwEnv = h.core.ai.consumerEnv(proj.id, 'nod_warm', 'process');
		expect(gwEnv.YOAL_AI_URL).toBe('https://ai.sites.test/v1');
		expect(gwEnv.YOAL_AI_KEY?.startsWith('yoal_ai_')).toBe(true);
		expect(gwEnv.OPENAI_BASE_URL).toBe('https://ai.sites.test/v1');
		expect(gwEnv.OPENAI_API_KEY).toBe(gwEnv.YOAL_AI_KEY);

		// Ingress node receives full gateway desired state (routes + keys)
		const gwDesired = h.core.ai.gateway.desiredForNode('nod_warm', true);
		expect(gwDesired).not.toBeNull();
		expect(gwDesired!.host).toBe('ai.sites.test');
		expect(gwDesired!.routes.some((r) => r.routeName === 'yoal/nsfw')).toBe(true);
		expect(gwDesired!.keys.some((k) => k.id === minted.accessKey.id)).toBe(true);

		// Wake stopped server -> starting -> ready -> idle reaper stops it again
		const woke = h.core.ai.gateway.wakeServer(nsfw!.serverId);
		expect(woke.status).toBe('starting');
		const nsfwServer = h.core.ai.getServer(h.admin, nsfw!.serverId);
		h.core.ai.applyHeartbeat(nsfwServer.nodeId!, [{ id: nsfw!.serverId, status: 'running' }]);
		expect(h.core.ai.gateway.reapIdleServers(Date.now() + 2_000_000)).toBe(1);
		expect(h.core.ai.gateway.listSharedModels(h.admin).find((s) => s.routeName === 'yoal/nsfw')?.status).toBe('stopped');

		// Usage ingest + query + CSV
		const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
		h.core.ai.gateway.ingestUsage({
			records: [
				{
					hour,
					orgId: 'org_1',
					projectId: proj.id,
					keyId: minted.accessKey.id,
					serverId: nsfw!.serverId,
					route: 'yoal/nsfw',
					task: 'moderate',
					requests: 42,
					errors: 1,
					cacheHits: 0,
					inputTokens: 0,
					outputTokens: 0,
					cachedTokens: 0,
					images: 42,
					pages: 0,
					audioSeconds: 0,
					latencyMsSum: 1680,
					ttftMsSum: 0,
				},
			],
		});
		const usage = h.core.ai.gateway.queryUsage(h.admin);
		expect(usage.totals.requests).toBe(42);
		expect(usage.totals.images).toBe(42);
		expect(h.core.ai.gateway.formatUsageCsv(usage)).toContain('yoal/nsfw,moderate');

		// Revoke removes key from next gateway projection
		h.core.ai.gateway.revokeKey(h.admin, minted.accessKey.id);
		const afterRevoke = h.core.ai.gateway.desiredForNode('nod_warm', true)!;
		expect(afterRevoke.keys.some((k) => k.id === minted.accessKey.id)).toBe(false);
	});

	test('a purged project takes its AI links and keys with it, and its server can be deleted', async () => {
		const create = async (slug: string) => {
			await h.core.projects.create(h.admin, {
				name: slug,
				slug,
				runtime: 'process',
				placement: 'auto',
				productionAccess: 'public',
				previewAccess: 'public',
			});
			return h.core.projects.requireRow(h.admin, slug);
		};
		const proj = await create('gone-app');
		const server = h.core.ai.createServer(h.admin, { name: 'left-behind', model: 'nsfw', memoryMb: 512, project: 'gone-app' });
		h.core.ai.gateway.attachProject(h.admin, proj, { injectOpenaiEnv: true });
		const keyId = h.sqlite
			.query<{ key_id: string }, [string]>('SELECT key_id FROM ai_project_attachments WHERE project_id = ?')
			.get(proj.id)!.key_id;
		const liveKeys = () => h.core.ai.gateway.desiredForNode('nod_warm', true)!.keys.map((k) => k.id);
		expect(liveKeys()).toContain(keyId);

		await h.core.projects.purgeRow(proj);
		expect(liveKeys()).not.toContain(keyId);
		for (const table of ['ai_server_attachments', 'ai_project_attachments', 'ai_servers'])
			expect(h.sqlite.query(`SELECT 1 FROM ${table} WHERE project_id = ?`).all(proj.id)).toEqual([]);

		// A row an older release left behind does not hold the server either.
		h.sqlite.run(
			"INSERT INTO ai_server_attachments (id, server_id, project_id, env_prefix, created_at) VALUES ('old', ?, 'prj_purged', 'X', 0)",
			[server.id],
		);
		h.core.ai.deleteServer(h.admin, 'left-behind', { purge: true });
		h.core.ai.applyPurged(server.nodeId!, [server.id]);
	});

	test('N3 providers, aliases, ingress-only projection and Functions env.AI binding', async () => {
		// Create BYOK Anthropic & OpenAI-compatible provider connections (API key sealed, never returned)
		const anth = h.core.ai.providers.createProvider(h.admin, {
			name: 'anthropic',
			kind: 'anthropic',
			apiKey: 'sk-ant-secret-key-1234',
			models: ['claude-sonnet-4-20250514'],
		});
		expect(anth.id.startsWith('aipc_')).toBe(true);
		expect(anth.baseUrl).toBe('https://api.anthropic.com');
		expect(anth.keyConfigured).toBe(true);
		expect(anth.routePrefix).toBe('org_1/anthropic/');
		expect(JSON.stringify(anth)).not.toContain('sk-ant-secret-key-1234');

		// Non-admin deployer cannot create provider connections
		expect(() =>
			h.core.ai.providers.createProvider(h.deployer, {
				name: 'unauth',
				kind: 'openai-compatible',
				apiKey: 'sk-nope',
			}),
		).toThrow();

		// Create alias with ordered fallback chain & reject self-reference
		expect(() =>
			h.core.ai.providers.createAlias(h.admin, {
				name: 'loop',
				targets: [{ route: 'loop', weight: 1 }],
			}),
		).toThrow(/cannot target itself/i);

		const alias = h.core.ai.providers.createAlias(h.admin, {
			name: 'chat-default',
			targets: [
				{ route: 'org_1/qwen3-4b', weight: 1 },
				{ route: 'org_1/anthropic/claude-sonnet-4-20250514', weight: 1 },
			],
		});
		expect(alias.id.startsWith('aia_')).toBe(true);
		expect(alias.routeName).toBe('org_1/chat-default');

		// Ingress node receives decrypted providers + aliases; non-ingress gets null (Q3 / AI30)
		expect(h.core.ai.gateway.desiredForNode('nod_warm', false)).toBeNull();
		const desired = h.core.ai.gateway.desiredForNode('nod_warm', true)!;
		const projectedAnth = desired.providers.find((p) => p.id === anth.id);
		expect(projectedAnth?.apiKey).toBe('sk-ant-secret-key-1234');
		expect(projectedAnth?.supportsResponses).toBe(false);
		expect(desired.aliases.some((a) => a.name === 'chat-default')).toBe(true);

		// Functions `env.AI` binding resolves for attached project and rejects unattached project
		const proj = h.core.projects.requireRow(h.admin, 'demo-app');
		const binding = h.core.ai.providers.aiBindingForProject(proj.id);
		expect(binding).toEqual({
			type: 'ai',
			name: 'AI',
			baseUrl: 'https://ai.sites.test/v1',
		});

		// A manifest may also declare it itself; the deploy path has to know the type.
		const deployed = () =>
			(
				h.core.functions as unknown as {
					resolveBindings(p: typeof proj, b: FunctionManifest['bindings']): Promise<{ bindings: unknown[] }>;
				}
			).resolveBindings(proj, [{ type: 'ai', name: 'MODELS' }]);
		expect((await deployed()).bindings).toEqual([{ type: 'ai', name: 'MODELS', baseUrl: 'https://ai.sites.test/v1' }]);

		h.core.ai.gateway.detachProject(h.admin, proj);
		expect(() => h.core.ai.providers.aiBindingForProject(proj.id)).toThrow(/not attached/i);
		await expect(deployed()).rejects.toThrow(/yoal ai gateway attach/i);

		// Cleanup provider & alias
		h.core.ai.providers.deleteAlias(h.admin, alias.id);
		h.core.ai.providers.deleteProvider(h.admin, anth.id);
		expect(h.core.ai.providers.listProviders(h.admin)).toEqual([]);
		expect(h.core.ai.providers.listAliases(h.admin)).toEqual([]);
	});

	test('N4 policies (nearest-wins inheritance), async JSONL jobs, and storage-event upload rules with quarantine/staging', async () => {
		// 1. Policies: org default (flag) overridden by key policy (block)
		const minted = h.core.ai.gateway.createKey(h.admin, { name: 'n4-policy-key' });
		const orgPol = h.core.ai.products.createPolicy(h.admin, {
			name: 'org-default',
			scope: 'org',
			moderation: { input: 'flag', model: 'yoal/nsfw', threshold: 0.75 },
			logging: 'metadata',
			maxImages: 6,
		});
		const keyPol = h.core.ai.products.createPolicy(h.admin, {
			name: 'strict-key',
			scope: 'key',
			targetId: minted.accessKey.id,
			moderation: { input: 'block', model: 'yoal/nsfw', threshold: 0.6 },
			logging: 'off',
			maxImages: 4,
		});
		expect(orgPol.id.startsWith('aip_')).toBe(true);
		expect(keyPol.id.startsWith('aip_')).toBe(true);

		const desired = h.core.ai.gateway.desiredForNode('nod_warm', true)!;
		const projectedKey = desired.keys.find((k) => k.id === minted.accessKey.id);
		expect(projectedKey?.policy?.moderation.input).toBe('block');
		expect(projectedKey?.policy?.moderation.threshold).toBe(0.6);
		expect(projectedKey?.policy?.maxImages).toBe(4);

		// 2. Async AI batch job -> JSONL output
		const job = h.core.ai.products.createJob(h.admin, {
			task: 'read',
			model: 'pp-ocrv5',
			inputs: [
				{ url: 'https://files.example/a.pdf', customId: 'doc-a' },
				{ url: 'https://files.example/b.pdf', customId: 'doc-b' },
			],
		});
		expect(job.id.startsWith('aij_')).toBe(true);
		expect(job.status).toBe('queued');

		const completed = await h.core.ai.products.executeJob(job.id, async (item) => {
			if (item.input.customId === 'doc-b') throw new Error('corrupt pdf');
			return { pages: [{ index: 1, text: 'Invoice #42' }], usage: { pages: 1 } };
		});
		expect(completed.status).toBe('completed');
		expect(completed.completedItems).toBe(1);
		expect(completed.failedItems).toBe(1);
		const jsonlLines = completed.resultsJsonl!.split('\n').map((l) => JSON.parse(l) as { custom_id: string; ok: boolean });
		expect(jsonlLines).toHaveLength(2);
		expect(jsonlLines[0]!.ok).toBe(true);
		expect(jsonlLines[1]!.ok).toBe(false);

		// 3. Storage-event AI upload rule: ETag dedupe, sidecar, quarantine (flagged) & staging->approve promotion (clean)
		const now = Date.now();
		h.core.ctx.sqlite.run(
			`INSERT INTO storage_instances (id, org_id, name, engine, version, node_id, host_port, memory_mb, cpus, storage_mb, status, root_access_key, root_secret, created_by, created_at, updated_at)
			 VALUES ('str_test1', 'org_1', 'media-s3', 'rustfs', '1.0', 'nod_warm', 19001, 512, 1, 10240, 'running', 'admin', 'sealed', 'usr_admin', ?, ?)`,
			[now, now],
		);
		const rule = h.core.ai.products.createUploadRule(h.admin, {
			name: 'moderate-staging',
			storage: 'media-s3',
			bucket: 'uploads',
			prefix: 'staging/',
			action: 'moderate',
			model: 'yoal/nsfw',
			quarantinePrefix: 'quarantine/',
			approvePrefix: 'public/',
		});
		expect(rule.id.startsWith('aiur_')).toBe(true);
		expect(h.core.ai.products.watchedBuckets('str_test1').has('uploads')).toBe(true);

		// Sidecar and destination prefixes must be ignored (no infinite loops)
		expect(h.core.ai.products.onStorageObjectCreated('str_test1', 'uploads', 'staging/a.jpg.yoal-ai.json', 'e0')).toEqual([]);
		expect(h.core.ai.products.onStorageObjectCreated('str_test1', 'uploads', 'quarantine/bad.jpg', 'e1')).toEqual([]);

		// Same object + same ETag deduplicates to exactly 1 queued run
		const runIds1 = h.core.ai.products.onStorageObjectCreated('str_test1', 'uploads', 'staging/bad.jpg', 'etag-bad');
		const runIdsDup = h.core.ai.products.onStorageObjectCreated('str_test1', 'uploads', 'staging/bad.jpg', 'etag-bad');
		expect(runIds1).toHaveLength(1);
		expect(runIdsDup).toHaveLength(0);

		const runIdsGood = h.core.ai.products.onStorageObjectCreated('str_test1', 'uploads', 'staging/good.jpg', 'etag-good');
		expect(runIdsGood).toHaveLength(1);

		const moves: Array<[string, string]> = [];
		const sidecars = new Map<string, Record<string, unknown>>();
		const tags = new Map<string, Record<string, string>>();
		const fakeS3 = {
			async getObjectBytes() {
				return { bytes: new Uint8Array([1, 2, 3]), mime: 'image/jpeg' };
			},
			async putObjectJson(_s: string, _b: string, key: string, payload: Record<string, unknown>) {
				sidecars.set(key, payload);
			},
			async tagObject(_s: string, _b: string, key: string, t: Record<string, string>) {
				tags.set(key, t);
			},
			async moveObject(_s: string, _b: string, from: string, to: string) {
				moves.push([from, to]);
			},
		};

		const badRun = await h.core.ai.products.executeUploadRun(runIds1[0]!, fakeS3, async () => ({
			results: [{ flagged: true, categories: { sexual: true } }],
		}));
		expect(badRun.status).toBe('completed');
		expect(badRun.flagged).toBe(true);
		expect(badRun.movedToKey).toBe('quarantine/bad.jpg');
		expect(badRun.sidecarKey).toBe('quarantine/bad.jpg.yoal-ai.json');
		expect(sidecars.has('quarantine/bad.jpg.yoal-ai.json')).toBe(true);
		expect(tags.get('quarantine/bad.jpg')?.['yoal-ai-status']).toBe('flagged');

		const goodRun = await h.core.ai.products.executeUploadRun(runIdsGood[0]!, fakeS3, async () => ({
			results: [{ flagged: false, categories: { sexual: false } }],
		}));
		expect(goodRun.status).toBe('completed');
		expect(goodRun.flagged).toBe(false);
		expect(goodRun.movedToKey).toBe('public/good.jpg');
		expect(goodRun.sidecarKey).toBe('public/good.jpg.yoal-ai.json');
		expect(moves).toEqual([
			['staging/bad.jpg', 'quarantine/bad.jpg'],
			['staging/good.jpg', 'public/good.jpg'],
		]);

		// Cleanup
		h.core.ai.products.deleteUploadRule(h.admin, rule.id);
		h.core.ai.products.deletePolicy(h.admin, keyPol.id);
		h.core.ai.products.deletePolicy(h.admin, orgPol.id);
		h.core.ai.gateway.revokeKey(h.admin, minted.accessKey.id);
	});

	test('N5: org models (org-isolated cache hash), operator shared CPU models, public direct exposure and Open WebUI template', () => {
		// 1. Org model from optional OCI source with org-salted manifestHash (AI6)
		const orgModel = h.core.ai.createOrgModel(h.admin, {
			name: 'custom-embed',
			tasks: ['embed'],
			engine: 'tei',
			format: 'safetensors',
			source: { kind: 'oci', ref: 'ghcr.io/acme/custom-embed@sha256:abc123' },
			profile: { devices: ['cpu'], minMemoryMb: 512 },
			licence: { spdx: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0', commercialUse: 'yes' },
		});
		expect(orgModel.scope).toBe('org');
		expect(orgModel.orgId).toBe('org_1');
		expect(orgModel.manifestHash).not.toBe(
			computeManifestHash({ kind: 'oci', ref: 'ghcr.io/acme/custom-embed@sha256:abc123' }, null),
		);

		// 2. Platform admin deploys another shared CPU model (`yoal/embed-shared`)
		h.core.ai.enableCatalogueEntry(h.admin, 'bge-small-en-v1.5');
		expect(() =>
			h.core.ai.createSharedServer(h.deployer, { name: 'embed-shared', model: 'bge-small-en' }),
		).toThrow();
		const sharedEmbed = h.core.ai.createSharedServer(h.admin, {
			name: 'embed-shared',
			model: 'bge-small-en',
		});
		expect(sharedEmbed.scope).toBe('shared');
		expect(sharedEmbed.idle.mode).toBe('stop');
		expect(sharedEmbed.status).toBe('stopped');

		// Refuses exposing a shared server for direct access (AI9)
		expect(() => h.core.ai.setServerPublicDirect(h.admin, sharedEmbed.id, { public: true })).toThrow(/gateway-only/i);

		// 3. Dedicated server public direct access -> projects into desiredState.aiGateway.directRoutes
		const ded = h.core.ai.createServer(h.admin, { name: 'tei-direct', model: 'bge-small-en' });
		const exposed = h.core.ai.setServerPublicDirect(h.admin, ded.name, { public: true });
		expect(exposed.direct.public).toBe(true);
		expect(exposed.direct.host).toBe(`${ded.id.replace('_', '-')}.sites.test`);

		const desired = h.core.ai.gateway.desiredForNode('nod_warm', true)!;
		const directRoute = desired.directRoutes.find((d) => d.serverId === ded.id);
		expect(directRoute).toBeDefined();
		expect(directRoute!.host).toBe(`${ded.id.replace('_', '-')}.sites.test`);
		expect(directRoute!.nativePaths).toContain('/embed');

		// 4. Open WebUI first-party template
		const plan = buildAppTemplate(OPEN_WEBUI_TEMPLATE_ID, {
			name: 'Team AI Chat',
			gatewayUrl: 'https://ai.sites.test/v1',
			apiKey: 'yoal_ai_secret_test_key_1234',
		});
		expect(plan).not.toBeNull();
		expect(plan!.spec.port).toBe(8080);
		expect(plan!.spec.env.OPENAI_API_BASE_URL).toBe('https://ai.sites.test/v1');
		expect(plan!.spec.env.ANONYMIZED_TELEMETRY).toBe('false');
		expect(plan!.secrets).toEqual([{ name: 'OPENAI_API_KEY', value: 'yoal_ai_secret_test_key_1234' }]);
		expect(JSON.stringify(plan!.manifest)).not.toContain('yoal_ai_secret_test_key_1234');

		// Cleanup
		h.core.ai.deleteServer(h.admin, ded.id);
		h.core.ai.deleteServer(h.admin, sharedEmbed.id);
	});
});

describe('AiService catalogue sync moves first-party engine servers (yoal-tasks 0.3)', () => {
	const h = makeHarness();
	afterAll(() => h.cleanup());

	test('a server pinned to an older yoal-tasks image moves to the catalogue version and re-renders', () => {
		h.addNode('nod_a', 'worker-a', 16_384, true);
		h.core.ai.enableCatalogueEntry(h.admin, 'falconsai-nsfw-int8');
		const server = h.core.ai.createServer(h.admin, { name: 'nsfw-old', model: 'nsfw', memoryMb: 512, cpus: 2 });
		// What an earlier release created.
		h.sqlite.run("UPDATE ai_servers SET engine_version = '0.1' WHERE id = ?", [server.id]);
		const imageOf = () => h.core.ai.desiredForNode('nod_a').find((w) => w.id === server.id)?.image;
		expect(imageOf()).toBe('ghcr.io/kieranholroyd/yoal-tasks:0.1');
		const before = h.core.projects.stateVersion();

		expect(h.core.ai.syncCatalogueModels()).toBe(1);
		expect(imageOf()).toBe('ghcr.io/kieranholroyd/yoal-tasks:0.3');
		expect(h.core.projects.stateVersion()).toBe(before + 1);
		expect(h.core.ai.syncCatalogueModels()).toBe(0);
	});
});

describe('AI alias exact-match cache settings & cache-hit usage ledger (D506)', () => {
	const h = makeHarness();
	afterAll(() => h.cleanup());

	test('aliases default to cache off, persist cache toggle/TTL into desired state, and ledger tracks cacheHits', () => {
		const plain = h.core.ai.providers.createAlias(h.admin, {
			name: 'chat-default-off',
			targets: [{ route: 'yoal/nsfw' }],
		});
		expect(plain.cache).toEqual({ enabled: false, ttlSeconds: 300 });

		const cached = h.core.ai.providers.createAlias(h.admin, {
			name: 'chat-cached',
			targets: [{ route: 'yoal/nsfw' }],
			cache: { enabled: true, ttlSeconds: 600 },
		});
		expect(cached.cache).toEqual({ enabled: true, ttlSeconds: 600 });

		const updated = h.core.ai.providers.updateAlias(h.admin, cached.id, {
			cache: { ttlSeconds: 120 },
		});
		expect(updated.cache).toEqual({ enabled: true, ttlSeconds: 120 });

		const disabled = h.core.ai.providers.updateAlias(h.admin, cached.id, {
			cache: { enabled: false },
		});
		expect(disabled.cache).toEqual({ enabled: false, ttlSeconds: 120 });

		// Invalid TTL rejected
		expect(() =>
			h.core.ai.providers.updateAlias(h.admin, cached.id, {
				cache: { enabled: true, ttlSeconds: 0 },
			}),
		).toThrow();

		const reEnabled = h.core.ai.providers.updateAlias(h.admin, cached.id, {
			cache: { enabled: true, ttlSeconds: 180 },
		});
		const desired = h.core.ai.gateway.desiredForNode('nod_edge', true)!;
		const projected = desired.aliases.find((a) => a.id === reEnabled.id);
		expect(projected?.cache).toEqual({ enabled: true, ttlSeconds: 180 });

		// Usage ledger records cache hits with zero upstream tokens and includes cache_hits in CSV
		const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
		h.core.ai.gateway.ingestUsage({
			records: [
				{
					hour,
					orgId: h.admin.orgId,
					projectId: null,
					keyId: 'ak_cache_test',
					serverId: null,
					route: 'org_1/chat-4b',
					task: 'chat',
					requests: 1,
					errors: 0,
					cacheHits: 0,
					inputTokens: 100,
					outputTokens: 50,
					cachedTokens: 0,
					images: 0,
					pages: 0,
					audioSeconds: 0,
					latencyMsSum: 250,
					ttftMsSum: 80,
				},
				{
					hour,
					orgId: h.admin.orgId,
					projectId: null,
					keyId: 'ak_cache_test',
					serverId: null,
					route: 'org_1/chat-4b',
					task: 'chat',
					requests: 3,
					errors: 0,
					cacheHits: 3,
					inputTokens: 0,
					outputTokens: 0,
					cachedTokens: 0,
					images: 0,
					pages: 0,
					audioSeconds: 0,
					latencyMsSum: 6,
					ttftMsSum: 0,
				},
			],
		});

		const summary = h.core.ai.gateway.queryUsage(h.admin, { keyId: 'ak_cache_test' });
		expect(summary.totals.requests).toBe(4);
		expect(summary.totals.cacheHits).toBe(3);
		expect(summary.totals.inputTokens).toBe(100);
		expect(summary.totals.outputTokens).toBe(50);
		expect(summary.rows[0]!.cacheHits).toBe(3);

		const csv = h.core.ai.gateway.formatUsageCsv(summary);
		expect(csv.split('\n')[0]).toContain('cache_hits');
		expect(csv).toContain(',4,0,3,100,50,');
	});
});

describe('Cross-node AI gateway mTLS service endpoints (docs/AI.md §7.1)', () => {
	const h = makeHarness();
	afterAll(() => h.cleanup());

	test('provisions a loopback endpoint on ingress and an overlay provider on the worker node for remote AI servers', async () => {
		const { createHash } = await import('node:crypto');
		const sha = (s: string) => createHash('sha256').update(s).digest('hex');
		const now = Date.now();
		h.core.ctx.db
			.insert(nodes)
			.values([
				{
					id: 'nod_ingress',
					name: 'edge-1',
					mode: 'edge',
					status: 'online',
					privateAddress: '10.10.10.1',
					publicAddress: '10.10.10.1:8080',
					tokenHash: sha('tok_edge'),
					sliceMemoryMb: 8_192,
					capabilitiesJson: JSON.stringify(['brokers', AI_SERVERS_CAPABILITY]),
					lastHeartbeatAt: now,
					createdAt: now,
					updatedAt: now,
				},
				{
					id: 'nod_worker',
					name: 'worker-1',
					mode: 'worker',
					status: 'online',
					privateAddress: '10.10.10.2',
					publicAddress: '10.10.10.2:8080',
					tokenHash: sha('tok_worker'),
					sliceMemoryMb: 16_384,
					capabilitiesJson: JSON.stringify(['brokers', AI_SERVERS_CAPABILITY]),
					lastHeartbeatAt: now,
					createdAt: now,
					updatedAt: now,
				},
			])
			.run();

		h.core.ai.enableCatalogueEntry(h.admin, 'falconsai-nsfw-int8');
		const server = h.core.ai.createServer(h.admin, {
			name: 'remote-nsfw',
			model: 'nsfw',
			nodeId: 'nod_worker',
			memoryMb: 512,
			cpus: 2,
		});

		const ingressDesired = await h.core.nodes.desiredState('tok_edge');
		const workerDesired = await h.core.nodes.desiredState('tok_worker');

		const ep = ingressDesired.serviceEndpoints.find((e) => e.kind === 'ai' && e.serviceId === server.id);
		expect(ep).toBeDefined();
		expect(ep!.upstream.nodeId).toBe('nod_worker');
		expect(ep!.upstream.address).toBe('10.10.10.2');
		expect(ep!.upstream.port).toBe(server.hostPort!);

		const provider = workerDesired.serviceProviders.find((p) => p.listenPort === server.hostPort);
		expect(provider).toBeDefined();
		expect(provider!.listenAddress).toBe('10.10.10.2');
		expect(provider!.targetPort).toBe(server.hostPort!);

		// The ingress AI gateway dials the local loopback tunnel, never the worker's raw IP.
		const route = ingressDesired.aiGateway!.routes.find((r) => r.serverId === server.id);
		expect(route).toBeDefined();
		expect(route!.copies[0]!.upstreamUrl).toBe(`http://127.0.0.1:${ep!.localPort}`);

		// Deleting the server cleans up the ingress service endpoint and worker overlay provider.
		h.core.ai.deleteServer(h.admin, server.id);
		const afterIngress = await h.core.nodes.desiredState('tok_edge');
		const afterWorker = await h.core.nodes.desiredState('tok_worker');
		expect(afterIngress.serviceEndpoints.find((e) => e.serviceId === server.id)).toBeUndefined();
		expect(afterWorker.serviceProviders.find((p) => p.listenPort === server.hostPort)).toBeUndefined();
	});
});

describe('AI servers that sleep, fail or lose their node (D530-D533)', () => {
	const h = makeHarness();
	afterAll(() => h.cleanup());
	const row = (id: string) =>
		h.sqlite
			.query<
				{ status: string; status_reason: string | null; node_id: string | null; host_port: number; engine: string; engine_version: string; memory_mb: number },
				[string]
			>('SELECT status, status_reason, node_id, host_port, engine, engine_version, memory_mb FROM ai_servers WHERE id = ?')
			.get(id)!;

	test('a heartbeat reason is shown until the server is ready', () => {
		h.addNode('nod_a', 'worker-a');
		h.core.ai.enableCatalogueEntry(h.admin, 'falconsai-nsfw-int8');
		const { id } = h.core.ai.createServer(h.admin, { name: 'mod', model: 'nsfw' });
		h.core.ai.applyHeartbeat('nod_a', [{ id, status: 'starting', reason: 'Downloading the model' }]);
		expect(row(id)).toMatchObject({ status: 'starting', status_reason: 'Downloading the model' });
		h.core.ai.applyHeartbeat('nod_a', [{ id, status: 'failed', reason: 'It ran out of memory' }]);
		expect(h.core.ai.getServer(h.admin, id)).toMatchObject({ status: 'failed', statusReason: 'It ran out of memory' });
		// An agent that sends no reason does not wipe the last one.
		h.core.ai.applyHeartbeat('nod_a', [{ id, status: 'failed' }]);
		expect(row(id).status_reason).toBe('It ran out of memory');
		// An engine between two starts is not a server somebody stopped.
		h.core.ai.applyHeartbeat('nod_a', [{ id, status: 'stopped' }]);
		expect(row(id).status).toBe('starting');
		h.core.ai.applyHeartbeat('nod_a', [{ id, status: 'running' }]);
		expect(row(id)).toMatchObject({ status: 'ready', status_reason: null });
	});

	test('a sleeping server is a standby, ignores late reports, and a failed one goes to sleep too', () => {
		const { id } = h.core.ai.createServer(h.admin, { name: 'naps', model: 'nsfw', idle: { mode: 'stop', afterSeconds: 60 } });
		h.core.ai.applyHeartbeat('nod_a', [{ id, status: 'running' }]);
		expect(h.core.ai.standbyForNode('nod_a')).toEqual([]);
		h.core.ai.gateway.reapIdleServers(Date.now() + 120_000);
		expect(row(id).status).toBe('stopped');
		// The node had not stopped the engine yet when it sent this.
		h.core.ai.applyHeartbeat('nod_a', [{ id, status: 'running' }]);
		expect(row(id).status).toBe('stopped');
		expect(h.core.ai.desiredForNode('nod_a').some((w) => w.id === id)).toBe(false);
		const model = h.core.ai.getModel(h.admin, 'nsfw');
		expect(h.core.ai.standbyForNode('nod_a')).toEqual([
			{
				id,
				image: 'ghcr.io/kieranholroyd/yoal-tasks:0.3',
				manifestHash: model.manifestHash,
				prefetch: true,
				source: model.source,
				taskManifest: expect.objectContaining({ head: 'classify-image' }),
			},
		]);

		expect(h.core.ai.gateway.wakeServer(id)).toMatchObject({ status: 'starting', coldStartTimeoutSeconds: 90 });
		h.core.ai.applyHeartbeat('nod_a', [{ id, status: 'failed', reason: 'No image' }]);
		h.core.ai.gateway.reapIdleServers(Date.now() + 120_000);
		expect(row(id)).toMatchObject({ status: 'stopped', status_reason: 'Its last start failed: No image' });
	});

	test('the built-in moderation server is not downloaded before its first use, and gets the longer wait', () => {
		const { serverId } = h.core.ai.gateway.ensureDefaultSharedNsfw()!;
		const standby = () => h.core.ai.standbyForNode(row(serverId).node_id!).find((s) => s.id === serverId);
		expect(standby()?.prefetch).toBe(false);
		h.core.ai.gateway.wakeServer(serverId);
		h.core.ai.gateway.reapIdleServers(Date.now() + 2_000_000);
		expect(standby()?.prefetch).toBe(true);
		h.sqlite.run("UPDATE ai_servers SET idle_json = json_set(idle_json, '$.coldStartTimeoutSeconds', 30) WHERE id = ?", [serverId]);
		expect(h.core.ai.syncCatalogueModels()).toBe(1);
		expect(h.core.ai.gateway.wakeServer(serverId).coldStartTimeoutSeconds).toBe(90);
	});

	test('an entry that changed engine takes its servers along, and versions that never worked are replaced', () => {
		h.core.ai.enableCatalogueEntry(h.admin, 'qwen3-embedding-0.6b');
		const { id, hostPort } = h.core.ai.createServer(h.admin, { name: 'vectors', model: 'qwen3-embed-0.6b', memoryMb: 1536 });
		// What 0.24.0 created.
		h.sqlite.run("UPDATE ai_models SET engine = 'tei', options_json = '{}' WHERE catalogue_id = 'qwen3-embedding-0.6b'");
		h.sqlite.run("UPDATE ai_servers SET engine = 'tei', engine_version = '1.7', options_json = '{}', memory_mb = 1024 WHERE id = ?", [id]);
		expect(h.core.ai.syncCatalogueModels()).toBe(2);
		expect(row(id)).toMatchObject({ engine: 'llama.cpp', engine_version: 'b13741', memory_mb: 1536, host_port: hostPort! });
		const desired = h.core.ai.desiredForNode(row(id).node_id!).find((w) => w.id === id)!;
		expect(desired.aiServer!.args.join(' ')).toContain('/Qwen3-Embedding-0.6B-Q8_0.gguf');
		expect(desired.aiServer!.args).toContain('--embedding');

		h.sqlite.run("UPDATE ai_servers SET engine_version = 'b5400' WHERE id = ?", [id]);
		expect(h.core.ai.syncCatalogueModels()).toBe(1);
		expect(row(id).engine_version).toBe('b13741');
		expect(h.core.ai.syncCatalogueModels()).toBe(0);
	});

	test('servers of a removed node start on another one, or say why they cannot', () => {
		h.addNode('nod_b', 'worker-b', 4096);
		h.sqlite.run("UPDATE nodes SET status = 'offline' WHERE id = 'nod_a'");
		const { id } = h.core.ai.createServer(h.admin, { name: 'lost', model: 'nsfw' });
		expect(row(id).node_id).toBe('nod_b');
		h.core.ai.applyHeartbeat('nod_b', [{ id, status: 'running' }]);
		expect(h.core.ai.rehomeServers()).toBe(0);

		h.sqlite.run("UPDATE nodes SET status = 'online' WHERE id = 'nod_a'");
		h.core.nodes.remove(h.admin, 'nod_b');
		expect(row(id)).toMatchObject({ node_id: 'nod_a', status: 'pending' });
		const ports = h.core.ai.desiredForNode('nod_a').map((w) => w.port);
		expect(new Set(ports).size).toBe(ports.length);

		h.sqlite.run("DELETE FROM nodes WHERE id = 'nod_a'");
		expect(h.core.ai.rehomeServers()).toBeGreaterThan(0);
		expect(row(id)).toMatchObject({ node_id: null, status: 'failed' });
		expect(row(id).status_reason).toContain('Its node was removed');
		// Nothing new to say on the next pass.
		expect(h.core.ai.rehomeServers()).toBe(0);
		h.addNode('nod_c', 'worker-c');
		h.core.ai.rehomeServers();
		expect(row(id)).toMatchObject({ node_id: 'nod_c', status: 'pending' });

		// A deleted server whose node is gone has nobody to confirm its purge.
		h.core.ai.deleteServer(h.admin, 'lost', { purge: true });
		h.sqlite.run("DELETE FROM nodes WHERE id = 'nod_c'");
		h.core.ai.rehomeServers();
		expect(row(id)).toBeNull();
	});
});
