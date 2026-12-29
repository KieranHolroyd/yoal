import * as z from 'zod';

/**
 * AI model servers, catalogue models and private direct-access attachments (docs/AI.md).
 *
 * Phase N1 builds the model catalogue, engine seam, agent weight cache, CPU model servers
 * (no egress, read-only weights) and private direct-access attachments. Gateway routes (N2),
 * BYOK provider connections (N3) and GPU serving (N6) build on the same schemas.
 */

export const AI_MODEL_ID_PREFIX = 'aim_';
export const AI_SERVER_ID_PREFIX = 'ais_';
export const AI_SERVERS_CAPABILITY = 'ai-servers';

/** Loopback port range allocated per node for AI model servers (distinct from DB/storage/broker). */
export const AI_SERVER_PORT_MIN = 14800;
export const AI_SERVER_PORT_MAX = 14999;

/**
 * Revision of the AI server Quadlet template (`renderAiServerUnit` in apps/helper). The agent puts
 * it in the workload fingerprint, so a release that changes the template re-applies every running
 * AI server once and the new unit takes effect on its own, instead of waiting for the next deploy
 * of each server. Bump it with every template change, here and in the helper's copy in
 * apps/helper/src/units.ts; the helper's unit test pins the rendered output to that number.
 *
 * 1: initial template. 2: `RunInit=true` and a 30 s stop timeout (broke every start: no
 * `catatonit` on the host). 3: no init; SIGINT stop for the Python images, 30 s stop timeout.
 * 4: move off `Internal=true` (`yoal-ai-internal`, which broke Netavark `PublishPort`) onto
 * `yoal-ai` (`yoal-ai0`, DNS disabled + nftables egress drop).
 */
export const AI_SERVER_UNIT_REVISION = 4;

export const aiTasks = [
	'chat',
	'embed',
	'rerank',
	'transcribe',
	'speak',
	'read',
	'moderate',
	'detect',
] as const;
export type AiTask = (typeof aiTasks)[number];

export const aiEngines = ['vllm', 'llama.cpp', 'tei', 'yoal-tasks', 'yoal-tasks-docling', 'whisper', 'custom'] as const;
export type AiEngineId = (typeof aiEngines)[number];

export const aiFormats = ['safetensors', 'gguf', 'onnx', 'ctranslate2'] as const;
export type AiModelFormat = (typeof aiFormats)[number];

export const aiDeviceKinds = ['cpu', 'nvidia', 'amd', 'intel'] as const;
export type AiDeviceKind = (typeof aiDeviceKinds)[number];

export const aiProtocols = ['openai', 'tei', 'yoal-tasks'] as const;
export type AiEngineProtocol = (typeof aiProtocols)[number];

export const aiModelScopes = ['platform', 'org'] as const;
export type AiModelScope = (typeof aiModelScopes)[number];

export const aiModelStatuses = ['draft', 'ready', 'deprecated', 'blocked'] as const;
export type AiModelStatus = (typeof aiModelStatuses)[number];

export const aiServerScopes = ['dedicated', 'shared'] as const;
export type AiServerScope = (typeof aiServerScopes)[number];

export const aiServerStatuses = [
	'pending',
	'pulling',
	'starting',
	'ready',
	'sleeping',
	'stopped',
	'failed',
	'deleting',
] as const;
export type AiServerStatus = (typeof aiServerStatuses)[number];

export const aiIdleModes = ['always', 'stop', 'sleep'] as const;
export type AiIdleMode = (typeof aiIdleModes)[number];

export const aiModelNameSchema = z
	.string()
	.trim()
	.min(2)
	.max(80)
	.regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/, 'Model names use lowercase letters, digits, dots and hyphens');

export const aiServerNameSchema = z
	.string()
	.trim()
	.min(2)
	.max(63)
	.regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, 'Server names use lowercase letters, digits and hyphens');

export const aiEnvPrefixSchema = z
	.string()
	.trim()
	.min(2)
	.max(40)
	.regex(/^[A-Z][A-Z0-9_]*$/, 'Environment prefix must be UPPER_SNAKE_CASE');

