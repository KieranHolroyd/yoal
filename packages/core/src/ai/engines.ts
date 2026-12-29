import { createHash } from 'node:crypto';
import type {
	AiDeviceKind,
	AiEngineId,
	AiEngineOptions,
	AiEngineProtocol,
	AiModelFormat,
	AiModelSource,
	AiTask,
} from '@yoal/contracts';
import { ValidationError } from '../errors.ts';

/**
 * The inference engine seam (docs/AI.md §4.2, AI3).
 *
 * Adding a new serving engine is one driver object here (plus matching image allowlist in the
 * helper). Engine arguments are constructed exclusively from allowlisted options (AI28) — orgs
 * never pass arbitrary CLI flags, container paths, or `--trust-remote-code`.
 */

export interface EngineRenderContext {
	modelName: string;
	modelDir: string;
	/** What the model is for: llama.cpp serves chat, embeddings or reranking, never two at once. */
	tasks: readonly AiTask[];
	engineVersion: string;
	device: AiDeviceKind;
	cpus: number;
	memoryMb: number;
	maxConcurrency: number;
	maxModelLen?: number;
	options: AiEngineOptions;
}

export interface EngineRenderResult {
	image: string;
	containerPort: number;
	readinessPath: string;
	args: string[];
	env: Record<string, string>;
	shmSizeMb?: number;
}

export interface InferenceEngineDriver {
	readonly id: AiEngineId;
	readonly tasks: readonly AiTask[];
	readonly devices: readonly AiDeviceKind[];
	readonly formats: readonly AiModelFormat[];
	readonly protocol: AiEngineProtocol;
	readonly defaultVersion: string;
	readonly containerPort: number;
	readonly readinessPath: string;
	/** Native paths reachable via direct access (AI20); engine admin routes are never listed. */
	readonly nativePaths: readonly string[];
	/** Engine admin paths kept strictly host/agent-only. */
	readonly deniedAdminPaths: readonly string[];
	readonly metrics?: {
		readonly queueDepth?: string;
		readonly kvUsage?: string;
		readonly tokensIn?: string;
		readonly tokensOut?: string;
	};
	image(version: string, device: AiDeviceKind): string;
	render(ctx: EngineRenderContext): EngineRenderResult;
}

function safeModelFile(file: string | undefined, fallback: string): string {
	const value = (file ?? fallback).trim();
	if (!value || value.includes('..') || value.startsWith('/') || /[\s\0]/.test(value)) {
		throw new ValidationError(`Invalid model file path "${value}".`);
	}
	return value;
}

function threadsFor(ctx: EngineRenderContext): number {
	const requested = ctx.options.cpuThreads ?? Math.max(1, Math.round(ctx.cpus));
	return Math.max(1, Math.min(128, requested));
}

const yoalTasksDriver: InferenceEngineDriver = {
	id: 'yoal-tasks',
	tasks: ['moderate', 'detect', 'read', 'speak'],
	devices: ['cpu', 'nvidia'],
	formats: ['onnx'],
	protocol: 'yoal-tasks',
	defaultVersion: '0.3',
	containerPort: 8000,
	readinessPath: '/healthz',
	nativePaths: ['/healthz', '/metrics', '/tasks/classify-image', '/tasks/detect-image', '/tasks/redact-image', '/tasks/ocr', '/tasks/raster-pdf', '/tasks/speak'],
	deniedAdminPaths: [],
	image(version, _device) {
		return `ghcr.io/kieranholroyd/yoal-tasks:${version}`;
	},
	render(ctx) {
		return {
			image: this.image(ctx.engineVersion, ctx.device),
			containerPort: this.containerPort,
			readinessPath: this.readinessPath,
			args: [],
			env: {
				YOAL_MODEL_DIR: ctx.modelDir,
				YOAL_MODEL_NAME: ctx.modelName,
				YOAL_CPU_THREADS: String(threadsFor(ctx)),
				YOAL_PORT: String(this.containerPort),
				OMP_NUM_THREADS: String(threadsFor(ctx)),
			},
			shmSizeMb: 64,
		};
	},
};

