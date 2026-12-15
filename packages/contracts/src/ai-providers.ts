import * as z from 'zod';

/**
 * AI Provider Connections (`aipc_`, AI30) & Aliases (`aia_`, AI14) contracts (docs/AI.md N3).
 */

export const AI_PROVIDER_ID_PREFIX = 'aipc_';
export const AI_ALIAS_ID_PREFIX = 'aia_';
export const AI_FUNCTION_BINDING = 'AI';

export const aiProviderKinds = ['openai-compatible', 'anthropic'] as const;
export type AiProviderKind = (typeof aiProviderKinds)[number];

export const aiProviderNameSchema = z
	.string()
	.trim()
	.toLowerCase()
	.min(2)
	.max(48)
	.regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'Provider names use lowercase letters, digits and hyphens.');

export const aiAliasNameSchema = z
	.string()
	.trim()
	.toLowerCase()
	.min(2)
	.max(64)
	.regex(/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/, 'Alias names use lowercase letters, digits, dots, underscores and hyphens.');

export const aiProviderBaseUrlSchema = z
	.string()
	.trim()
	.url('Provider base URL must be a valid http(s) URL.')
	.max(512)
	.refine((u) => {
		try {
			const parsed = new URL(u);
			return parsed.protocol === 'https:' || parsed.protocol === 'http:';
		} catch {
			return false;
		}
	}, 'Provider base URL must use http:// or https://.')
	.transform((u) => u.replace(/\/+$/, ''));

export const aiProviderCreateSchema = z.object({
	name: aiProviderNameSchema,
	kind: z.enum(aiProviderKinds),
	baseUrl: aiProviderBaseUrlSchema.optional(),
	/** Write-only org API key (sealed at rest; never returned in API views or MCP). */
	apiKey: z.string().trim().min(1).max(1024),
	/** Optional allowlist of provider model IDs (empty = any model ID on this provider). */
	models: z.array(z.string().trim().min(1).max(160)).max(256).default([]),
	/** Optional extra headers sent to upstream (e.g. OpenRouter HTTP-Referer / X-Title). */
	defaultHeaders: z.record(z.string().trim().min(1).max(64), z.string().max(512)).default({}),
	enabled: z.boolean().default(true),
});
export type AiProviderCreateInput = z.input<typeof aiProviderCreateSchema>;

export const aiProviderUpdateSchema = z.object({
	baseUrl: aiProviderBaseUrlSchema.optional(),
	apiKey: z.string().trim().min(1).max(1024).optional(),
	models: z.array(z.string().trim().min(1).max(160)).max(256).optional(),
	defaultHeaders: z.record(z.string().trim().min(1).max(64), z.string().max(512)).optional(),
	enabled: z.boolean().optional(),
});
export type AiProviderUpdateInput = z.input<typeof aiProviderUpdateSchema>;

export interface AiProviderView {
	id: string;
	orgId: string;
	name: string;
	kind: AiProviderKind;
	baseUrl: string;
	models: string[];
	defaultHeaders: Record<string, string>;
	keyConfigured: boolean;
	enabled: boolean;
	/** Route prefix callers use: `<orgId>/<name>/<provider-model>`. */
	routePrefix: string;
	createdAt: number;
	updatedAt: number;
}

export const aiAliasFallbackReasons = ['unavailable', 'overloaded', 'timeout', 'rate_limited', 'error'] as const;
export type AiAliasFallbackReason = (typeof aiAliasFallbackReasons)[number];

export const aiAliasTargetSchema = z.object({
	/** Target route: `<org>/<server>`, `yoal/<shared>`, `<org>/<provider>/<model>`, or bare `<server>` / `<provider>/<model>`. */
	route: z.string().trim().min(1).max(200),
	weight: z.number().int().min(1).max(100).default(1),
});
export type AiAliasTarget = z.infer<typeof aiAliasTargetSchema>;