export const aiModelFileSchema = z.object({
	path: z.string().min(1).max(512).refine((p) => !p.includes('..') && !p.startsWith('/'), 'Invalid relative file path'),
	/** Optional SHA-256 hex digest (64 chars). Verified by the agent before marking cache complete. */
	sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
	bytes: z.number().int().nonnegative(),
	/** Optional direct HTTPS download URL when the file does not come from HF `repo/resolve/revision/path`. */
	url: z.string().url().max(2048).optional(),
});
export type AiModelFile = z.infer<typeof aiModelFileSchema>;

export const aiModelSourceSchema = z.discriminatedUnion('kind', [
	z.object({
		kind: z.literal('hf'),
		repo: z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/, 'Hugging Face repo must be owner/name'),
		revision: z.string().regex(/^[a-f0-9]{40}$/, 'Revision must be a 40-char commit SHA'),
		files: z.array(aiModelFileSchema).min(1).max(256),
	}),
	z.object({
		kind: z.literal('url'),
		files: z.array(aiModelFileSchema.extend({ url: z.string().url().max(2048) })).min(1).max(64),
	}),
	z.object({
		kind: z.literal('oci'),
		ref: z.string().min(1).max(512),
	}),
	z.object({
		kind: z.literal('storage'),
		storage: z.string().min(1).max(80),
		bucket: z.string().min(1).max(80),
		prefix: z.string().max(512).default(''),
		files: z.array(aiModelFileSchema).min(1).max(256),
	}),
]);
export type AiModelSource = z.infer<typeof aiModelSourceSchema>;

export const aiModelProfileSchema = z.object({
	devices: z.array(z.enum(aiDeviceKinds)).min(1),
	minMemoryMb: z.number().int().min(128).max(1_048_576),
	recommendedMemoryMb: z.number().int().min(128).max(1_048_576).optional(),
	recommendedGpu: z.string().max(120).optional(),
	contextLength: z.number().int().positive().max(2_000_000).optional(),
	quantization: z.string().max(64).optional(),
	cpuThreadsHint: z.number().int().min(1).max(256).optional(),
});
export type AiModelProfile = z.infer<typeof aiModelProfileSchema>;

export const aiModelLicenceSchema = z.object({
	spdx: z.string().min(1).max(64).optional(),
	custom: z.string().min(1).max(120).optional(),
	url: z.string().url().max(1024),
	commercialUse: z.enum(['yes', 'no', 'conditional']),
	conditions: z.array(z.string().max(300)).max(20).default([]),
	attribution: z.string().max(300).optional(),
	gated: z.boolean().default(false),
	acceptedBy: z.string().max(120).optional(),
	acceptedAt: z.number().int().optional(),
});
export type AiModelLicence = z.infer<typeof aiModelLicenceSchema>;

/** Allowlisted engine options (AI28). Never arbitrary CLI flags or paths. */
export const aiEngineOptionsSchema = z
	.object({
		maxModelLen: z.number().int().min(128).max(1_000_000).optional(),
		maxConcurrency: z.number().int().min(1).max(256).optional(),
		cpuThreads: z.number().int().min(1).max(128).optional(),
		quantization: z.string().max(64).optional(),
		dtype: z.enum(['auto', 'float16', 'bfloat16', 'float32', 'int8']).optional(),
		enablePrefixCaching: z.boolean().optional(),
		taskHead: z.enum(['classify-image', 'detect-image', 'ocr', 'speak']).optional(),
		modelFile: z.string().min(1).max(256).optional(),
		voicesFile: z.string().min(1).max(256).optional(),
		ocrLanguage: z.string().min(2).max(32).optional(),
		computeType: z.enum(['int8', 'float16', 'float32']).optional(),
		maxClientBatchSize: z.number().int().min(1).max(256).optional(),
		/** How llama.cpp turns token vectors into one text vector; the model's card says which. */
		pooling: z.enum(['mean', 'cls', 'last']).optional(),
	})
	.default({});