const llamaCppDriver: InferenceEngineDriver = {
	id: 'llama.cpp',
	tasks: ['chat', 'embed', 'rerank'],
	devices: ['cpu', 'nvidia'],
	formats: ['gguf'],
	protocol: 'openai',
	defaultVersion: 'b13741',
	containerPort: 8080,
	readinessPath: '/health',
	nativePaths: ['/health', '/metrics', '/v1/models', '/v1/chat/completions', '/v1/completions', '/v1/embeddings', '/tokenize', '/detokenize', '/embedding', '/rerank', '/v1/rerank'],
	deniedAdminPaths: ['/slots'],
	metrics: {
		tokensIn: 'llamacpp:prompt_tokens_total',
		tokensOut: 'llamacpp:tokens_predicted_total',
	},
	image(version, device) {
		// Always a build tag: the bare `server` tag moves several times a day.
		if (device === 'nvidia') return `ghcr.io/ggml-org/llama.cpp:server-cuda-${version}`;
		return `ghcr.io/ggml-org/llama.cpp:server-${version}`;
	},
	render(ctx) {
		const modelFile = safeModelFile(ctx.options.modelFile, 'model.gguf');
		const ctxSize = ctx.maxModelLen ?? ctx.options.maxModelLen ?? 8192;
		const embed = ctx.tasks.includes('embed');
		const rerank = ctx.tasks.includes('rerank');
		const threads = threadsFor(ctx);
		const args = [
			'--model',
			`${ctx.modelDir}/${modelFile}`,
			'--alias',
			ctx.modelName,
			'--host',
			'0.0.0.0',
			'--port',
			String(this.containerPort),
			'--ctx-size',
			String(ctxSize),
			'--threads',
			String(threads),
			'--parallel',
			String(Math.max(1, Math.min(32, ctx.maxConcurrency))),
			'--metrics',
		];
		if (embed || rerank) {
			// A text has to fit in one physical batch, so this is also the longest text it accepts.
			args.push('--batch-size', '2048', '--ubatch-size', '2048');
			if (rerank) args.push('--reranking');
			else args.push('--embedding', '--pooling', ctx.options.pooling ?? 'last');
		} else {
			// One context shared by all slots. Without it llama.cpp divides `--ctx-size` by
			// `--parallel`, and a server "with 4096 tokens" refuses a prompt of 1,100.
			// `--cache-ram` holds prompts of earlier conversations; its default of 8 GB is more than
			// most of these servers may use in total.
			args.push('--kv-unified', '--cache-ram', '256');
		}
		return {
			image: this.image(ctx.engineVersion, ctx.device),
			containerPort: this.containerPort,
			readinessPath: this.readinessPath,
			args,
			env: {},
			shmSizeMb: 64,
		};
	},
};

const teiDriver: InferenceEngineDriver = {
	id: 'tei',
	tasks: ['embed', 'rerank'],
	devices: ['cpu', 'nvidia'],
	formats: ['safetensors', 'onnx'],
	protocol: 'tei',
	defaultVersion: '1.9',
	containerPort: 8000,
	readinessPath: '/health',
	nativePaths: ['/health', '/metrics', '/info', '/embed', '/embed_all', '/rerank', '/predict', '/tokenize', '/v1/embeddings'],
	deniedAdminPaths: [],
	image(version, device) {
		if (device === 'nvidia') return `ghcr.io/huggingface/text-embeddings-inference:${version}`;
		return `ghcr.io/huggingface/text-embeddings-inference:cpu-${version}`;
	},
	render(ctx) {
		const batch = ctx.options.maxClientBatchSize ?? 256;
		const args = [
			'--model-id',
			ctx.modelDir,
			'--hostname',
			'0.0.0.0',
			'--port',
			String(this.containerPort),
			// Counts texts, not HTTP requests: one call with a full batch takes that many permits.
			'--max-concurrent-requests',
			String(Math.min(4096, batch * Math.max(1, ctx.maxConcurrency))),
			'--max-client-batch-size',
			String(batch),
		];
		return {
			image: this.image(ctx.engineVersion, ctx.device),
			containerPort: this.containerPort,
			readinessPath: this.readinessPath,
			args,
			env: {
				OMP_NUM_THREADS: String(threadsFor(ctx)),
			},
			shmSizeMb: 64,
		};
	},
};

