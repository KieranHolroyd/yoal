import * as z from 'zod';
import { aiEngines, aiProtocols, aiTasks, type AiEngineId, type AiEngineProtocol, type AiTask } from './ai.ts';
import { aiGatewayAliasSchema, aiGatewayProviderSchema } from './ai-providers.ts';
import { aiGatewayPolicySchema } from './ai-products.ts';

/**
 * AI Gateway contracts: desired state pushed to `ingress` nodes, `yoal_ai_` keys,
 * limits/budgets, hourly usage ingestion, shared model settings and wake-on-request (docs/AI.md N2).
 */

export const AI_KEY_PREFIX = 'yoal_ai_';
export const AI_GATEWAY_CAPABILITY = 'ai-gateway';
export const AI_GATEWAY_SOCKET_PATH = '/run/yoal/ai-gateway.sock';
export const AI_WORKLOAD_JWT_AUDIENCE = 'ai';

export const aiKeyLimitsSchema = z.object({
	rpm: z.number().int().min(1).max(100_000).default(60),
	tpm: z.number().int().min(100).max(100_000_000).default(100_000),
	maxConcurrency: z.number().int().min(1).max(1000).default(10),
	dailyTokenBudget: z.number().int().positive().nullable().default(null),
	monthlyTokenBudget: z.number().int().positive().nullable().default(null),
	dailyRequestBudget: z.number().int().positive().nullable().default(null),
	maxRequestBytes: z.number().int().min(1024).max(50 * 1024 * 1024).default(20 * 1024 * 1024),
});
export type AiKeyLimits = z.infer<typeof aiKeyLimitsSchema>;

export const aiKeyCreateSchema = z.object({
	name: z.string().trim().min(1).max(100),
	/** Route patterns this key may call (`*`, `yoal/*`, `yoal/nsfw`, `<org>/<server>`). Empty = all org + enabled shared. */
	models: z.array(z.string().trim().min(1).max(120)).max(64).default(['*']),
	projectId: z.string().max(100).nullable().optional(),
	limits: aiKeyLimitsSchema.partial().optional(),
	allowedCidrs: z.array(z.string().max(64)).max(32).default([]),
	expiresAt: z.number().int().positive().nullable().optional(),
});
export type AiKeyCreateInput = z.input<typeof aiKeyCreateSchema>;

export const aiProjectGatewayAttachSchema = z.object({
	/** Also inject `OPENAI_BASE_URL` and `OPENAI_API_KEY` so unmodified OpenAI SDKs work (AI12). */
	injectOpenaiEnv: z.boolean().default(true),
	models: z.array(z.string().trim().min(1).max(120)).max(64).default(['*']),
	limits: aiKeyLimitsSchema.partial().optional(),
});
export type AiProjectGatewayAttachInput = z.input<typeof aiProjectGatewayAttachSchema>;

export const aiSharedOrgToggleSchema = z.object({
	serverId: z.string().min(1).max(100),
	orgId: z.string().min(1).max(100).optional(),
	enabled: z.boolean(),
});
export type AiSharedOrgToggleInput = z.input<typeof aiSharedOrgToggleSchema>;

// ---------------------------------------------------------------------------
// Desired-state projection pushed to `yoal-ai-gateway` on `ingress` nodes
// ---------------------------------------------------------------------------

export const aiGatewayCopySchema = z.object({
	copyId: z.string().min(1).max(100),
	serverId: z.string().min(1).max(100),
	/** Upstream HTTP base URL reachable from the ingress node (loopback or overlay endpoint). */
	upstreamUrl: z.string().url().max(512),
	status: z.enum(['ready', 'starting', 'stopped', 'failed']),
	idleMode: z.enum(['always', 'stop', 'sleep']).default('always'),
	coldStartTimeoutSeconds: z.number().int().min(5).max(600).default(60),
	maxConcurrency: z.number().int().min(1).max(256).default(4),
});
export type AiGatewayCopy = z.infer<typeof aiGatewayCopySchema>;