export type AiEngineOptions = z.infer<typeof aiEngineOptionsSchema>;

export const aiServerDeviceSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('cpu') }),
	z.object({
		kind: z.literal('gpu'),
		count: z.number().int().min(1).max(8).default(1),
		vendor: z.enum(['nvidia', 'amd', 'intel']).optional(),
		model: z.string().max(120).optional(),
		minMemoryMb: z.number().int().positive().optional(),
	}),
]);
export type AiServerDevice = z.infer<typeof aiServerDeviceSchema>;

/**
 * How long a request waits for a sleeping server. A wake-up is a container start plus loading the
 * weights (seconds for a classifier, up to a minute for a large chat model), and a proxy such as
 * Cloudflare gives up on a silent request after 100 seconds.
 */
export const AI_COLD_START_SECONDS = 90;

export const aiServerIdleSchema = z.object({
	mode: z.enum(aiIdleModes).default('always'),
	afterSeconds: z.number().int().min(60).max(86_400).default(900),
	coldStartTimeoutSeconds: z.number().int().min(10).max(600).default(AI_COLD_START_SECONDS),
});
export type AiServerIdle = z.infer<typeof aiServerIdleSchema>;

export const aiServerLimitsSchema = z.object({
	maxConcurrency: z.number().int().min(1).max(256).default(4),
	maxModelLen: z.number().int().min(128).max(1_000_000).optional(),
	maxBatchTokens: z.number().int().min(128).max(1_000_000).optional(),
});
export type AiServerLimits = z.infer<typeof aiServerLimitsSchema>;

export const aiServerDirectSchema = z.object({
	private: z.boolean().default(true),
	public: z.boolean().default(false),
	host: z.string().max(253).optional(),
});
export type AiServerDirect = z.infer<typeof aiServerDirectSchema>;

// ---------------------------------------------------------------------------
// Desired-state & heartbeat payloads (agent <-> control plane <-> helper)
// ---------------------------------------------------------------------------

/** Desired-state specification embedded in `WorkloadDesired.aiServer` for `ais_*` workloads. */
export const workloadAiServerSchema = z.object({
	engine: z.enum(aiEngines),
	engineVersion: z.string().min(1).max(64),
	modelName: z.string().min(1).max(80),
	/** 64-hex SHA-256 digest of the model's canonical manifest; maps to `/var/lib/yoal/models/<hash>`. */
	manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
	containerPort: z.number().int().min(1).max(65535),
	readinessPath: z.string().startsWith('/').max(128),
	/** Pre-rendered allowlisted argv from the engine driver (helper validates against engine rules). */
	args: z.array(z.string().max(512)).max(64).default([]),
	/** Additional non-secret engine environment variables (offline flags are always injected by helper). */
	engineEnv: z.record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), z.string().max(512)).default({}),
	/** Optional `/dev/shm` size in MiB (needed for vLLM tensor parallelism; default 64 MiB). */
	shmSizeMb: z.number().int().min(16).max(65536).optional(),
	/** Weight source for the agent's model cache (stripped before forwarding to the helper). */
	source: aiModelSourceSchema.optional(),
	/** Optional synthetic manifest written into the model dir by the agent (`yoal-task.json`). */
	taskManifest: z.record(z.string(), z.unknown()).optional(),
});
export type WorkloadAiServer = z.infer<typeof workloadAiServerSchema>;

/**
 * An AI server that is scaled to zero on this node. It has no unit while it sleeps, so this is how
 * the node knows to keep its engine image and weights, and what to download ahead of a wake-up.
 */
export const aiStandbySchema = z.object({
	id: z.string().min(1).max(64),
	image: z.string().min(1).max(300),
	manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
	/** Download the weights now. False for a server nobody has used yet. */
	prefetch: z.boolean(),
	source: aiModelSourceSchema.optional(),
	taskManifest: z.record(z.string(), z.unknown()).optional(),
});
export type AiStandby = z.infer<typeof aiStandbySchema>;