const whisperDriver: InferenceEngineDriver = {
	id: 'whisper',
	tasks: ['transcribe'],
	devices: ['cpu', 'nvidia'],
	formats: ['ctranslate2'],
	protocol: 'openai',
	defaultVersion: '1.2',
	containerPort: 8000,
	readinessPath: '/healthz',
	nativePaths: ['/healthz', '/metrics', '/v1/audio/transcriptions', '/v1/audio/translations'],
	deniedAdminPaths: [],
	image(version, _device) {
		return `ghcr.io/kieranholroyd/yoal-whisper:${version}`;
	},
	render(ctx) {
		return {
			image: this.image(ctx.engineVersion, ctx.device),
			containerPort: this.containerPort,
			readinessPath: this.readinessPath,
			args: [],
			env: {
				YOAL_MODEL_DIR: ctx.modelDir,
				YOAL_MODEL_NAME: ctx.modelName,
				YOAL_COMPUTE_TYPE: ctx.options.computeType ?? 'int8',
				YOAL_CPU_THREADS: String(threadsFor(ctx)),
				YOAL_PORT: String(this.containerPort),
			},
			shmSizeMb: 64,
		};
	},
};

const vllmDriver: InferenceEngineDriver = {
	id: 'vllm',
	tasks: ['chat', 'embed', 'rerank', 'transcribe', 'read', 'moderate'],
	devices: ['nvidia', 'amd', 'cpu'],
	formats: ['safetensors'],
	protocol: 'openai',
	defaultVersion: 'v0.8.5',
	containerPort: 8000,
	readinessPath: '/health',
	nativePaths: [
		'/health',
		'/metrics',
		'/v1/models',
		'/v1/chat/completions',
		'/v1/completions',
		'/v1/responses',
		'/v1/embeddings',
		'/v1/rerank',
		'/tokenize',
		'/detokenize',
		'/pooling',
		'/score',
	],
	deniedAdminPaths: [
		'/sleep',
		'/wake_up',
		'/is_sleeping',
		'/v1/load_lora_adapter',
		'/v1/unload_lora_adapter',
		'/collective_rpc',
		'/reset_prefix_cache',
	],
	metrics: {
		queueDepth: 'vllm:num_requests_waiting',
		kvUsage: 'vllm:kv_cache_usage_perc',
		tokensIn: 'vllm:prompt_tokens_total',
		tokensOut: 'vllm:generation_tokens_total',
	},
	image(version, device) {
		if (device === 'cpu') return `public.ecr.aws/q9t5s3a7/vllm-cpu-release-repo:${version}`;
		return `docker.io/vllm/vllm-openai:${version}`;
	},
	render(ctx) {
		const args = [
			'--model',
			ctx.modelDir,
			'--served-model-name',
			ctx.modelName,
			'--host',
			'0.0.0.0',
			'--port',
			String(this.containerPort),
			'--max-num-seqs',
			String(Math.max(1, Math.min(256, ctx.maxConcurrency))),
		];
		const maxLen = ctx.maxModelLen ?? ctx.options.maxModelLen;
		if (maxLen) args.push('--max-model-len', String(maxLen));
		if (ctx.options.dtype) args.push('--dtype', ctx.options.dtype);
		if (ctx.options.quantization) args.push('--quantization', ctx.options.quantization);
		if (ctx.options.enablePrefixCaching) args.push('--enable-prefix-caching');
		return {
			image: this.image(ctx.engineVersion, ctx.device),
			containerPort: this.containerPort,
			readinessPath: this.readinessPath,
			args,
			env: {
				VLLM_NO_USAGE_STATS: '1',
			},
			shmSizeMb: 2048,
		};
	},
};

