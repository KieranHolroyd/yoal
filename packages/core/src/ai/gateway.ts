import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, or } from 'drizzle-orm';
import {
	aiKeyLimits,
	aiModels,
	aiPolicies,
	aiProjectAttachments,
	aiServers,
	aiSharedOrgSettings,
	aiUsageHourly,
	nodes,
	serviceEndpoints,
} from '@yoal/db';
import {
	AI_KEY_PREFIX,
	AI_COLD_START_SECONDS,
	AI_SERVER_ID_PREFIX,
	AI_SERVER_PORT_MAX,
	AI_SERVER_PORT_MIN,
	AI_SERVERS_CAPABILITY,
	aiDirectHost,
	aiKeyCreateSchema,
	aiKeyLimitsSchema,
	aiProjectGatewayAttachSchema,
	aiSharedOrgToggleSchema,
	aiUsageBatchSchema,
	findCatalogueEntry,
	type AiEngineId,
	type AiGatewayCopy,
	type AiGatewayDesired,
	type AiGatewayDirectRoute,
	type AiGatewayKey,
	type AiGatewayRoute,
	type AiKeyCreateInput,
	type AiKeyLimits,
	type AiKeyView,
	type AiLimitWindowSync,
	type AiLimitWindowSyncResult,
	type AiProjectGatewayAttachInput,
	type AiProjectGatewayAttachmentView,
	type AiServerDirect,
	type AiServerIdle,
	type AiServerLimits,
	type AiSharedModelView,
	type AiSharedOrgToggleInput,
	type AiTask,
	type AiUsageBatchInput,
	type AiUsageRowView,
	type AiUsageSummaryView,
	type Principal,
} from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import type { EndpointService } from '../endpoints.ts';
import { CoreError, ForbiddenError, NotFoundError, ValidationError } from '../errors.ts';
import type { ProjectRow } from '../projects.ts';
import { newId, parseJson, sha256Hex } from '../util.ts';
import { computeManifestHash, getEngineDriver } from './engines.ts';
import { aiBudgetPeriods, notifyAiBudgets, syncAiLimitWindows } from './limits.ts';
import { type AiProductService, effectivePolicyFromRows } from './products.ts';
import type { AiProviderService } from './providers.ts';

interface AccessKeyJoinedRow {
	id: string;
	org_id: string;
	name: string;
	prefix: string;
	start: string;
	hash: string;
	hash_scheme: string;
	allowed_cidrs: string;
	expires_at: number | null;
	last_used_at: number | null;
	revoked_at: number | null;
	created_at: number;
}

const DEFAULT_SHARED_NSFW_CATALOGUE_ID = 'falconsai-nsfw-int8';

/**
 * AI Gateway control-plane backing service (docs/AI.md N2):
 *  - `yoal_ai_` IAM keys + per-key rate limits & token budgets (`ai_key_limits`)
 *  - Project AI gateway attachments (`YOAL_AI_URL`, `YOAL_AI_KEY`, optional `OPENAI_*`)
 *  - Default shared `yoal/nsfw` model (AI29, `idle.mode: stop` by default)
 *  - Scale-to-zero wake & idle reaper (AI10)
 *  - Hourly usage ledger (`ai_usage_hourly`)
 *  - Desired-state projection pushed exclusively to `ingress` nodes (AI11)
 */
export class AiGatewayService {
	constructor(
		private readonly ctx: CoreContext,
		private readonly providers?: AiProviderService,
		private readonly products?: AiProductService,
	) {}

	gatewayBaseUrl(): string {
		return `https://ai.${this.ctx.config.contentDomain}/v1`;
	}

	private assertFeatureEnabled(): void {
		if (!featureEnabled(this.ctx.config, 'AI')) {
			throw new CoreError('AI_DISABLED', 'AI features are disabled on this platform (YOAL_FEATURE_AI=0).', 503);
		}
	}

	// ---------------------------------------------------------------- AI keys (`yoal_ai_`)

	listKeys(principal: Principal): AiKeyView[] {
		const canRead =
			this.ctx.iam.can(principal, 'ai:read', { type: 'org' }) ||
			this.ctx.iam.can(principal, 'accessKey:read', { type: 'org' });
		if (!canRead) this.ctx.iam.require(principal, 'ai:read', { type: 'org' });

		const limitRows = this.ctx.db
			.select()
			.from(aiKeyLimits)
			.where(eq(aiKeyLimits.orgId, principal.orgId))
			.all();
		if (limitRows.length === 0) return [];

		const byId = new Map(limitRows.map((r) => [r.keyId, r]));
		const keyRows = this.ctx.sqlite
			.query<AccessKeyJoinedRow, [string]>(
				`SELECT id, org_id, name, prefix, start, hash, hash_scheme, allowed_cidrs, expires_at, last_used_at, revoked_at, created_at
				 FROM access_keys WHERE org_id = ? AND prefix = '${AI_KEY_PREFIX}' ORDER BY created_at DESC`,
			)
			.all(principal.orgId);

		const out: AiKeyView[] = [];
		for (const row of keyRows) {
			const lim = byId.get(row.id);
			if (!lim) continue;
			out.push(this.toKeyView(row, lim));
		}
		return out;
	}