export const AI_ALIAS_DEFAULT_CACHE_TTL_SECONDS = 300;
export const AI_ALIAS_MIN_CACHE_TTL_SECONDS = 1;
export const AI_ALIAS_MAX_CACHE_TTL_SECONDS = 604_800;

export const aiAliasCacheSchema = z.object({
	enabled: z.boolean().default(false),
	ttlSeconds: z
		.number()
		.int()
		.min(AI_ALIAS_MIN_CACHE_TTL_SECONDS)
		.max(AI_ALIAS_MAX_CACHE_TTL_SECONDS)
		.default(AI_ALIAS_DEFAULT_CACHE_TTL_SECONDS),
});
export type AiAliasCache = z.infer<typeof aiAliasCacheSchema>;

export const aiAliasCachePatchSchema = z.object({
	enabled: z.boolean().optional(),
	ttlSeconds: z
		.number()
		.int()
		.min(AI_ALIAS_MIN_CACHE_TTL_SECONDS)
		.max(AI_ALIAS_MAX_CACHE_TTL_SECONDS)
		.optional(),
});

export const aiAliasCreateSchema = z.object({
	name: aiAliasNameSchema,
	targets: z.array(aiAliasTargetSchema).min(1).max(16),
	fallbackOn: z.array(z.enum(aiAliasFallbackReasons)).default(['unavailable', 'overloaded', 'timeout', 'rate_limited']),
	timeoutMs: z.number().int().min(500).max(300_000).nullable().optional(),
	/** Opt-in exact-match response cache (off by default, docs/AI.md §7.4.2, D506). */
	cache: aiAliasCachePatchSchema.optional(),
});
export type AiAliasCreateInput = z.input<typeof aiAliasCreateSchema>;

export const aiAliasUpdateSchema = z.object({
	targets: z.array(aiAliasTargetSchema).min(1).max(16).optional(),
	fallbackOn: z.array(z.enum(aiAliasFallbackReasons)).optional(),
	timeoutMs: z.number().int().min(500).max(300_000).nullable().optional(),
	cache: aiAliasCachePatchSchema.optional(),
});
export type AiAliasUpdateInput = z.input<typeof aiAliasUpdateSchema>;

export interface AiAliasView {
	id: string;
	orgId: string;
	name: string;
	routeName: string;
	targets: AiAliasTarget[];
	fallbackOn: AiAliasFallbackReason[];
	timeoutMs: number | null;
	cache: AiAliasCache;
	createdAt: number;
	updatedAt: number;
}

// ---------------------------------------------------------------------------
// Desired-state projection entries for `yoal-ai-gateway` (ingress nodes only)
// ---------------------------------------------------------------------------

export const aiGatewayProviderSchema = z.object({
	id: z.string().min(1).max(100),
	orgId: z.string().min(1).max(100),
	name: z.string().min(1).max(64),
	kind: z.enum(aiProviderKinds),
	baseUrl: z.string().url().max(512),
	/** Decrypted provider API key — projected ONLY to ingress nodes in `desiredState.aiGateway` (Q3 / AI30). */
	apiKey: z.string().min(1).max(1024),
	models: z.array(z.string()).default([]),
	defaultHeaders: z.record(z.string(), z.string()).default({}),
	/** True when `/v1/responses` pass-through is supported (`openai-compatible` only, Q6). */
	supportsResponses: z.boolean().default(false),
});
export type AiGatewayProvider = z.infer<typeof aiGatewayProviderSchema>;

export const aiGatewayAliasSchema = z.object({
	id: z.string().min(1).max(100),
	orgId: z.string().min(1).max(100),
	name: z.string().min(1).max(80),
	routeName: z.string().min(1).max(160),
	targets: z.array(aiAliasTargetSchema).min(1),
	fallbackOn: z.array(z.enum(aiAliasFallbackReasons)).default(['unavailable', 'overloaded', 'timeout', 'rate_limited']),
	timeoutMs: z.number().int().min(500).max(300_000).nullable().default(null),
	cache: aiAliasCacheSchema.optional(),
});
export type AiGatewayAlias = z.infer<typeof aiGatewayAliasSchema>;