const customDriver: InferenceEngineDriver = {
	id: 'custom',
	tasks: ['chat', 'embed', 'rerank', 'transcribe', 'speak', 'read', 'moderate', 'detect'],
	devices: ['cpu', 'nvidia', 'amd', 'intel'],
	formats: ['safetensors', 'gguf', 'onnx', 'ctranslate2'],
	protocol: 'openai',
	defaultVersion: 'latest',
	containerPort: 8000,
	readinessPath: '/health',
	nativePaths: ['/health', '/v1/*'],
	deniedAdminPaths: [],
	image(version) {
		return version;
	},
	render(ctx) {
		throw new ValidationError(
			`Custom engine images (${ctx.engineVersion}) ship in phase N5; use one of the built-in engines for now.`,
		);
	},
};

const yoalTasksDoclingDriver: InferenceEngineDriver = {
	id: 'yoal-tasks-docling',
	tasks: ['read'],
	devices: ['cpu', 'nvidia'],
	formats: ['safetensors', 'onnx'],
	protocol: 'yoal-tasks',
	defaultVersion: '0.1',
	containerPort: 8000,
	readinessPath: '/healthz',
	nativePaths: ['/healthz', '/metrics', '/tasks/ocr'],
	deniedAdminPaths: [],
	image(version, _device) {
		return `ghcr.io/kieranholroyd/yoal-tasks-docling:${version}`;
	},
	render(ctx) {
		return {
			image: this.image(ctx.engineVersion, ctx.device),
			containerPort: this.containerPort,
			readinessPath: this.readinessPath,
			args: [],
			env: {
				YOAL_MODEL_DIR: ctx.modelDir,
				YOAL_MODEL_NAME: ctx.modelName,
				YOAL_CPU_THREADS: String(threadsFor(ctx)),
				YOAL_PORT: String(this.containerPort),
				OMP_NUM_THREADS: String(threadsFor(ctx)),
				HF_HUB_OFFLINE: '1',
				TRANSFORMERS_OFFLINE: '1',
			},
			shmSizeMb: 256,
		};
	},
};

export const aiEngineDrivers: Record<AiEngineId, InferenceEngineDriver> = {
	'yoal-tasks': yoalTasksDriver,
	'yoal-tasks-docling': yoalTasksDoclingDriver,
	'llama.cpp': llamaCppDriver,
	tei: teiDriver,
	whisper: whisperDriver,
	vllm: vllmDriver,
	custom: customDriver,
};

export function getEngineDriver(id: AiEngineId): InferenceEngineDriver {
	return aiEngineDrivers[id];
}

/**
 * Deterministic 64-hex content-addressed cache key for a model's weights + optional task manifest.
 * Two models pointing at identical pinned source files share the same `/var/lib/yoal/models/<hash>`.
 */
export function computeManifestHash(
	source: AiModelSource,
	taskManifest?: Record<string, unknown> | null,
): string {
	const canonical = JSON.stringify({ source, taskManifest: taskManifest ?? null });
	return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Validate that a model's source files respect the format allowlist (AI4): no pickled `.bin`/`.pt`
 * weights except CTranslate2 `model.bin` when `format === 'ctranslate2'`.
 */
export function assertSafeModelFiles(format: AiModelFormat, source: AiModelSource): void {
	if (source.kind === 'oci') return;
	for (const file of source.files) {
		const lower = file.path.toLowerCase();
		if (lower.endsWith('.pt') || lower.endsWith('.pth') || lower.endsWith('.pkl') || lower.endsWith('.pickle')) {
			throw new ValidationError(
				`Refusing pickled weight file "${file.path}". Only safetensors, gguf, onnx and ctranslate2 are allowed (AI4).`,
			);
		}
		if (lower.endsWith('.bin')) {
			const allowedCtranslate2 = format === 'ctranslate2' && (lower === 'model.bin' || lower.endsWith('/model.bin'));
			const allowedVoices = format === 'onnx' && lower.includes('voices');
			if (!allowedCtranslate2 && !allowedVoices) {
				throw new ValidationError(
					`Refusing binary weight file "${file.path}" for format "${format}". Pickled .bin weights are not allowed (AI4).`,
				);
			}
		}
	}
}