	createKey(principal: Principal, raw: AiKeyCreateInput): { accessKey: AiKeyView; key: string } {
		this.assertFeatureEnabled();
		const input = aiKeyCreateSchema.parse(raw);
		const limits = aiKeyLimitsSchema.parse(input.limits ?? {});
		const now = this.ctx.now();
		const expiresInSeconds =
			input.expiresAt && input.expiresAt > now
				? Math.max(60, Math.floor((input.expiresAt - now) / 1000))
				: undefined;

		// Ordinary IAM access key restricted to `ai:invoke` with `yoal_ai_` prefix (AI12).
		const created = this.ctx.accessKeys.create(principal, {
			name: input.name,
			prefix: AI_KEY_PREFIX,
			permissions: ['ai:invoke'],
			resources: input.models.map((m) => `aiModel:${m}`),
			allowedCidrs: input.allowedCidrs,
			...(expiresInSeconds ? { expiresInSeconds } : {}),
		});

		this.ctx.db
			.insert(aiKeyLimits)
			.values({
				keyId: created.accessKey.id,
				orgId: principal.orgId,
				projectId: input.projectId ?? null,
				modelsJson: JSON.stringify(input.models),
				rpm: limits.rpm,
				tpm: limits.tpm,
				maxConcurrency: limits.maxConcurrency,
				dailyTokenBudget: limits.dailyTokenBudget,
				monthlyTokenBudget: limits.monthlyTokenBudget,
				dailyRequestBudget: limits.dailyRequestBudget,
				maxRequestBytes: limits.maxRequestBytes,
				createdAt: now,
				updatedAt: now,
			})
			.run();

		this.ctx.projects.bump(principal.orgId);

		const keyRow = this.ctx.sqlite
			.query<AccessKeyJoinedRow, [string]>(
				`SELECT id, org_id, name, prefix, start, hash, hash_scheme, allowed_cidrs, expires_at, last_used_at, revoked_at, created_at
				 FROM access_keys WHERE id = ?`,
			)
			.get(created.accessKey.id)!;
		const limRow = this.ctx.db
			.select()
			.from(aiKeyLimits)
			.where(eq(aiKeyLimits.keyId, created.accessKey.id))
			.get()!;

		return { accessKey: this.toKeyView(keyRow, limRow), key: created.key };
	}

	revokeKey(principal: Principal, keyId: string): void {
		const lim = this.ctx.db
			.select()
			.from(aiKeyLimits)
			.where(and(eq(aiKeyLimits.keyId, keyId), eq(aiKeyLimits.orgId, principal.orgId)))
			.get();
		if (!lim) throw new NotFoundError(`AI key "${keyId}"`);

		this.ctx.accessKeys.revoke(principal, keyId);
		this.ctx.projects.bump(principal.orgId);
	}

	// ---------------------------------------------------------------- Project AI Gateway attachment

	getProjectAttachment(principal: Principal, project: ProjectRow): AiProjectGatewayAttachmentView | null {
		this.ctx.iam.require(principal, 'ai:read', { type: 'project', id: project.id });
		const row = this.ctx.db
			.select()
			.from(aiProjectAttachments)
			.where(eq(aiProjectAttachments.projectId, project.id))
			.get();
		if (!row) return null;
		const lim = this.ctx.db.select().from(aiKeyLimits).where(eq(aiKeyLimits.keyId, row.keyId)).get();
		const keyRow = this.ctx.sqlite
			.query<{ start: string }, [string]>('SELECT start FROM access_keys WHERE id = ?')
			.get(row.keyId);
		return {
			projectId: row.projectId,
			keyId: row.keyId,
			keyStart: keyRow?.start ?? AI_KEY_PREFIX,
			injectOpenaiEnv: row.injectOpenaiEnv,
			baseUrl: this.gatewayBaseUrl(),
			models: lim ? parseJson<string[]>(lim.modelsJson, ['*']) : ['*'],
			createdAt: row.createdAt,
		};
	}

	attachProject(
		principal: Principal,
		project: ProjectRow,
		raw: AiProjectGatewayAttachInput = {},
	): AiProjectGatewayAttachmentView {
		this.assertFeatureEnabled();
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		const input = aiProjectGatewayAttachSchema.parse(raw);

		const existing = this.ctx.db
			.select()
			.from(aiProjectAttachments)
			.where(eq(aiProjectAttachments.projectId, project.id))
			.get();
		if (existing) {
			try {
				this.ctx.accessKeys.revoke(principal, existing.keyId);
			} catch {}
			this.ctx.db.delete(aiProjectAttachments).where(eq(aiProjectAttachments.projectId, project.id)).run();
		}

		const minted = this.createKey(principal, {
			name: `project:${project.slug}`,
			projectId: project.id,
			models: input.models,
			limits: input.limits,
		});
		const sealed = this.ctx.secrets.seal(principal.orgId, minted.key);
		const now = this.ctx.now();

		this.ctx.db
			.insert(aiProjectAttachments)
			.values({
				projectId: project.id,
				orgId: principal.orgId,
				keyId: minted.accessKey.id,
				keySealed: sealed,
				injectOpenaiEnv: input.injectOpenaiEnv,
				createdBy: principal.userId,
				createdAt: now,
				updatedAt: now,
			})
			.run();

		this.ctx.audit.record({
			principal,
			action: 'ai.gateway.attach',
			resource: 'project',
			resourceId: project.id,
			args: { project: project.slug, keyId: minted.accessKey.id, injectOpenaiEnv: input.injectOpenaiEnv },
			result: 'ok',
		});

		this.ctx.projects.bump(principal.orgId);

		return {
			projectId: project.id,
			keyId: minted.accessKey.id,
			keyStart: minted.accessKey.start,
			injectOpenaiEnv: input.injectOpenaiEnv,
			baseUrl: this.gatewayBaseUrl(),
			models: minted.accessKey.models,
			createdAt: now,
		};
	}

