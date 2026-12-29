import * as z from 'zod';

/**
 * AI Reading & Moderation Products contracts (docs/AI.md Phase N4):
 *  - Policies (`aip_`, AI17): moderation.input / moderation.output (`off`|`flag`|`block`), logging, size caps
 *  - Async AI Jobs (`aij_`, AI23): batch OCR/moderation/detection over bucket objects or URLs → JSONL
 *  - Storage-Event AI Upload Rules (`aiur_`, AI24): sidecar, tags, quarantine or staging→approve promotion
 */

export const AI_POLICY_ID_PREFIX = 'aip_';
export const AI_JOB_ID_PREFIX = 'aij_';
export const AI_UPLOAD_RULE_ID_PREFIX = 'aiur_';
export const AI_UPLOAD_RUN_ID_PREFIX = 'aiurn_';

// ---------------------------------------------------------------------------
// Policies (AI17)
// ---------------------------------------------------------------------------

export const aiPolicyScopes = ['org', 'project', 'key'] as const;
export type AiPolicyScope = (typeof aiPolicyScopes)[number];

export const aiModerationActions = ['off', 'flag', 'block'] as const;
export type AiModerationAction = (typeof aiModerationActions)[number];

export const aiLoggingModes = ['off', 'metadata', 'full'] as const;
export type AiLoggingMode = (typeof aiLoggingModes)[number];

export const aiPolicyModerationSchema = z.object({
	input: z.enum(aiModerationActions).default('off'),
	output: z.enum(aiModerationActions).default('off'),
	/** Moderation model route (local, shared `yoal/nsfw`, or BYOK provider). */
	model: z.string().trim().min(1).max(160).default('yoal/nsfw'),
	/** Score cutoff above which content is flagged or blocked. */
	threshold: z.number().min(0.01).max(0.99).default(0.7),
});
export type AiPolicyModeration = z.infer<typeof aiPolicyModerationSchema>;

export const aiPolicyCreateSchema = z.object({
	name: z.string().trim().min(1).max(80),
	scope: z.enum(aiPolicyScopes).default('org'),
	/** Required for `project` or `key` scopes; null/omitted for `org` scope. */
	targetId: z.string().trim().min(1).max(100).nullable().optional(),
	moderation: aiPolicyModerationSchema.partial().optional(),
	logging: z.enum(aiLoggingModes).default('off'),
	maxRequestBytes: z.number().int().min(1024).max(50 * 1024 * 1024).default(20 * 1024 * 1024),
	maxImages: z.number().int().min(1).max(50).default(10),
	maxPdfPages: z.number().int().min(1).max(200).default(50),
});
export type AiPolicyCreateInput = z.input<typeof aiPolicyCreateSchema>;

export const aiPolicyUpdateSchema = z.object({
	name: z.string().trim().min(1).max(80).optional(),
	moderation: aiPolicyModerationSchema.partial().optional(),
	logging: z.enum(aiLoggingModes).optional(),
	maxRequestBytes: z.number().int().min(1024).max(50 * 1024 * 1024).optional(),
	maxImages: z.number().int().min(1).max(50).optional(),
	maxPdfPages: z.number().int().min(1).max(200).optional(),
});
export type AiPolicyUpdateInput = z.input<typeof aiPolicyUpdateSchema>;

export interface AiPolicyView {
	id: string;
	orgId: string;
	name: string;
	scope: AiPolicyScope;
	targetId: string | null;
	moderation: AiPolicyModeration;
	logging: AiLoggingMode;
	maxRequestBytes: number;
	maxImages: number;
	maxPdfPages: number;
	createdAt: number;
	updatedAt: number;
}

/** Resolved effective policy attached to each key in `desiredState.aiGateway` (key → project → org). */
export const aiGatewayPolicySchema = z.object({
	moderation: aiPolicyModerationSchema.default({
		input: 'off',
		output: 'off',
		model: 'yoal/nsfw',
		threshold: 0.7,
	}),
	logging: z.enum(aiLoggingModes).default('off'),
	maxImages: z.number().int().min(1).max(50).default(10),
	maxPdfPages: z.number().int().min(1).max(200).default(50),
});
export type AiGatewayPolicy = z.infer<typeof aiGatewayPolicySchema>;

// ---------------------------------------------------------------------------
// Async AI Jobs (`/v1/jobs`, `aij_`, AI23)
// ---------------------------------------------------------------------------

export const aiJobTasks = ['moderate', 'read', 'detect', 'transcribe'] as const;
export type AiJobTask = (typeof aiJobTasks)[number];

export const aiJobStatuses = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
export type AiJobStatus = (typeof aiJobStatuses)[number];