/** One cached model revision reported by an agent in `Heartbeat.aiModelCache`. */
export const aiModelCacheEntrySchema = z.object({
	manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
	bytes: z.number().int().nonnegative(),
	lastUsedAt: z.number().int().nonnegative(),
});
export type AiModelCacheEntry = z.infer<typeof aiModelCacheEntrySchema>;

// ---------------------------------------------------------------------------
// REST API schemas & views
// ---------------------------------------------------------------------------

export const aiCatalogueEnableSchema = z.object({
	/** Must list every condition from a conditional licence when `commercialUse === 'conditional'`. */
	acceptedConditions: z.array(z.string().max(300)).max(20).default([]),
});
export type AiCatalogueEnableInput = z.input<typeof aiCatalogueEnableSchema>;

export const aiModelCreateSchema = z.object({
	name: aiModelNameSchema,
	tasks: z.array(z.enum(aiTasks)).min(1).max(aiTasks.length),
	engine: z.enum(aiEngines),
	source: aiModelSourceSchema,
	format: z.enum(aiFormats),
	bytes: z.number().int().nonnegative().optional(),
	profile: aiModelProfileSchema,
	options: aiEngineOptionsSchema.optional(),
	taskManifest: z.record(z.string(), z.unknown()).optional(),
	licence: aiModelLicenceSchema,
});
export type AiModelCreateInput = z.input<typeof aiModelCreateSchema>;

/** Platform admin deploys an enabled platform model as a shared CPU server (`yoal/<name>`, N5). */
export const aiSharedServerCreateSchema = z.object({
	name: aiServerNameSchema,
	model: z.string().trim().min(1).max(120),
	memoryMb: z.number().int().min(256).max(262_144).optional(),
	cpus: z.number().min(0.25).max(64).optional(),
	idle: aiServerIdleSchema.partial().optional(),
	limits: aiServerLimitsSchema.partial().optional(),
	nodeId: z.string().max(80).optional(),
});
export type AiSharedServerCreateInput = z.input<typeof aiSharedServerCreateSchema>;

/**
 * A dedicated server's own public host: `ais-<id>.<contentDomain>` (D535). One label under the content
 * domain, because its wildcard certificate, and Cloudflare's, cover no deeper name; and with a hyphen,
 * because an underscore is not valid in a certificate's host name.
 */
export function aiDirectHost(serverId: string, contentDomain: string): string {
	return `${serverId.replaceAll('_', '-')}.${contentDomain}`;
}

/** Toggle public direct access on a dedicated server (`aiDirectHost`, AI19–AI20). */
export const aiServerExposeSchema = z.object({
	public: z.boolean(),
});
export type AiServerExposeInput = z.input<typeof aiServerExposeSchema>;

export const aiServerCreateSchema = z.object({
	name: aiServerNameSchema,
	/** Model name (platform or org) or model id (`aim_...`). */
	model: z.string().trim().min(1).max(120),
	project: z.string().trim().min(1).max(80).optional(),
	envPrefix: aiEnvPrefixSchema.optional(),
	memoryMb: z.number().int().min(256).max(262_144).optional(),
	cpus: z.number().min(0.25).max(64).optional(),
	device: aiServerDeviceSchema.optional(),
	idle: aiServerIdleSchema.partial().optional(),
	limits: aiServerLimitsSchema.partial().optional(),
	options: aiEngineOptionsSchema.optional(),
	nodeId: z.string().max(80).optional(),
});
export type AiServerCreateInput = z.input<typeof aiServerCreateSchema>;

export const aiServerUpdateSchema = z.object({
	memoryMb: z.number().int().min(256).max(262_144).optional(),
	cpus: z.number().min(0.25).max(64).optional(),
	idle: aiServerIdleSchema.partial().optional(),
	limits: aiServerLimitsSchema.partial().optional(),
	direct: z.object({ private: z.boolean().optional() }).optional(),
});
export type AiServerUpdateInput = z.input<typeof aiServerUpdateSchema>;

