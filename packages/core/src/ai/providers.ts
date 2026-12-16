import { and, desc, eq, or } from 'drizzle-orm';
import {
	AI_ALIAS_ID_PREFIX,
	AI_FUNCTION_BINDING,
	AI_PROVIDER_ID_PREFIX,
	aiAliasCacheSchema,
	aiAliasCreateSchema,
	aiAliasUpdateSchema,
	aiProviderCreateSchema,
	aiProviderUpdateSchema,
	type AiAliasCreateInput,
	type AiAliasFallbackReason,
	type AiAliasTarget,
	type AiAliasUpdateInput,
	type AiAliasView,
	type AiGatewayAlias,
	type AiGatewayProvider,
	type AiProviderCreateInput,
	type AiProviderKind,
	type AiProviderUpdateInput,
	type AiProviderView,
	type FunctionRuntimeBinding,
	type Principal,
} from '@yoal/contracts';
import { aiAliases, aiProjectAttachments, aiProviders } from '@yoal/db';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import { ConflictError, CoreError, NotFoundError, ValidationError } from '../errors.ts';
import { newId } from '../util.ts';

const DEFAULT_PROVIDER_BASE_URL: Record<AiProviderKind, string> = {
	'openai-compatible': 'https://api.openai.com/v1',
	anthropic: 'https://api.anthropic.com',
};

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

/**
 * BYOK Provider Connections (`aipc_`, AI30), Routing Aliases (`aia_`, AI14), and
 * Functions `env.AI` binding helper (docs/AI.md Phase N3).
 */
export class AiProviderService {
	constructor(private readonly ctx: CoreContext) {}

	private assertFeatureEnabled(): void {
		if (!featureEnabled(this.ctx.config, 'AI')) {
			throw new CoreError('AI_DISABLED', 'AI is disabled on this platform (YOAL_FEATURE_AI=0).', 503);
		}
	}

	// ---------------------------------------------------------------- Provider connections (AI30)

	listProviders(principal: Principal): AiProviderView[] {
		this.ctx.iam.require(principal, 'ai:read', { type: 'org' });
		const rows = this.ctx.db
			.select()
			.from(aiProviders)
			.where(eq(aiProviders.orgId, principal.orgId))
			.orderBy(desc(aiProviders.createdAt))
			.all();
		return rows.map((row) => this.toProviderView(row));
	}

	getProvider(principal: Principal, idOrName: string): AiProviderView {
		this.ctx.iam.require(principal, 'ai:read', { type: 'org' });
		const row = this.requireProviderRow(principal.orgId, idOrName);
		return this.toProviderView(row);
	}