export const aiGatewayRouteSchema = z.object({
	/** Canonical route name: `<org>/<server>` or `yoal/<name>`. */
	routeName: z.string().min(1).max(160),
	/** Bare model name for resolution inside the caller's org (or shared fallback). */
	shortName: z.string().min(1).max(80),
	scope: z.enum(['dedicated', 'shared']),
	orgId: z.string().nullable(),
	serverId: z.string().min(1).max(100),
	modelName: z.string().min(1).max(80),
	engine: z.enum(aiEngines),
	protocol: z.enum(aiProtocols),
	tasks: z.array(z.enum(aiTasks)).min(1),
	/** True when upstream natively supports stateless `/v1/responses` pass-through (vLLM, OpenAI BYOK). */
	supportsResponses: z.boolean().default(false),
	/** For shared models: org ids explicitly disabled by operator (default enabled unless listed). */
	disabledOrgIds: z.array(z.string()).default([]),
	/** Per-org concurrency cap on a shared server (AI18 / AI29). */
	perOrgConcurrency: z.number().int().min(1).max(128).default(2),
	copies: z.array(aiGatewayCopySchema).max(32),
});
export type AiGatewayRoute = z.infer<typeof aiGatewayRouteSchema>;

export const aiGatewayKeySchema = z.object({
	id: z.string().min(1).max(100),
	orgId: z.string().min(1).max(100),
	projectId: z.string().nullable(),
	/** SHA-256 hex digest of the raw `yoal_ai_` key (verified in gateway memory, zero control-plane call per req). */
	hash: z.string().min(32).max(128),
	hashScheme: z.enum(['sha256', 'better-auth']).default('sha256'),
	models: z.array(z.string()).default(['*']),
	allowedCidrs: z.array(z.string()).default([]),
	expiresAt: z.number().int().nullable(),
	limits: aiKeyLimitsSchema,
	/** Effective resolved policy (nearest wins: key → project → org, AI17). */
	policy: aiGatewayPolicySchema.optional(),
	/** Tokens already spent today/this month, reconciled from `ai_usage_hourly`. */
	spentTokensToday: z.number().int().nonnegative().default(0),
	spentTokensMonth: z.number().int().nonnegative().default(0),
	spentRequestsToday: z.number().int().nonnegative().default(0),
});
export type AiGatewayKey = z.infer<typeof aiGatewayKeySchema>;

export const aiGatewayDirectRouteSchema = z.object({
	serverId: z.string().min(1).max(100),
	orgId: z.string().min(1).max(100),
	/** Public direct-access hostname: `<server-id>.ai.<contentDomain>` (AI19). */
	host: z.string().min(1).max(253),
	routeName: z.string().min(1).max(160),
	shortName: z.string().min(1).max(80),
	engine: z.enum(aiEngines),
	upstreamUrl: z.string().url().max(512),
	/** Per-engine native path allowlist (AI20); everything outside is rejected with 403. */
	nativePaths: z.array(z.string()).default([]),
	/** Agent-only engine admin paths (AI20); always rejected with 403. */
	deniedAdminPaths: z.array(z.string()).default([]),
	status: z.enum(['ready', 'starting', 'stopped', 'failed']),
	idleMode: z.enum(['always', 'stop', 'sleep']).default('always'),
	coldStartTimeoutSeconds: z.number().int().min(5).max(600).default(60),
});
export type AiGatewayDirectRoute = z.infer<typeof aiGatewayDirectRouteSchema>;