export const aiJobInputItemSchema = z
	.object({
		/** Bucket object URI: `yoal://<storage>/<bucket>/<key>`. */
		object: z.string().trim().min(7).max(1024).optional(),
		/** External HTTPS URL (checked against SSRF egress guard). */
		url: z.string().trim().url().max(1024).optional(),
		/** Base64 inline payload (for small test inputs). */
		data: z.string().max(15 * 1024 * 1024).optional(),
		mime: z.string().max(120).optional(),
		/** Optional caller correlation id echoed into the JSONL result line. */
		customId: z.string().max(120).optional(),
	})
	.refine((v) => Boolean(v.object || v.url || v.data), 'Each job input must provide `object`, `url` or `data`.');
export type AiJobInputItem = z.infer<typeof aiJobInputItemSchema>;

export const aiJobCreateSchema = z.object({
	task: z.enum(aiJobTasks),
	model: z.string().trim().min(1).max(160),
	projectId: z.string().max(100).nullable().optional(),
	inputs: z.array(aiJobInputItemSchema).min(1).max(1000),
	/** Optional destination prefix (`yoal://<storage>/<bucket>/<prefix>`) for JSONL output. */
	outputPrefix: z.string().trim().max(1024).nullable().optional(),
	options: z
		.object({
			maxPages: z.number().int().min(1).max(500).optional(),
			threshold: z.number().min(0.01).max(0.99).optional(),
			labels: z.array(z.string().max(64)).max(32).optional(),
		})
		.default({}),
});
export type AiJobCreateInput = z.input<typeof aiJobCreateSchema>;

/** `yoal://<storage>/<bucket>/<key or prefix>`, taken apart; null when it is something else. */
export function parseAiObjectUri(uri: string): { storage: string; bucket: string; key: string } | null {
	const match = /^yoal:\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/s.exec(uri.trim());
	return match ? { storage: match[1]!, bucket: match[2]!, key: match[3] ?? '' } : null;
}

export interface AiJobView {
	id: string;
	orgId: string;
	projectId: string | null;
	task: AiJobTask;
	model: string;
	status: AiJobStatus;
	totalItems: number;
	completedItems: number;
	failedItems: number;
	outputPrefix: string | null;
	/** One JSON line per finished item. Left out of lists; read one job to get it. */
	resultsJsonl: string | null;
	/** Size of the stored results, also in lists. */
	resultsBytes: number;
	error: string | null;
	createdAt: number;
	startedAt: number | null;
	finishedAt: number | null;
}

// ---------------------------------------------------------------------------
// Storage-Event AI Upload Rules (`aiur_`, AI24)
// ---------------------------------------------------------------------------

export const aiUploadActions = ['moderate', 'read', 'detect'] as const;
export type AiUploadAction = (typeof aiUploadActions)[number];

export const aiUploadRuleCreateSchema = z.object({
	name: z.string().trim().min(1).max(80),
	storage: z.string().trim().min(1).max(80),
	bucket: z.string().trim().min(1).max(255),
	prefix: z.string().max(512).optional(),
	suffix: z.string().max(128).optional(),
	action: z.enum(aiUploadActions),
	model: z.string().trim().min(1).max(160).default('yoal/nsfw'),
	/** Write `<key>.yoal-ai.json` sidecar next to the object. */
	writeSidecar: z.boolean().default(true),
	/** Tag the object with `yoal-ai-status=approved|flagged`. */
	writeTags: z.boolean().default(true),
	/** Move flagged objects to this prefix (e.g. `quarantine/`). */
	quarantinePrefix: z.string().trim().max(256).nullable().optional(),
	/** Promote approved objects from a private staging prefix to this prefix (e.g. `public/`). */
	approvePrefix: z.string().trim().max(256).nullable().optional(),
	threshold: z.number().min(0.01).max(0.99).default(0.7),
	enabled: z.boolean().default(true),
});
export type AiUploadRuleCreateInput = z.input<typeof aiUploadRuleCreateSchema>;

export const aiUploadRuleUpdateSchema = z.object({
	model: z.string().trim().min(1).max(160).optional(),
	writeSidecar: z.boolean().optional(),
	writeTags: z.boolean().optional(),
	quarantinePrefix: z.string().trim().max(256).nullable().optional(),
	approvePrefix: z.string().trim().max(256).nullable().optional(),
	threshold: z.number().min(0.01).max(0.99).optional(),
	enabled: z.boolean().optional(),
});
export type AiUploadRuleUpdateInput = z.input<typeof aiUploadRuleUpdateSchema>;

export interface AiUploadRuleView {
	id: string;
	orgId: string;
	name: string;
	storageId: string;
	storageName: string;
	bucket: string;
	prefix: string | null;
	suffix: string | null;
	action: AiUploadAction;
	model: string;
	writeSidecar: boolean;
	writeTags: boolean;
	quarantinePrefix: string | null;
	approvePrefix: string | null;
	threshold: number;
	enabled: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface AiUploadRunView {
	id: string;
	ruleId: string;
	orgId: string;
	bucket: string;
	objectKey: string;
	etag: string;
	status: 'queued' | 'completed' | 'failed';
	flagged: boolean | null;
	sidecarKey: string | null;
	movedToKey: string | null;
	result: Record<string, unknown> | null;
	error: string | null;
	createdAt: number;
	finishedAt: number | null;
}