	createProvider(principal: Principal, raw: AiProviderCreateInput): AiProviderView {
		this.assertFeatureEnabled();
		this.ctx.iam.require(principal, 'aiModel:create', { type: 'org' });

		const input = aiProviderCreateSchema.parse(raw);
		const existing = this.ctx.db
			.select({ id: aiProviders.id })
			.from(aiProviders)
			.where(and(eq(aiProviders.orgId, principal.orgId), eq(aiProviders.name, input.name)))
			.get();
		if (existing) {
			throw new ConflictError(`AI provider connection "${input.name}" already exists in this organisation.`);
		}

		const baseUrl = input.baseUrl ?? DEFAULT_PROVIDER_BASE_URL[input.kind];
		const id = `${AI_PROVIDER_ID_PREFIX}${newId('').slice(0, 16)}`;
		const now = this.ctx.now();
		const apiKeySealed = this.ctx.secrets.seal(principal.orgId, input.apiKey);

		this.ctx.db
			.insert(aiProviders)
			.values({
				id,
				orgId: principal.orgId,
				name: input.name,
				kind: input.kind,
				baseUrl,
				apiKeySealed,
				modelsJson: JSON.stringify(input.models),
				headersJson: JSON.stringify(input.defaultHeaders),
				enabled: input.enabled,
				createdBy: principal.userId,
				createdAt: now,
				updatedAt: now,
			})
			.run();

		this.ctx.audit.record({
			principal,
			action: 'ai.provider.create',
			resource: 'aiServer',
			resourceId: id,
			args: { name: input.name, kind: input.kind, baseUrl, modelCount: input.models.length },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);

		return this.toProviderView(this.requireProviderRow(principal.orgId, id));
	}

	updateProvider(principal: Principal, idOrName: string, raw: AiProviderUpdateInput): AiProviderView {
		this.assertFeatureEnabled();
		this.ctx.iam.require(principal, 'aiModel:create', { type: 'org' });

		const row = this.requireProviderRow(principal.orgId, idOrName);
		const input = aiProviderUpdateSchema.parse(raw);
		const now = this.ctx.now();

		this.ctx.db
			.update(aiProviders)
			.set({
				baseUrl: input.baseUrl ?? row.baseUrl,
				apiKeySealed: input.apiKey ? this.ctx.secrets.seal(principal.orgId, input.apiKey) : row.apiKeySealed,
				modelsJson: input.models ? JSON.stringify(input.models) : row.modelsJson,
				headersJson: input.defaultHeaders ? JSON.stringify(input.defaultHeaders) : row.headersJson,
				enabled: input.enabled ?? row.enabled,
				updatedAt: now,
			})
			.where(eq(aiProviders.id, row.id))
			.run();

		this.ctx.audit.record({
			principal,
			action: 'ai.provider.update',
			resource: 'aiServer',
			resourceId: row.id,
			args: {
				name: row.name,
				rotatedKey: Boolean(input.apiKey),
				enabled: input.enabled ?? row.enabled,
			},
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);

		return this.toProviderView(this.requireProviderRow(principal.orgId, row.id));
	}

	deleteProvider(principal: Principal, idOrName: string): void {
		this.ctx.iam.require(principal, 'aiModel:delete', { type: 'org' });
		const row = this.requireProviderRow(principal.orgId, idOrName);
		this.ctx.db.delete(aiProviders).where(eq(aiProviders.id, row.id)).run();
		this.ctx.audit.record({
			principal,
			action: 'ai.provider.delete',
			resource: 'aiServer',
			resourceId: row.id,
			args: { name: row.name },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
	}

	// ---------------------------------------------------------------- Aliases & fallbacks (AI14)

	listAliases(principal: Principal): AiAliasView[] {
		this.ctx.iam.require(principal, 'ai:read', { type: 'org' });
		const rows = this.ctx.db
			.select()
			.from(aiAliases)
			.where(eq(aiAliases.orgId, principal.orgId))
			.orderBy(desc(aiAliases.createdAt))
			.all();
		return rows.map((row) => this.toAliasView(row));
	}

	getAlias(principal: Principal, idOrName: string): AiAliasView {
		this.ctx.iam.require(principal, 'ai:read', { type: 'org' });
		const row = this.requireAliasRow(principal.orgId, idOrName);
		return this.toAliasView(row);
	}

	createAlias(principal: Principal, raw: AiAliasCreateInput): AiAliasView {
		this.assertFeatureEnabled();
		this.ctx.iam.require(principal, 'aiPolicy:update', { type: 'org' });

		const input = aiAliasCreateSchema.parse(raw);
		this.assertNoSelfReference(principal.orgId, input.name, input.targets);

		const existing = this.ctx.db
			.select({ id: aiAliases.id })
			.from(aiAliases)
			.where(and(eq(aiAliases.orgId, principal.orgId), eq(aiAliases.name, input.name)))
			.get();
		if (existing) {
			throw new ConflictError(`AI alias "${input.name}" already exists in this organisation.`);
		}

		const id = `${AI_ALIAS_ID_PREFIX}${newId('').slice(0, 16)}`;
		const now = this.ctx.now();
		const cache = aiAliasCacheSchema.parse(input.cache ?? {});
		this.ctx.db
			.insert(aiAliases)
			.values({
				id,
				orgId: principal.orgId,
				name: input.name,
				targetsJson: JSON.stringify(input.targets),
				fallbackOnJson: JSON.stringify(input.fallbackOn),
				timeoutMs: input.timeoutMs ?? null,
				cacheEnabled: cache.enabled,
				cacheTtlSeconds: cache.ttlSeconds,
				createdBy: principal.userId,
				createdAt: now,
				updatedAt: now,
			})
			.run();

		this.ctx.audit.record({
			principal,
			action: 'ai.alias.create',
			resource: 'aiServer',
			resourceId: id,
			args: {
				name: input.name,
				targets: input.targets.map((t) => t.route),
				cacheEnabled: cache.enabled,
				cacheTtlSeconds: cache.ttlSeconds,
			},
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);

		return this.toAliasView(this.requireAliasRow(principal.orgId, id));
	}

	updateAlias(principal: Principal, idOrName: string, raw: AiAliasUpdateInput): AiAliasView {
		this.assertFeatureEnabled();
		this.ctx.iam.require(principal, 'aiPolicy:update', { type: 'org' });

		const row = this.requireAliasRow(principal.orgId, idOrName);
		const input = aiAliasUpdateSchema.parse(raw);
		if (input.targets) {
			this.assertNoSelfReference(principal.orgId, row.name, input.targets);
		}

		const now = this.ctx.now();
		const nextCache = input.cache
			? aiAliasCacheSchema.parse({
					enabled: input.cache.enabled ?? row.cacheEnabled,
					ttlSeconds: input.cache.ttlSeconds ?? row.cacheTtlSeconds,
				})
			: { enabled: row.cacheEnabled, ttlSeconds: row.cacheTtlSeconds };
		this.ctx.db
			.update(aiAliases)
			.set({
				targetsJson: input.targets ? JSON.stringify(input.targets) : row.targetsJson,
				fallbackOnJson: input.fallbackOn ? JSON.stringify(input.fallbackOn) : row.fallbackOnJson,
				timeoutMs: input.timeoutMs !== undefined ? input.timeoutMs : row.timeoutMs,
				cacheEnabled: nextCache.enabled,
				cacheTtlSeconds: nextCache.ttlSeconds,
				updatedAt: now,
			})
			.where(eq(aiAliases.id, row.id))
			.run();

		this.ctx.audit.record({
			principal,
			action: 'ai.alias.update',
			resource: 'aiServer',
			resourceId: row.id,
			args: {
				name: row.name,
				targetCount: input.targets?.length,
				cacheEnabled: nextCache.enabled,
				cacheTtlSeconds: nextCache.ttlSeconds,
			},
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);

		return this.toAliasView(this.requireAliasRow(principal.orgId, row.id));
	}

	deleteAlias(principal: Principal, idOrName: string): void {
		this.ctx.iam.require(principal, 'aiPolicy:update', { type: 'org' });
		const row = this.requireAliasRow(principal.orgId, idOrName);
		this.ctx.db.delete(aiAliases).where(eq(aiAliases.id, row.id)).run();
		this.ctx.audit.record({
			principal,
			action: 'ai.alias.delete',
			resource: 'aiServer',
			resourceId: row.id,
			args: { name: row.name },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
	}

	// ---------------------------------------------------------------- Desired-state projection (ingress only)

	/**
	 * Decrypted BYOK providers projected ONLY into `desiredState.aiGateway` on ingress nodes (Q3 / AI30).
	 * Worker/dedicated nodes never receive this payload.
	 */
	desiredProviders(): AiGatewayProvider[] {
		const rows = this.ctx.db
			.select()
			.from(aiProviders)
			.where(eq(aiProviders.enabled, true))
			.all();

		const out: AiGatewayProvider[] = [];
		for (const row of rows) {
			let apiKey: string;
			try {
				apiKey = this.ctx.secrets.open(row.orgId, row.apiKeySealed);
			} catch {
				continue;
			}
			out.push({
				id: row.id,
				orgId: row.orgId,
				name: row.name,
				kind: row.kind as AiProviderKind,
				baseUrl: row.baseUrl,
				apiKey,
				models: parseJson<string[]>(row.modelsJson, []),
				defaultHeaders: parseJson<Record<string, string>>(row.headersJson, {}),
				supportsResponses: row.kind === 'openai-compatible',
			});
		}
		return out;
	}

	desiredAliases(): AiGatewayAlias[] {
		const rows = this.ctx.db.select().from(aiAliases).all();
		return rows.map((row) => ({
			id: row.id,
			orgId: row.orgId,
			name: row.name,
			routeName: `${row.orgId}/${row.name}`,
			targets: parseJson<AiAliasTarget[]>(row.targetsJson, []),
			fallbackOn: parseJson<AiAliasFallbackReason[]>(row.fallbackOnJson, [
				'unavailable',
				'overloaded',
				'timeout',
				'rate_limited',
			]),
			timeoutMs: row.timeoutMs,
			cache: {
				enabled: row.cacheEnabled,
				ttlSeconds: row.cacheTtlSeconds,
			},
		}));
	}

	// ---------------------------------------------------------------- Functions `env.AI` binding (AI §10)

	hasGatewayAttachment(projectId: string): boolean {
		const row = this.ctx.db
			.select({ projectId: aiProjectAttachments.projectId })
			.from(aiProjectAttachments)
			.where(eq(aiProjectAttachments.projectId, projectId))
			.get();
		return Boolean(row);
	}

	aiBindingForProject(projectId: string, bindingName = AI_FUNCTION_BINDING): FunctionRuntimeBinding {
		if (!this.hasGatewayAttachment(projectId)) {
			throw new ValidationError(
				'This function declares an AI binding, but the project is not attached to the AI gateway. Run `yoal ai gateway attach <project>` first.',
			);
		}
		return {
			type: 'ai',
			name: bindingName,
			baseUrl: `https://ai.${this.ctx.config.contentDomain}/v1`,
		};
	}

	// ---------------------------------------------------------------- internals

	private assertNoSelfReference(orgId: string, aliasName: string, targets: AiAliasTarget[]): void {
		const qualified = `${orgId}/${aliasName}`;
		for (const t of targets) {
			const r = t.route.trim().toLowerCase();
			if (r === aliasName || r === qualified) {
				throw new ValidationError(`Alias "${aliasName}" cannot target itself.`);
			}
		}
	}

	private requireProviderRow(orgId: string, idOrName: string): typeof aiProviders.$inferSelect {
		const row = this.ctx.db
			.select()
			.from(aiProviders)
			.where(and(eq(aiProviders.orgId, orgId), or(eq(aiProviders.id, idOrName), eq(aiProviders.name, idOrName))))
			.get();
		if (!row) throw new NotFoundError(`AI provider connection "${idOrName}"`);
		return row;
	}

	private requireAliasRow(orgId: string, idOrName: string): typeof aiAliases.$inferSelect {
		const row = this.ctx.db
			.select()
			.from(aiAliases)
			.where(and(eq(aiAliases.orgId, orgId), or(eq(aiAliases.id, idOrName), eq(aiAliases.name, idOrName))))
			.get();
		if (!row) throw new NotFoundError(`AI alias "${idOrName}"`);
		return row;
	}

	private toProviderView(row: typeof aiProviders.$inferSelect): AiProviderView {
		return {
			id: row.id,
			orgId: row.orgId,
			name: row.name,
			kind: row.kind as AiProviderKind,
			baseUrl: row.baseUrl,
			models: parseJson<string[]>(row.modelsJson, []),
			defaultHeaders: parseJson<Record<string, string>>(row.headersJson, {}),
			keyConfigured: Boolean(row.apiKeySealed),
			enabled: row.enabled,
			routePrefix: `${row.orgId}/${row.name}/`,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		};
	}

	private toAliasView(row: typeof aiAliases.$inferSelect): AiAliasView {
		return {
			id: row.id,
			orgId: row.orgId,
			name: row.name,
			routeName: `${row.orgId}/${row.name}`,
			targets: parseJson<AiAliasTarget[]>(row.targetsJson, []),
			fallbackOn: parseJson<AiAliasFallbackReason[]>(row.fallbackOnJson, [
				'unavailable',
				'overloaded',
				'timeout',
				'rate_limited',
			]),
			timeoutMs: row.timeoutMs,
			cache: {
				enabled: row.cacheEnabled,
				ttlSeconds: row.cacheTtlSeconds,
			},
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		};
	}
}