	detachProject(principal: Principal, project: ProjectRow): void {
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		const existing = this.ctx.db
			.select()
			.from(aiProjectAttachments)
			.where(eq(aiProjectAttachments.projectId, project.id))
			.get();
		if (!existing) throw new NotFoundError(`AI gateway attachment on "${project.slug}"`);

		try {
			this.ctx.accessKeys.revoke(principal, existing.keyId);
		} catch {}
		this.ctx.db.delete(aiProjectAttachments).where(eq(aiProjectAttachments.projectId, project.id)).run();

		this.ctx.audit.record({
			principal,
			action: 'ai.gateway.detach',
			resource: 'project',
			resourceId: project.id,
			args: { project: project.slug, keyId: existing.keyId },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
	}

	/** Env vars injected at workload activation when AI gateway is attached to a project (AI12). */
	consumerEnv(projectId: string): Record<string, string> {
		const row = this.ctx.db
			.select()
			.from(aiProjectAttachments)
			.where(eq(aiProjectAttachments.projectId, projectId))
			.get();
		if (!row) return {};
		let rawKey: string;
		try {
			rawKey = this.ctx.secrets.open(row.orgId, row.keySealed);
		} catch {
			return {};
		}
		const baseUrl = this.gatewayBaseUrl();
		const env: Record<string, string> = {
			YOAL_AI_URL: baseUrl,
			YOAL_AI_KEY: rawKey,
		};
		if (row.injectOpenaiEnv) {
			env.OPENAI_BASE_URL = baseUrl;
			env.OPENAI_API_KEY = rawKey;
		}
		return env;
	}

	consumerVersion(projectId: string): string {
		const row = this.ctx.db
			.select({ keyId: aiProjectAttachments.keyId, injectOpenaiEnv: aiProjectAttachments.injectOpenaiEnv })
			.from(aiProjectAttachments)
			.where(eq(aiProjectAttachments.projectId, projectId))
			.get();
		if (!row) return '';
		return sha256Hex(`ai-gw:${row.keyId}:${row.injectOpenaiEnv}:${this.ctx.config.contentDomain}`);
	}

	// ---------------------------------------------------------------- Default shared `yoal/nsfw` (AI29)

	/**
	 * Ensure the default shared CPU nudity classifier (`yoal/nsfw`) exists with `idle.mode: 'stop'`
	 * and `status: 'stopped'`, so a fresh install answers `/v1/moderations` on first call while
	 * consuming zero resident RAM when unused (AI29).
	 */
	ensureDefaultSharedNsfw(): { serverId: string; modelId: string } | null {
		if (!featureEnabled(this.ctx.config, 'AI')) return null;

		const entry = findCatalogueEntry(DEFAULT_SHARED_NSFW_CATALOGUE_ID);
		if (!entry) return null;

		const now = this.ctx.now();
		let modelRow = this.ctx.db
			.select()
			.from(aiModels)
			.where(eq(aiModels.catalogueId, entry.id))
			.get();

		if (!modelRow) {
			const modelId = `aim_${newId('').slice(0, 16)}`;
			const manifestHash = computeManifestHash(entry.source, entry.taskManifest ?? null);
			this.ctx.db
				.insert(aiModels)
				.values({
					id: modelId,
					catalogueId: entry.id,
					scope: 'platform',
					orgId: null,
					name: entry.name,
					tasksJson: JSON.stringify(entry.tasks),
					engine: entry.engine,
					sourceJson: JSON.stringify(entry.source),
					format: entry.format,
					bytes: entry.bytes,
					manifestHash,
					profileJson: JSON.stringify(entry.profile),
					optionsJson: JSON.stringify(entry.options),
					licenceJson: JSON.stringify({
						...entry.licence,
						acceptedBy: 'system:default-shared',
						acceptedAt: now,
					}),
					taskManifestJson: entry.taskManifest ? JSON.stringify(entry.taskManifest) : null,
					trustRemoteCode: false,
					status: 'ready',
					createdBy: 'system',
					createdAt: now,
					updatedAt: now,
				})
				.run();
			modelRow = this.ctx.db.select().from(aiModels).where(eq(aiModels.id, modelId)).get()!;
		}

		const existingServer = this.ctx.db
			.select()
			.from(aiServers)
			.where(and(eq(aiServers.scope, 'shared'), eq(aiServers.name, 'nsfw'), isNull(aiServers.deletedAt)))
			.get();
		if (existingServer) {
			return { serverId: existingServer.id, modelId: modelRow.id };
		}

		// Find an online node advertising `ai-servers` (or any online node if none yet).
		const allNodes = this.ctx.db.select().from(nodes).where(eq(nodes.status, 'online')).all();
		const targetNode =
			allNodes.find((n) => {
				const caps = n.capabilitiesJson ? parseJson<string[]>(n.capabilitiesJson, []) : [];
				return caps.includes(AI_SERVERS_CAPABILITY);
			}) ?? allNodes[0];
		if (!targetNode) return null;

		const usedPorts = new Set(
			this.ctx.db
				.select({ hostPort: aiServers.hostPort })
				.from(aiServers)
				.where(and(eq(aiServers.nodeId, targetNode.id), isNull(aiServers.deletedAt)))
				.all()
				.map((r) => r.hostPort)
				.filter((p): p is number => typeof p === 'number'),
		);
		let hostPort = AI_SERVER_PORT_MIN;
		while (usedPorts.has(hostPort) && hostPort <= AI_SERVER_PORT_MAX) hostPort++;
		if (hostPort > AI_SERVER_PORT_MAX) return null;

		const serverId = `${AI_SERVER_ID_PREFIX}${newId('').slice(0, 16)}`;
		this.ctx.db
			.insert(aiServers)
			.values({
				id: serverId,
				scope: 'shared',
				orgId: null,
				projectId: null,
				name: 'nsfw',
				modelId: modelRow.id,
				engine: entry.engine,
				engineVersion: entry.engineVersion,
				nodeId: targetNode.id,
				hostPort,
				memoryMb: entry.profile.minMemoryMb,
				cpus: 2,
				deviceJson: JSON.stringify({ kind: 'cpu' }),
				copies: 1,
				idleJson: JSON.stringify({ mode: 'stop', afterSeconds: 900, coldStartTimeoutSeconds: AI_COLD_START_SECONDS }),
				limitsJson: JSON.stringify({ maxConcurrency: 4 }),
				directJson: JSON.stringify({ private: false, public: false }),
				optionsJson: JSON.stringify(entry.options),
				restartGeneration: 1,
				// Start stopped so fresh installs burn zero RAM until the first /v1/moderations request (Q2).
				status: 'stopped',
				statusReason: 'Scaled to zero (idle.mode = stop)',
				deletedAt: null,
				purgeAt: null,
				purgeRequestedAt: null,
				lastActiveAt: null,
				createdBy: 'system',
				createdAt: now,
				updatedAt: now,
			})
			.run();

		this.reconcileIngressEndpoints();
		return { serverId, modelId: modelRow.id };
	}

	listSharedModels(principal: Principal): AiSharedModelView[] {
		const canRead =
			this.ctx.platformIam.allows(principal, 'platform:ai') ||
			this.ctx.iam.can(principal, 'ai:read', { type: 'org' });
		if (!canRead) this.ctx.iam.require(principal, 'ai:read', { type: 'org' });

		this.ensureDefaultSharedNsfw();

		const sharedRows = this.ctx.db
			.select()
			.from(aiServers)
			.where(and(eq(aiServers.scope, 'shared'), isNull(aiServers.deletedAt)))
			.all();
		if (sharedRows.length === 0) return [];

		const modelIds = [...new Set(sharedRows.map((s) => s.modelId))];
		const modelsById = new Map(
			this.ctx.db
				.select()
				.from(aiModels)
				.where(inArray(aiModels.id, modelIds))
				.all()
				.map((m) => [m.id, m]),
		);
		const orgOverrides = new Map(
			this.ctx.db
				.select()
				.from(aiSharedOrgSettings)
				.where(eq(aiSharedOrgSettings.orgId, principal.orgId))
				.all()
				.map((r) => [r.serverId, r.enabled]),
		);

		return sharedRows.map((row) => {
			const model = modelsById.get(row.modelId);
			const driver = getEngineDriver(row.engine as AiEngineId);
			const idle = parseJson<AiServerIdle>(row.idleJson, {
				mode: 'stop',
				afterSeconds: 900,
				coldStartTimeoutSeconds: AI_COLD_START_SECONDS,
			});
			const enabled = orgOverrides.has(row.id) ? orgOverrides.get(row.id)! : true;
			return {
				serverId: row.id,
				routeName: `yoal/${row.name}`,
				modelName: model?.name ?? row.name,
				engine: row.engine as AiEngineId,
				protocol: driver.protocol,
				tasks: model ? parseJson<AiTask[]>(model.tasksJson, []) : [],
				status: row.status,
				idleMode: idle.mode,
				enabledForOrg: enabled,
				defaultShared: row.name === 'nsfw',
			};
		});
	}

	setSharedOrgEnabled(principal: Principal, raw: AiSharedOrgToggleInput): void {
		if (!this.ctx.platformIam.allows(principal, 'platform:ai')) {
			throw new ForbiddenError('Changing shared AI model access requires platform:ai.');
		}
		const input = aiSharedOrgToggleSchema.parse(raw);
		const server = this.ctx.db
			.select()
			.from(aiServers)
			.where(and(eq(aiServers.id, input.serverId), eq(aiServers.scope, 'shared'), isNull(aiServers.deletedAt)))
			.get();
		if (!server) throw new NotFoundError(`Shared AI model "${input.serverId}"`);

		const orgId = input.orgId ?? principal.orgId;
		const now = this.ctx.now();
		this.ctx.sqlite.run(
			`INSERT INTO ai_shared_org_settings (server_id, org_id, enabled, updated_by, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(server_id, org_id) DO UPDATE SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
			[server.id, orgId, input.enabled ? 1 : 0, principal.userId, now],
		);

		this.ctx.audit.record({
			principal,
			action: 'ai.shared.toggle',
			resource: 'aiServer',
			resourceId: server.id,
			args: { orgId, enabled: input.enabled },
			result: 'ok',
		});
		this.ctx.projects.bump(orgId);
	}

	// ---------------------------------------------------------------- Scale-to-zero (`idle.mode: stop`, AI10)

	/**
	 * Called by `yoal-ai-gateway` (via node-authenticated `/api/agent/ai/wake`) when a request hits
	 * a stopped server. Transitions `stopped` → `starting` and bumps desired state so the target
	 * node starts the container immediately.
	 */
	wakeServer(serverId: string): {
		serverId: string;
		status: string;
		coldStartTimeoutSeconds: number;
	} {
		const row = this.ctx.db
			.select()
			.from(aiServers)
			.where(and(eq(aiServers.id, serverId), isNull(aiServers.deletedAt)))
			.get();
		if (!row) throw new NotFoundError(`AI server "${serverId}"`);

		const idle = parseJson<AiServerIdle>(row.idleJson, {
			mode: 'always',
			afterSeconds: 900,
			coldStartTimeoutSeconds: AI_COLD_START_SECONDS,
		});
		const now = this.ctx.now();

		if (row.status === 'stopped') {
			this.ctx.db
				.update(aiServers)
				.set({
					status: 'starting',
					statusReason: 'Waking on gateway request',
					lastActiveAt: now,
					updatedAt: now,
				})
				.where(eq(aiServers.id, row.id))
				.run();
			this.bumpAllOrgs(row.orgId);
			return { serverId: row.id, status: 'starting', coldStartTimeoutSeconds: idle.coldStartTimeoutSeconds };
		}

		// Touch lastActiveAt on active wake probes so it won't be reaped mid-burst.
		this.ctx.db
			.update(aiServers)
			.set({ lastActiveAt: now })
			.where(eq(aiServers.id, row.id))
			.run();
		return { serverId: row.id, status: row.status, coldStartTimeoutSeconds: idle.coldStartTimeoutSeconds };
	}

	/**
	 * Maintenance sweep (AI10): stop `idle.mode: stop` servers that have seen no traffic for
	 * `afterSeconds`, releasing their host RAM back to the node. One that never came up goes to sleep
	 * too, keeping its reason: the next request then starts it afresh instead of finding it `failed`.
	 */
	reapIdleServers(now = this.ctx.now()): number {
		const rows = this.ctx.db
			.select()
			.from(aiServers)
			.where(and(inArray(aiServers.status, ['ready', 'starting', 'failed']), isNotNull(aiServers.nodeId), isNull(aiServers.deletedAt)))
			.all();

		let stopped = 0;
		for (const row of rows) {
			const idle = parseJson<AiServerIdle>(row.idleJson, {
				mode: 'always',
				afterSeconds: 900,
				coldStartTimeoutSeconds: AI_COLD_START_SECONDS,
			});
			if (idle.mode !== 'stop') continue;
			const last = row.lastActiveAt ?? (row.status === 'ready' ? row.updatedAt : row.createdAt);
			if (now - last < idle.afterSeconds * 1000) continue;

			this.ctx.db
				.update(aiServers)
				.set({
					status: 'stopped',
					statusReason:
						row.status === 'failed' && row.statusReason
							? `Its last start failed: ${row.statusReason}`.slice(0, 500)
							: `Idle for ${idle.afterSeconds}s`,
					updatedAt: now,
				})
				.where(eq(aiServers.id, row.id))
				.run();
			this.bumpAllOrgs(row.orgId);
			stopped++;
		}
		return stopped;
	}

	// ---------------------------------------------------------------- Usage ledger (AI16)

	ingestUsage(raw: AiUsageBatchInput): { ingested: number } {
		const batch = aiUsageBatchSchema.parse(raw);
		if (batch.records.length === 0) return { ingested: 0 };

		const now = this.ctx.now();
		const touchedServers = new Set<string>();
		const touchedKeys = new Set<string>();

		this.ctx.sqlite.transaction(() => {
			for (const rec of batch.records) {
				const hourBucket = Math.floor(rec.hour / 3_600_000) * 3_600_000;
				this.ctx.sqlite.run(
					`INSERT INTO ai_usage_hourly
					  (hour, org_id, project_id, key_id, route, task, requests, errors, cache_hits,
					   input_tokens, output_tokens, cached_tokens, images, pages, audio_seconds,
					   latency_ms_sum, ttft_ms_sum, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(hour, org_id, project_id, key_id, route, task) DO UPDATE SET
					   requests = requests + excluded.requests,
					   errors = errors + excluded.errors,
					   cache_hits = cache_hits + excluded.cache_hits,
					   input_tokens = input_tokens + excluded.input_tokens,
					   output_tokens = output_tokens + excluded.output_tokens,
					   cached_tokens = cached_tokens + excluded.cached_tokens,
					   images = images + excluded.images,
					   pages = pages + excluded.pages,
					   audio_seconds = audio_seconds + excluded.audio_seconds,
					   latency_ms_sum = latency_ms_sum + excluded.latency_ms_sum,
					   ttft_ms_sum = ttft_ms_sum + excluded.ttft_ms_sum,
					   updated_at = excluded.updated_at`,
					[
						hourBucket,
						rec.orgId,
						rec.projectId ?? '',
						rec.keyId ?? '',
						rec.route,
						rec.task,
						rec.requests,
						rec.errors,
						rec.cacheHits,
						rec.inputTokens,
						rec.outputTokens,
						rec.cachedTokens,
						rec.images,
						rec.pages,
						rec.audioSeconds,
						rec.latencyMsSum,
						rec.ttftMsSum,
						now,
					],
				);
				if (rec.serverId) touchedServers.add(rec.serverId);
				if (rec.keyId) touchedKeys.add(rec.keyId);
			}
			for (const serverId of touchedServers) {
				this.ctx.db
					.update(aiServers)
					.set({ lastActiveAt: now })
					.where(eq(aiServers.id, serverId))
					.run();
			}
		})();

		// Budget notices at 80% and 100% of reconciled spend (D461); never fails the ingest.
		try {
			notifyAiBudgets(this.ctx, touchedKeys, now);
		} catch (error) {
			console.error('[ai] budget notices failed:', (error as Error).message);
		}

		return { ingested: batch.records.length };
	}

	/**
	 * Shared RPM/TPM windows (D460): store this gateway's counts for the window and return the
	 * other gateways' sums. `gatewayId` is the authenticated node id, never taken from the body.
	 */
	syncLimitWindows(gatewayId: string, input: AiLimitWindowSync): AiLimitWindowSyncResult {
		return syncAiLimitWindows(this.ctx, gatewayId, input);
	}

	/** Live ingress gateways (online edge nodes), at least 1: what per-node limits are divided by. */
	liveGatewayCount(): number {
		const rows = this.ctx.db.select({ status: nodes.status, mode: nodes.mode }).from(nodes).all();
		return Math.max(1, rows.filter((n) => n.status === 'online' && n.mode === 'edge').length);
	}

	/**
	 * Per-key spend against budgets plus a daily series for the usage page (D462): tokens and
	 * requests today and this month (UTC, the periods budgets use) and the last `days` UTC days of
	 * tokens, oldest first, for every key in the org.
	 */
	keyBudgetUsage(
		principal: Principal,
		options: { days?: number; now?: number } = {},
	): {
		days: number[];
		keys: Array<{
			keyId: string;
			dayTokens: number;
			monthTokens: number;
			dayRequests: number;
			dailyTokens: number[];
			dailyRequests: number[];
		}>;
	} {
		this.ctx.iam.require(principal, 'ai:read', { type: 'org' });
		const now = options.now ?? this.ctx.now();
		const dayCount = Math.min(Math.max(options.days ?? 30, 1), 92);
		const { dayStart, monthStart } = aiBudgetPeriods(now);
		const firstDay = dayStart - (dayCount - 1) * 86_400_000;
		const days = Array.from({ length: dayCount }, (_, i) => firstDay + i * 86_400_000);
		const rows = this.ctx.sqlite
			.query<{ key_id: string; day: number; tokens: number; requests: number }, [string, number]>(
				`SELECT key_id, (hour / 86400000) * 86400000 AS day,
				        SUM(input_tokens + output_tokens) AS tokens, SUM(requests) AS requests
				 FROM ai_usage_hourly WHERE org_id = ? AND key_id != '' AND hour >= ?
				 GROUP BY key_id, day`,
			)
			.all(principal.orgId, Math.min(firstDay, monthStart));
		const byKey = new Map<
			string,
			{ keyId: string; dayTokens: number; monthTokens: number; dayRequests: number; dailyTokens: number[]; dailyRequests: number[] }
		>();
		for (const row of rows) {
			let entry = byKey.get(row.key_id);
			if (!entry) {
				entry = {
					keyId: row.key_id,
					dayTokens: 0,
					monthTokens: 0,
					dayRequests: 0,
					dailyTokens: days.map(() => 0),
					dailyRequests: days.map(() => 0),
				};
				byKey.set(row.key_id, entry);
			}
			if (row.day >= monthStart) entry.monthTokens += row.tokens;
			if (row.day >= dayStart) {
				entry.dayTokens += row.tokens;
				entry.dayRequests += row.requests;
			}
			const index = (row.day - firstDay) / 86_400_000;
			if (index >= 0 && index < dayCount) {
				entry.dailyTokens[index]! += row.tokens;
				entry.dailyRequests[index]! += row.requests;
			}
		}
		return { days, keys: [...byKey.values()] };
	}

	queryUsage(
		principal: Principal,
		options: { from?: number; to?: number; projectId?: string; keyId?: string; route?: string } = {},
	): AiUsageSummaryView {
		this.ctx.iam.require(principal, 'ai:read', { type: 'org' });
		const now = this.ctx.now();
		const to = options.to ?? now;
		const from = options.from ?? to - 30 * 24 * 3_600_000;

		const filters = [
			eq(aiUsageHourly.orgId, principal.orgId),
			gte(aiUsageHourly.hour, from),
			lte(aiUsageHourly.hour, to),
		];
		if (options.projectId) filters.push(eq(aiUsageHourly.projectId, options.projectId));
		if (options.keyId) filters.push(eq(aiUsageHourly.keyId, options.keyId));
		if (options.route) filters.push(eq(aiUsageHourly.route, options.route));

		const rawRows = this.ctx.db
			.select()
			.from(aiUsageHourly)
			.where(and(...filters))
			.all()
			.sort((a, b) => b.hour - a.hour || a.route.localeCompare(b.route));

		const totals = {
			requests: 0,
			errors: 0,
			cacheHits: 0,
			inputTokens: 0,
			outputTokens: 0,
			cachedTokens: 0,
			images: 0,
			pages: 0,
			audioSeconds: 0,
		};

		const rows: AiUsageRowView[] = rawRows.map((r) => {
			totals.requests += r.requests;
			totals.errors += r.errors;
			totals.cacheHits += r.cacheHits;
			totals.inputTokens += r.inputTokens;
			totals.outputTokens += r.outputTokens;
			totals.cachedTokens += r.cachedTokens;
			totals.images += r.images;
			totals.pages += r.pages;
			totals.audioSeconds += r.audioSeconds;
			return {
				hour: r.hour,
				orgId: r.orgId,
				projectId: r.projectId || null,
				keyId: r.keyId || null,
				route: r.route,
				task: r.task as AiTask,
				requests: r.requests,
				errors: r.errors,
				cacheHits: r.cacheHits,
				inputTokens: r.inputTokens,
				outputTokens: r.outputTokens,
				cachedTokens: r.cachedTokens,
				images: r.images,
				pages: r.pages,
				audioSeconds: Number(r.audioSeconds.toFixed(2)),
				avgLatencyMs: r.requests > 0 ? Number((r.latencyMsSum / r.requests).toFixed(1)) : 0,
				avgTtftMs: r.requests > 0 ? Number((r.ttftMsSum / r.requests).toFixed(1)) : 0,
			};
		});
		totals.audioSeconds = Number(totals.audioSeconds.toFixed(2));
		return { from, to, totals, rows };
	}

	formatUsageCsv(summary: AiUsageSummaryView): string {
		const header = 'hour,route,task,project_id,key_id,requests,errors,cache_hits,input_tokens,output_tokens,cached_tokens,images,pages,audio_seconds,avg_latency_ms';
		const lines = summary.rows.map((r) =>
			[
				new Date(r.hour).toISOString(),
				r.route,
				r.task,
				r.projectId ?? '',
				r.keyId ?? '',
				r.requests,
				r.errors,
				r.cacheHits,
				r.inputTokens,
				r.outputTokens,
				r.cachedTokens,
				r.images,
				r.pages,
				r.audioSeconds,
				r.avgLatencyMs,
			].join(','),
		);
		return `${header}\n${lines.join('\n')}\n`;
	}

	// ---------------------------------------------------------------- Desired-state projection (ingress nodes ONLY — Q3)

	/**
	 * Remote AI model servers an ingress node needs a C2/H24 mTLS service endpoint for (docs/AI.md §7.1).
	 * Model servers publish only on their host loopback (`127.0.0.1:<hostPort>`), so an ingress gateway
	 * on a different node dials the server through a local loopback endpoint over the WireGuard overlay.
	 */
	endpointServicesFor(consumerNodeId: string): EndpointService[] {
		if (!featureEnabled(this.ctx.config, 'AI')) return [];
		if (!this.ctx.ingressSet.nodes().includes(consumerNodeId)) return [];
		return this.ctx.db
			.select({ id: aiServers.id, nodeId: aiServers.nodeId, hostPort: aiServers.hostPort })
			.from(aiServers)
			.where(isNull(aiServers.deletedAt))
			.all()
			.filter(
				(row): row is { id: string; nodeId: string; hostPort: number } =>
					typeof row.nodeId === 'string' &&
					row.nodeId !== consumerNodeId &&
					typeof row.hostPort === 'number',
			)
			.map((row) => ({
				kind: 'ai' as const,
				serviceId: row.id,
				upstreamNodeId: row.nodeId,
				upstreamPort: row.hostPort,
			}));
	}

	/** Re-plan every ingress node's cross-node AI service endpoints (mirrors DatabasePublicAccessService). */
	reconcileIngressEndpoints(): void {
		if (!featureEnabled(this.ctx.config, 'AI') || !featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS')) return;
		if (!this.ctx.ingressSet || !this.ctx.endpoints) return;
		for (const nodeId of this.ctx.ingressSet.nodes()) {
			try {
				this.ctx.endpoints.reconcile(null, nodeId);
			} catch (error) {
				console.error('[ai] ingress endpoint reconcile failed:', error);
			}
		}
	}

	desiredForNode(nodeId: string, isIngress: boolean): AiGatewayDesired | null {
		if (!isIngress || !featureEnabled(this.ctx.config, 'AI')) return null;

		// Only the columns read below: placement counts and the private address of a server's node.
		const allNodes = this.ctx.db
			.select({ id: nodes.id, status: nodes.status, mode: nodes.mode, privateAddress: nodes.privateAddress })
			.from(nodes)
			.all();
		const nodesById = new Map(allNodes.map((n) => [n.id, n]));
		const liveIngressCount = Math.max(
			1,
			allNodes.filter((n) => n.status === 'online' && n.mode === 'edge').length,
		);

		const serverRows = this.ctx.db
			.select()
			.from(aiServers)
			.where(isNull(aiServers.deletedAt))
			.all();
		const modelIds = [...new Set(serverRows.map((s) => s.modelId))];
		const modelsById = new Map(
			modelIds.length
				? this.ctx.db
						.select()
						.from(aiModels)
						.where(inArray(aiModels.id, modelIds))
						.all()
						.map((m) => [m.id, m])
				: [],
		);

		const endpointPorts = new Map(
			this.ctx.db
				.select({ serviceId: serviceEndpoints.serviceId, localPort: serviceEndpoints.localPort, role: serviceEndpoints.role })
				.from(serviceEndpoints)
				.where(and(eq(serviceEndpoints.consumerNodeId, nodeId), eq(serviceEndpoints.serviceKind, 'ai')))
				.all()
				.filter((row) => row.role === 'primary')
				.map((row) => [row.serviceId, row.localPort]),
		);

		const disabledShared = new Map<string, string[]>();
		for (const row of this.ctx.db
			.select()
			.from(aiSharedOrgSettings)
			.where(eq(aiSharedOrgSettings.enabled, false))
			.all()) {
			const list = disabledShared.get(row.serverId) ?? [];
			list.push(row.orgId);
			disabledShared.set(row.serverId, list);
		}

		const routes: AiGatewayRoute[] = [];
		const directRoutes: AiGatewayDirectRoute[] = [];
		for (const server of serverRows) {
			if (!server.nodeId || !server.hostPort) continue;
			const model = modelsById.get(server.modelId);
			if (!model) continue;

			const serverNode = nodesById.get(server.nodeId);
			const localEndpointPort = server.nodeId !== nodeId ? endpointPorts.get(server.id) : undefined;
			const upstreamUrl =
				server.nodeId === nodeId
					? `http://127.0.0.1:${server.hostPort}`
					: localEndpointPort !== undefined
						? `http://127.0.0.1:${localEndpointPort}`
						: `http://${serverNode?.privateAddress || '127.0.0.1'}:${server.hostPort}`;
			const idle = parseJson<AiServerIdle>(server.idleJson, {
				mode: 'always',
				afterSeconds: 900,
				coldStartTimeoutSeconds: AI_COLD_START_SECONDS,
			});
			const limits = parseJson<AiServerLimits>(server.limitsJson, { maxConcurrency: 4 });
			const direct = parseJson<AiServerDirect>(server.directJson, { private: true, public: false });
			const driver = getEngineDriver(server.engine as AiEngineId);

			const copyStatus: AiGatewayCopy['status'] =
				server.status === 'ready'
					? 'ready'
					: server.status === 'stopped'
						? 'stopped'
						: server.status === 'failed'
							? 'failed'
							: 'starting';

			const routeName = server.scope === 'shared' ? `yoal/${server.name}` : `${server.orgId}/${server.name}`;
			routes.push({
				routeName,
				shortName: server.name,
				scope: server.scope as 'dedicated' | 'shared',
				orgId: server.orgId,
				serverId: server.id,
				modelName: model.name,
				engine: server.engine as AiEngineId,
				protocol: driver.protocol,
				tasks: parseJson<AiTask[]>(model.tasksJson, ['chat']),
				supportsResponses: server.engine === 'vllm',
				disabledOrgIds: disabledShared.get(server.id) ?? [],
				perOrgConcurrency: server.scope === 'shared' ? 2 : limits.maxConcurrency,
				copies: [
					{
						copyId: server.id,
						serverId: server.id,
						upstreamUrl,
						status: copyStatus,
						idleMode: idle.mode,
						coldStartTimeoutSeconds: idle.coldStartTimeoutSeconds,
						maxConcurrency: limits.maxConcurrency,
					},
				],
			});

			// Dedicated servers with `direct.public === true` get their own host (`aiDirectHost`, AI19–AI20).
			if (server.scope === 'dedicated' && server.orgId && direct.public) {
				directRoutes.push({
					serverId: server.id,
					orgId: server.orgId,
					// Worked out here, not read from the row: rows from before D535 hold a host no certificate covers.
					host: aiDirectHost(server.id, this.ctx.config.contentDomain),
					routeName,
					shortName: server.name,
					engine: server.engine as AiEngineId,
					upstreamUrl,
					nativePaths: [...driver.nativePaths],
					deniedAdminPaths: [...driver.deniedAdminPaths],
					status: copyStatus,
					idleMode: idle.mode,
					coldStartTimeoutSeconds: idle.coldStartTimeoutSeconds,
				});
			}
		}

		// Reconciled spend per key for budget enforcement (AI15).
		const now = this.ctx.now();
		const dayStart = Math.floor(now / 86_400_000) * 86_400_000;
		const monthStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);

		// Month spend per key, summed in SQL so only one row per key crosses into JS.
		const spendByKey = new Map<string, { dayTokens: number; monthTokens: number; dayReqs: number }>();
		const spendRows = this.ctx.sqlite
			.query<{ key_id: string; month_tokens: number | null; day_tokens: number | null; day_reqs: number | null }, [number, number, number]>(
				`SELECT key_id, SUM(input_tokens + output_tokens) AS month_tokens,
				        SUM(CASE WHEN hour >= ? THEN input_tokens + output_tokens ELSE 0 END) AS day_tokens,
				        SUM(CASE WHEN hour >= ? THEN requests ELSE 0 END) AS day_reqs
				 FROM ai_usage_hourly WHERE hour >= ? AND key_id != '' GROUP BY key_id`,
			)
			.all(dayStart, dayStart, monthStart);
		for (const row of spendRows) {
			spendByKey.set(row.key_id, {
				dayTokens: row.day_tokens ?? 0,
				monthTokens: row.month_tokens ?? 0,
				dayReqs: row.day_reqs ?? 0,
			});
		}

		const limitRows = this.ctx.db.select().from(aiKeyLimits).all();
		const limitsById = new Map(limitRows.map((l) => [l.keyId, l]));
		// Every org's policy rows in one query, newest first, so each key resolves without its own query.
		const policiesByOrg = new Map<string, Array<typeof aiPolicies.$inferSelect>>();
		if (this.products) {
			for (const policy of this.ctx.db.select().from(aiPolicies).orderBy(desc(aiPolicies.updatedAt)).all()) {
				const list = policiesByOrg.get(policy.orgId);
				if (list) list.push(policy);
				else policiesByOrg.set(policy.orgId, [policy]);
			}
		}
		const rawKeys = this.ctx.sqlite
			.query<AccessKeyJoinedRow, []>(
				`SELECT id, org_id, name, prefix, start, hash, hash_scheme, allowed_cidrs, expires_at, last_used_at, revoked_at, created_at
				 FROM access_keys WHERE prefix = '${AI_KEY_PREFIX}' AND revoked_at IS NULL`,
			)
			.all();

		const keys: AiGatewayKey[] = [];
		for (const row of rawKeys) {
			const lim = limitsById.get(row.id);
			if (!lim) continue;
			const spend = spendByKey.get(row.id);
			const policy = this.products
				? effectivePolicyFromRows(policiesByOrg.get(row.org_id) ?? [], lim.projectId, row.id)
				: undefined;
			keys.push({
				id: row.id,
				orgId: row.org_id,
				projectId: lim.projectId,
				hash: row.hash,
				hashScheme: row.hash_scheme === 'better-auth' ? 'better-auth' : 'sha256',
				models: parseJson<string[]>(lim.modelsJson, ['*']),
				allowedCidrs: parseJson<string[]>(row.allowed_cidrs, []),
				expiresAt: row.expires_at,
				limits: {
					rpm: lim.rpm,
					tpm: lim.tpm,
					maxConcurrency: lim.maxConcurrency,
					dailyTokenBudget: lim.dailyTokenBudget,
					monthlyTokenBudget: lim.monthlyTokenBudget,
					dailyRequestBudget: lim.dailyRequestBudget,
					maxRequestBytes: lim.maxRequestBytes,
				},
				...(policy ? { policy } : {}),
				spentTokensToday: spend?.dayTokens ?? 0,
				spentTokensMonth: spend?.monthTokens ?? 0,
				spentRequestsToday: spend?.dayReqs ?? 0,
			});
		}

		const providers = this.providers ? this.providers.desiredProviders() : [];
		const aliases = this.providers ? this.providers.desiredAliases() : [];

		// Omit aiGateway from desired state on fleets with no AI servers, providers, aliases or keys yet.
		if (routes.length === 0 && providers.length === 0 && aliases.length === 0 && keys.length === 0) {
			return null;
		}

		let jwks: Array<Record<string, unknown>> = [];
		try {
			jwks = this.ctx.signingKeys.jwks('workload');
		} catch {}

		const payload = {
			host: `ai.${this.ctx.config.contentDomain}`,
			gatewayCount: liveIngressCount,
			controlOrigin: this.ctx.config.platformOrigin,
			jwks,
			routes,
			directRoutes,
			providers,
			aliases,
			keys,
		};
		const digest = sha256Hex(JSON.stringify(payload));
		return { ...payload, digest };
	}

	// ---------------------------------------------------------------- internals

	private bumpAllOrgs(orgId: string | null): void {
		if (orgId) {
			this.ctx.projects.bump(orgId);
			return;
		}
		this.ctx.projects.bump('platform');
	}

	private toKeyView(row: AccessKeyJoinedRow, lim: typeof aiKeyLimits.$inferSelect): AiKeyView {
		return {
			id: row.id,
			orgId: row.org_id,
			projectId: lim.projectId,
			name: row.name,
			prefix: row.prefix,
			start: row.start,
			models: parseJson<string[]>(lim.modelsJson, ['*']),
			limits: {
				rpm: lim.rpm,
				tpm: lim.tpm,
				maxConcurrency: lim.maxConcurrency,
				dailyTokenBudget: lim.dailyTokenBudget,
				monthlyTokenBudget: lim.monthlyTokenBudget,
				dailyRequestBudget: lim.dailyRequestBudget,
				maxRequestBytes: lim.maxRequestBytes,
			},
			allowedCidrs: parseJson<string[]>(row.allowed_cidrs, []),
			expiresAt: row.expires_at,
			lastUsedAt: row.last_used_at,
			revokedAt: row.revoked_at,
			createdAt: row.created_at,
		};
	}
}