export const aiGatewayDesiredSchema = z.object({
	/** Public hostname Caddy routes to the gateway (`ai.<contentDomain>`). */
	host: z.string().min(1).max(253),
	/** Live gateway count on ingress nodes, used to split per-key RPM/TPM buckets. */
	gatewayCount: z.number().int().min(1).default(1),
	/** Control-plane callback URL for waking `idle.mode: stop` servers and flushing usage. */
	controlOrigin: z.string().url().max(512).optional(),
	/** Public JWKS JSON for verifying workload identity JWTs (`aud: 'ai'`). */
	jwks: z.array(z.record(z.string(), z.unknown())).default([]),
	routes: z.array(aiGatewayRouteSchema).default([]),
	/** Public direct-access routes (`<server-id>.ai.<contentDomain>`, AI19–AI20, Phase N5). */
	directRoutes: z.array(aiGatewayDirectRouteSchema).default([]),
	providers: z.array(aiGatewayProviderSchema).default([]),
	aliases: z.array(aiGatewayAliasSchema).default([]),
	keys: z.array(aiGatewayKeySchema).default([]),
	/** Version/hash so agents skip unnecessary reloads. */
	digest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type AiGatewayDesired = z.infer<typeof aiGatewayDesiredSchema>;

// ---------------------------------------------------------------------------
// Usage ledger & wake protocol
// ---------------------------------------------------------------------------

export const aiUsageRecordSchema = z.object({
	/** UTC hour bucket start in epoch ms (floored to 3_600_000). */
	hour: z.number().int().nonnegative(),
	orgId: z.string().min(1).max(100),
	projectId: z.string().max(100).nullable().default(null),
	keyId: z.string().max(100).nullable().default(null),
	serverId: z.string().max(100).nullable().default(null),
	route: z.string().min(1).max(160),
	task: z.enum(aiTasks),
	requests: z.number().int().nonnegative().default(0),
	errors: z.number().int().nonnegative().default(0),
	cacheHits: z.number().int().nonnegative().default(0),
	inputTokens: z.number().int().nonnegative().default(0),
	outputTokens: z.number().int().nonnegative().default(0),
	cachedTokens: z.number().int().nonnegative().default(0),
	images: z.number().int().nonnegative().default(0),
	pages: z.number().int().nonnegative().default(0),
	audioSeconds: z.number().nonnegative().default(0),
	latencyMsSum: z.number().nonnegative().default(0),
	ttftMsSum: z.number().nonnegative().default(0),
});
export type AiUsageRecord = z.infer<typeof aiUsageRecordSchema>;

export const aiUsageBatchSchema = z.object({
	records: z.array(aiUsageRecordSchema).max(2000),
});
export type AiUsageBatch = z.infer<typeof aiUsageBatchSchema>;
export type AiUsageBatchInput = z.input<typeof aiUsageBatchSchema>;

export const aiWakeRequestSchema = z.object({
	serverId: z.string().regex(/^ais_[A-Za-z0-9]{1,64}$/),
});
export type AiWakeRequest = z.infer<typeof aiWakeRequestSchema>;

/** Fixed RPM/TPM window length; every gateway aligns windows to `floor(now / 60 000) * 60 000` (D460). */
export const AI_LIMIT_WINDOW_MS = 60_000;

/** One bucket's request and token count in a window (a key id, or `wl:<org>:<project>`). */
export const aiLimitWindowCountSchema = z.object({
	requests: z.number().int().nonnegative(),
	tokens: z.number().int().nonnegative(),
});
export type AiLimitWindowCount = z.infer<typeof aiLimitWindowCountSchema>;

/**
 * `POST /api/agent/ai/limit-windows` (node token, D460): a gateway's own counts for the current
 * window. The control plane answers with the summed counts of the other gateways.
 */
export const aiLimitWindowSyncSchema = z.object({
	windowStart: z.number().int().nonnegative(),
	buckets: z
		.record(z.string().min(1).max(200), aiLimitWindowCountSchema)
		.refine((buckets) => Object.keys(buckets).length <= 5_000, 'At most 5000 buckets per sync.'),
});
export type AiLimitWindowSync = z.infer<typeof aiLimitWindowSyncSchema>;

export interface AiLimitWindowSyncResult {
	windowStart: number;
	/** Summed counts of every other gateway for this window, only for buckets with traffic. */
	peers: Record<string, AiLimitWindowCount>;
}

// ---------------------------------------------------------------------------
// API views
// ---------------------------------------------------------------------------

export interface AiKeyView {
	id: string;
	orgId: string;
	projectId: string | null;
	name: string;
	prefix: string;
	start: string;
	models: string[];
	limits: AiKeyLimits;
	allowedCidrs: string[];
	expiresAt: number | null;
	lastUsedAt: number | null;
	revokedAt: number | null;
	createdAt: number;
}

export interface AiProjectGatewayAttachmentView {
	projectId: string;
	keyId: string;
	keyStart: string;
	injectOpenaiEnv: boolean;
	baseUrl: string;
	models: string[];
	createdAt: number;
}

export interface AiUsageRowView {
	hour: number;
	orgId: string;
	projectId: string | null;
	keyId: string | null;
	route: string;
	task: AiTask;
	requests: number;
	errors: number;
	cacheHits: number;
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	images: number;
	pages: number;
	audioSeconds: number;
	avgLatencyMs: number;
	avgTtftMs: number;
}

export interface AiUsageSummaryView {
	from: number;
	to: number;
	totals: {
		requests: number;
		errors: number;
		cacheHits: number;
		inputTokens: number;
		outputTokens: number;
		cachedTokens: number;
		images: number;
		pages: number;
		audioSeconds: number;
	};
	rows: AiUsageRowView[];
}

export interface AiSharedModelView {
	serverId: string;
	routeName: string;
	modelName: string;
	engine: AiEngineId;
	protocol: AiEngineProtocol;
	tasks: AiTask[];
	status: string;
	idleMode: 'always' | 'stop' | 'sleep';
	enabledForOrg: boolean;
	defaultShared: boolean;
}