export const aiServerAttachSchema = z.object({
	server: aiServerNameSchema,
	envPrefix: aiEnvPrefixSchema.optional(),
});
export type AiServerAttachInput = z.input<typeof aiServerAttachSchema>;

export interface AiCatalogueEntry {
	readonly id: string;
	readonly name: string;
	readonly displayName: string;
	readonly description: string;
	readonly tasks: readonly AiTask[];
	readonly engine: AiEngineId;
	readonly engineVersion: string;
	readonly format: AiModelFormat;
	readonly source: AiModelSource;
	readonly bytes: number;
	readonly profile: AiModelProfile;
	readonly options: AiEngineOptions;
	readonly licence: AiModelLicence;
	readonly taskManifest?: Record<string, unknown>;
	/** Enabled by default on install (AI29: `yoal/nsfw`). */
	readonly defaultShared?: boolean;
	/** Benchmark note from N0 spikes. */
	readonly benchmarkNote?: string;
}

export interface AiCatalogueEntryView extends AiCatalogueEntry {
	enabled: boolean;
	modelId: string | null;
	enabledAt: number | null;
	acceptedBy: string | null;
}

export interface AiModelView {
	id: string;
	catalogueId: string | null;
	scope: AiModelScope;
	orgId: string | null;
	name: string;
	tasks: AiTask[];
	engine: AiEngineId;
	source: AiModelSource;
	format: AiModelFormat;
	bytes: number;
	manifestHash: string;
	profile: AiModelProfile;
	options: AiEngineOptions;
	licence: AiModelLicence;
	status: AiModelStatus;
	createdBy: string | null;
	createdAt: number;
}

export interface AiServerAttachmentView {
	projectId: string;
	projectSlug: string;
	envPrefix: string;
	createdAt: number;
}

export interface AiServerView {
	id: string;
	scope: AiServerScope;
	orgId: string | null;
	projectId: string | null;
	name: string;
	modelId: string;
	modelName: string;
	tasks: AiTask[];
	engine: AiEngineId;
	engineVersion: string;
	protocol: AiEngineProtocol;
	nodeId: string | null;
	hostPort: number | null;
	memoryMb: number;
	cpus: number;
	device: AiServerDevice;
	copies: number;
	idle: AiServerIdle;
	limits: AiServerLimits;
	direct: AiServerDirect;
	status: AiServerStatus;
	statusReason: string | null;
	attachments: AiServerAttachmentView[];
	createdAt: number;
	deletedAt: number | null;
}

// ---------------------------------------------------------------------------
// Naming & connection helpers (shared between core, agent, helper, UI, CLI)
// ---------------------------------------------------------------------------

/** Short container network alias for an AI server (`ais-<12 hex>`). */
export function aiServerAlias(id: string): string {
	const raw = id.startsWith(AI_SERVER_ID_PREFIX) ? id.slice(AI_SERVER_ID_PREFIX.length) : id;
	return `ais-${raw.slice(0, 12)}`;
}

/** Default env var prefix derived from the server name (`nsfw-1` -> `YOAL_AI_NSFW_1`). */
export function defaultAiEnvPrefix(serverName: string): string {
	const normalized = serverName
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '');
	return `YOAL_AI_${normalized || 'SERVER'}`.slice(0, 40);
}

/** Environment variable names injected when attaching an AI server to a project. */
export function aiServerEnvNames(prefix: string): {
	url: string;
	host: string;
	port: string;
	model: string;
} {
	return {
		url: `${prefix}_URL`,
		host: `${prefix}_HOST`,
		port: `${prefix}_PORT`,
		model: `${prefix}_MODEL`,
	};
}

/** Private direct-access HTTP base URL for an attached workload. */
export function aiServerDirectUrl(host: string, port: number): string {
	return `http://${host}:${port}`;
}

export function isAiServerId(id: string): boolean {
	return id.startsWith(AI_SERVER_ID_PREFIX);
}
