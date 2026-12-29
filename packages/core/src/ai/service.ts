import { and, eq, inArray, isNotNull, isNull, lte, ne, or } from 'drizzle-orm';
import {
	aiModels,
	aiNodeModelCache,
	aiServerAttachments,
	aiServers,
	nodes,
	projects,
	workloads,
} from '@yoal/db';
import {
	AI_COLD_START_SECONDS,
	AI_MODEL_ID_PREFIX,
	AI_SERVER_ID_PREFIX,
	AI_SERVER_PORT_MAX,
	AI_SERVER_PORT_MIN,
	AI_SERVERS_CAPABILITY,
	aiCatalogue,
	aiCatalogueEnableSchema,
	aiModelCreateSchema,
	aiServerAlias,
	aiDirectHost,
	aiServerAttachSchema,
	aiServerCreateSchema,
	aiServerDirectUrl,
	aiServerEnvNames,
	aiServerExposeSchema,
	aiServerUpdateSchema,
	aiSharedServerCreateSchema,
	defaultAiEnvPrefix,
	findCatalogueEntry,
	isAiServerId,
	orgNetworkName,
	type AiCatalogueEnableInput,
	type AiCatalogueEntryView,
	type AiEngineId,
	type AiEngineOptions,
	type AiModelCacheEntry,
	type AiModelCreateInput,
	type AiModelFormat,
	type AiModelLicence,
	type AiModelProfile,
	type AiModelScope,
	type AiModelSource,
	type AiModelStatus,
	type AiModelView,
	type AiServerAttachInput,
	type AiServerAttachmentView,
	type AiServerCreateInput,
	type AiServerDevice,
	type AiServerDirect,
	type AiServerExposeInput,
	type AiServerIdle,
	type AiServerLimits,
	type AiServerScope,
	type AiServerStatus,
	type AiServerUpdateInput,
	type AiServerView,
	type AiSharedServerCreateInput,
	type AiStandby,
	type AiTask,
	type Permission,
	type Principal,
	type ResourceRef,
	type WorkloadActivation,
	type WorkloadDesired,
	type WorkloadRuntime,
	type WorkloadStatus,
} from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import { ConflictError, CoreError, ForbiddenError, NotFoundError, ValidationError } from '../errors.ts';
import { resolvePlacement, type PlacementCandidate } from '../placement.ts';
import type { ProjectRow } from '../projects.ts';
import { isFunctionTier } from '../runtime-tier.ts';
import { newId, parseJson, sha256Hex } from '../util.ts';
import { assertSafeModelFiles, computeManifestHash, getEngineDriver } from './engines.ts';
import { AiGatewayService } from './gateway.ts';
import { AiProductService } from './products.ts';
import { AiWorkRunner } from './work.ts';
import { AiProviderService } from './providers.ts';

export type AiModelRow = typeof aiModels.$inferSelect;
export type AiServerRow = typeof aiServers.$inferSelect;

const ACTIVE_SERVER_STATUSES: AiServerStatus[] = ['pending', 'pulling', 'starting', 'ready'];

/**
 * Managed AI models and model servers (docs/AI.md, N1).
 *
 * Mirrors BrokerService's lifecycle: platform catalogue + org models, warm-cache-aware placement
 * via `resolvePlacement`, memory admission via `reservedByNode()` + `QuotaService`, desired-state
 * workloads (`ais_*`), private direct-access project attachments (`YOAL_AI_<NAME>_URL`), and
 * soft delete with node-side purge.
 */
/** Engines whose images Yoal builds and publishes (docker/yoal-tasks*, docker/yoal-whisper). */
const FIRST_PARTY_ENGINES: ReadonlySet<string> = new Set(['yoal-tasks', 'yoal-tasks-docling', 'whisper']);

/**
 * Third-party engine versions that never served a request, so servers pinned to them move to the
 * driver's default (D531): llama.cpp `b5400` is a tag that was never published (Yoal ran whatever
 * `server` pointed at), and TEI 1.7 crashes on CPUs without AVX-512.
 */
const UNUSABLE_ENGINE_VERSIONS: Partial<Record<AiEngineId, readonly string[]>> = {
	'llama.cpp': ['b5400'],
	tei: ['1.7'],
};

export class AiService {
	readonly gateway: AiGatewayService;
	readonly providers: AiProviderService;
	readonly products: AiProductService;
	/** Runs queued batch jobs and upload checks (docs/AI.md §9.4). */
	readonly work: AiWorkRunner;

	constructor(private readonly ctx: CoreContext) {
		this.providers = new AiProviderService(ctx);
		this.products = new AiProductService(ctx);
		this.work = new AiWorkRunner(ctx);
		this.gateway = new AiGatewayService(ctx, this.providers, this.products);
	}

	isAiServerId(id: string): boolean {
		return isAiServerId(id);
	}

	private assertFeatureEnabled(): void {
		if (!featureEnabled(this.ctx.config, 'AI')) {
			throw new CoreError('AI_DISABLED', 'AI model servers are disabled on this platform (YOAL_FEATURE_AI=0).', 503);
		}
	}

	// ---------------------------------------------------------------- catalogue & models

	listCatalogue(principal: Principal): AiCatalogueEntryView[] {
		const canRead =
			this.ctx.platformIam.allows(principal, 'platform:ai') ||
			this.ctx.iam.can(principal, 'ai:read', { type: 'org' }) ||
			this.ctx.iam.can(principal, 'aiModel:read', { type: 'org' });
		if (!canRead) {
			this.ctx.iam.require(principal, 'ai:read', { type: 'org' });
		}

		const enabledRows = this.ctx.db
			.select()
			.from(aiModels)
			.where(and(eq(aiModels.scope, 'platform'), isNotNull(aiModels.catalogueId)))
			.all();
		const byCatalogueId = new Map(enabledRows.map((row) => [row.catalogueId!, row]));

		return aiCatalogue.map((entry) => {
			const row = byCatalogueId.get(entry.id);
			const licence = row ? parseJson<AiModelLicence>(row.licenceJson, entry.licence) : null;
			return {
				...entry,
				enabled: Boolean(row && row.status === 'ready'),
				modelId: row?.id ?? null,
				enabledAt: licence?.acceptedAt ?? row?.createdAt ?? null,
				acceptedBy: licence?.acceptedBy ?? row?.createdBy ?? null,
			};
		});
	}

	enableCatalogueEntry(
		principal: Principal,
		idOrName: string,
		raw: AiCatalogueEnableInput = {},
	): AiModelView {
		this.assertFeatureEnabled();
		if (!this.ctx.platformIam.allows(principal, 'platform:ai')) {
			throw new ForbiddenError('Enabling platform AI catalogue models requires platform:ai.');
		}
		const input = aiCatalogueEnableSchema.parse(raw);
		const entry = findCatalogueEntry(idOrName);
		if (!entry) throw new NotFoundError(`AI catalogue entry "${idOrName}"`);

		assertSafeModelFiles(entry.format, entry.source);

		if (entry.licence.commercialUse === 'conditional' && entry.licence.conditions.length > 0) {
			const accepted = new Set(input.acceptedConditions);
			const missing = entry.licence.conditions.filter((c) => !accepted.has(c));
			if (missing.length > 0) {
				throw new ValidationError(
					`Model "${entry.name}" has conditional licence terms that must be explicitly accepted: ${missing.join('; ')}`,
				);
			}
		}

		const now = Date.now();
		const manifestHash = computeManifestHash(entry.source, entry.taskManifest ?? null);
		const licence: AiModelLicence = {
			...entry.licence,
			acceptedBy: principal.userId,
			acceptedAt: now,
		};

		const existing = this.ctx.db
			.select()
			.from(aiModels)
			.where(eq(aiModels.catalogueId, entry.id))
			.get();

		if (existing) {
			this.ctx.db
				.update(aiModels)
				.set({
					tasksJson: JSON.stringify(entry.tasks),
					engine: entry.engine,
					sourceJson: JSON.stringify(entry.source),
					format: entry.format,
					bytes: entry.bytes,
					manifestHash,
					profileJson: JSON.stringify(entry.profile),
					optionsJson: JSON.stringify(entry.options),
					licenceJson: JSON.stringify(licence),
					taskManifestJson: entry.taskManifest ? JSON.stringify(entry.taskManifest) : null,
					status: 'ready',
					updatedAt: now,
				})
				.where(eq(aiModels.id, existing.id))
				.run();

			this.ctx.audit.record({
				principal,
				action: 'ai.catalogue.enable',
				resource: 'aiModel',
				resourceId: existing.id,
				args: { catalogueId: entry.id, name: entry.name, licence: licence.spdx ?? licence.custom },
				result: 'ok',
			});

			const updated = this.ctx.db.select().from(aiModels).where(eq(aiModels.id, existing.id)).get()!;
			return this.toModelView(updated);
		}

		const id = `${AI_MODEL_ID_PREFIX}${newId('').slice(0, 16)}`;
		this.ctx.db
			.insert(aiModels)
			.values({
				id,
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
				licenceJson: JSON.stringify(licence),
				taskManifestJson: entry.taskManifest ? JSON.stringify(entry.taskManifest) : null,
				trustRemoteCode: false,
				status: 'ready',
				createdBy: principal.userId,
				createdAt: now,
				updatedAt: now,
			})
			.run();

		this.ctx.audit.record({
			principal,
			action: 'ai.catalogue.enable',
			resource: 'aiModel',
			resourceId: id,
			args: { catalogueId: entry.id, name: entry.name, licence: licence.spdx ?? licence.custom },
			result: 'ok',
		});

		const row = this.ctx.db.select().from(aiModels).where(eq(aiModels.id, id)).get()!;
		return this.toModelView(row);
	}

	/**
	 * Refresh enabled catalogue models from the catalogue this release ships. A model row copies
	 * its entry when it is enabled, so a corrected entry (a weights file the engine cannot load, a
	 * new revision) would otherwise never reach the servers running it: the new manifest hash moves
	 * their desired state and each node fetches the new weights and restarts the server on its own.
	 * A row whose licence terms changed is left alone: a person has to accept new terms.
	 *
	 * When an entry moved to another engine, its servers move with it, in place: same name, address,
	 * port and keys, because the weights and the engine only work as a pair. Servers of a first-party
	 * engine (an image Yoal builds and publishes) also move to the catalogue's `engineVersion`, so a
	 * fixed image reaches them without a redeploy. Third-party versions stay pinned per server, except
	 * the ones in `UNUSABLE_ENGINE_VERSIONS`. Returns how many model and server rows changed.
	 */
	syncCatalogueModels(): number {
		const rows = this.ctx.db.select().from(aiModels).where(isNotNull(aiModels.catalogueId)).all();
		const licenceTerms = (licence: Partial<AiModelLicence>): string => {
			const { acceptedBy: _by, acceptedAt: _at, ...terms } = licence;
			return JSON.stringify(terms, Object.keys(terms).sort());
		};
		let changed = 0;
		for (const row of rows) {
			const entry = findCatalogueEntry(row.catalogueId!);
			if (!entry) continue;
			const stored = parseJson<Partial<AiModelLicence>>(row.licenceJson, {});
			if (licenceTerms(stored) !== licenceTerms(entry.licence)) continue;
			const next = {
				tasksJson: JSON.stringify(entry.tasks),
				engine: entry.engine,
				sourceJson: JSON.stringify(entry.source),
				format: entry.format,
				bytes: entry.bytes,
				manifestHash: computeManifestHash(entry.source, entry.taskManifest ?? null),
				profileJson: JSON.stringify(entry.profile),
				optionsJson: JSON.stringify(entry.options),
				taskManifestJson: entry.taskManifest ? JSON.stringify(entry.taskManifest) : null,
			};
			const same = (Object.keys(next) as (keyof typeof next)[]).every((key) => row[key] === next[key]);
			if (!same) {
				this.ctx.db
					.update(aiModels)
					.set({ ...next, updatedAt: Date.now() })
					.where(eq(aiModels.id, row.id))
					.run();
				changed += 1;
			}
			const relocated = this.ctx.db
				.select()
				.from(aiServers)
				.where(and(eq(aiServers.modelId, row.id), ne(aiServers.engine, entry.engine), isNull(aiServers.deletedAt)))
				.all();
			for (const server of relocated) {
				this.ctx.db
					.update(aiServers)
					.set({
						engine: entry.engine,
						engineVersion: entry.engineVersion,
						optionsJson: JSON.stringify(entry.options),
						memoryMb: Math.max(server.memoryMb, entry.profile.minMemoryMb),
						updatedAt: Date.now(),
					})
					.where(eq(aiServers.id, server.id))
					.run();
			}
			changed += relocated.length;
			if (FIRST_PARTY_ENGINES.has(entry.engine)) {
				const moved = this.ctx.db
					.update(aiServers)
					.set({ engineVersion: entry.engineVersion, updatedAt: Date.now() })
					.where(
						and(
							eq(aiServers.modelId, row.id),
							eq(aiServers.engine, entry.engine),
							ne(aiServers.engineVersion, entry.engineVersion),
							isNull(aiServers.deletedAt),
						),
					)
					.returning({ id: aiServers.id })
					.all();
				changed += moved.length;
			}
		}
		// Every server, an organisation's own models included.
		for (const [engine, versions] of Object.entries(UNUSABLE_ENGINE_VERSIONS))
			changed += this.ctx.db
				.update(aiServers)
				.set({ engineVersion: getEngineDriver(engine as AiEngineId).defaultVersion, updatedAt: Date.now() })
				.where(and(eq(aiServers.engine, engine), inArray(aiServers.engineVersion, [...versions]), isNull(aiServers.deletedAt)))
				.returning({ id: aiServers.id })
				.all().length;
		// The built-in moderation server was created with a 30-second limit no cold start could meet.
		for (const server of this.ctx.db
			.select({ id: aiServers.id, idleJson: aiServers.idleJson })
			.from(aiServers)
			.where(and(eq(aiServers.createdBy, 'system'), isNull(aiServers.deletedAt)))
			.all()) {
			const idle = parseJson<AiServerIdle | null>(server.idleJson, null);
			if (!idle || idle.coldStartTimeoutSeconds >= AI_COLD_START_SECONDS) continue;
			this.ctx.db
				.update(aiServers)
				.set({ idleJson: JSON.stringify({ ...idle, coldStartTimeoutSeconds: AI_COLD_START_SECONDS }), updatedAt: Date.now() })
				.where(eq(aiServers.id, server.id))
				.run();
			changed += 1;
		}
		if (changed > 0) this.ctx.projects.bump();
		return changed;
	}

	listModels(principal: Principal): AiModelView[] {
		const canRead =
			this.ctx.iam.can(principal, 'aiModel:read', { type: 'org' }) ||
			this.ctx.iam.can(principal, 'ai:read', { type: 'org' });
		if (!canRead) this.ctx.iam.require(principal, 'aiModel:read', { type: 'org' });

		return this.ctx.db
			.select()
			.from(aiModels)
			.where(or(eq(aiModels.scope, 'platform'), eq(aiModels.orgId, principal.orgId)))
			.all()
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((row) => this.toModelView(row));
	}

	getModel(principal: Principal, idOrName: string): AiModelView {
		const canRead =
			this.ctx.iam.can(principal, 'aiModel:read', { type: 'org' }) ||
			this.ctx.iam.can(principal, 'ai:read', { type: 'org' });
		if (!canRead) this.ctx.iam.require(principal, 'aiModel:read', { type: 'org' });
		const row = this.resolveModelRow(principal.orgId, idOrName);
		return this.toModelView(row);
	}

	createOrgModel(principal: Principal, raw: AiModelCreateInput): AiModelView {
		this.assertFeatureEnabled();
		this.ctx.iam.require(principal, 'aiModel:create', { type: 'org' });
		const input = aiModelCreateSchema.parse(raw);

		const driver = getEngineDriver(input.engine);
		if (!driver.formats.includes(input.format)) {
			throw new ValidationError(
				`Engine "${input.engine}" does not support format "${input.format}". Supported: ${driver.formats.join(', ')}.`,
			);
		}
		assertSafeModelFiles(input.format, input.source);

		const duplicate = this.ctx.db
			.select({ id: aiModels.id })
			.from(aiModels)
			.where(and(eq(aiModels.scope, 'org'), eq(aiModels.orgId, principal.orgId), eq(aiModels.name, input.name)))
			.get();
		if (duplicate) throw new ConflictError(`Model "${input.name}" already exists in this organisation.`);

		const bytes =
			input.bytes ??
			(input.source.kind === 'oci'
				? 0
				: input.source.files.reduce((sum, f) => sum + f.bytes, 0));
		// Org-scoped cache salt ensures org weights are never shared across orgs on any node (AI6).
		const manifestHash = computeManifestHash(input.source, {
			orgId: principal.orgId,
			...(input.taskManifest ?? {}),
		});
		const now = Date.now();
		const id = `${AI_MODEL_ID_PREFIX}${newId('').slice(0, 16)}`;

		this.ctx.db
			.insert(aiModels)
			.values({
				id,
				catalogueId: null,
				scope: 'org',
				orgId: principal.orgId,
				name: input.name,
				tasksJson: JSON.stringify(input.tasks),
				engine: input.engine,
				sourceJson: JSON.stringify(input.source),
				format: input.format,
				bytes,
				manifestHash,
				profileJson: JSON.stringify(input.profile),
				optionsJson: JSON.stringify(input.options ?? {}),
				licenceJson: JSON.stringify({
					...input.licence,
					acceptedBy: principal.userId,
					acceptedAt: now,
				}),
				taskManifestJson: input.taskManifest ? JSON.stringify(input.taskManifest) : null,
				trustRemoteCode: false,
				status: 'ready',
				createdBy: principal.userId,
				createdAt: now,
				updatedAt: now,
			})
			.run();

		this.ctx.audit.record({
			principal,
			action: 'aiModel.create',
			resource: 'aiModel',
			resourceId: id,
			args: { name: input.name, engine: input.engine, format: input.format },
			result: 'ok',
		});

		const row = this.ctx.db.select().from(aiModels).where(eq(aiModels.id, id)).get()!;
		return this.toModelView(row);
	}

	/**
	 * Platform admin deploys any enabled platform model as a shared CPU model (`yoal/<name>`, N5).
	 * Shared servers default to `idle.mode: 'stop'` and gateway-only access (AI9).
	 */
	createSharedServer(principal: Principal, raw: AiSharedServerCreateInput): AiServerView {
		this.assertFeatureEnabled();
		if (!this.ctx.platformIam.allows(principal, 'platform:ai')) {
			throw new ForbiddenError('Deploying a shared AI model requires platform:ai.');
		}
		const input = aiSharedServerCreateSchema.parse(raw);
		const model = this.ctx.db
			.select()
			.from(aiModels)
			.where(
				and(
					eq(aiModels.scope, 'platform'),
					or(eq(aiModels.id, input.model), eq(aiModels.name, input.model)),
				),
			)
			.get();
		if (!model) {
			throw new NotFoundError(`Platform AI model "${input.model}"`);
		}

		const duplicate = this.ctx.db
			.select({ id: aiServers.id })
			.from(aiServers)
			.where(and(eq(aiServers.scope, 'shared'), eq(aiServers.name, input.name), isNull(aiServers.deletedAt)))
			.get();
		if (duplicate) {
			throw new ConflictError(`Shared AI server "yoal/${input.name}" already exists.`);
		}

		const profile = parseJson<AiModelProfile>(model.profileJson, { devices: ['cpu'], minMemoryMb: 512 });
		const driver = getEngineDriver(model.engine as AiEngineId);
		const memoryMb = input.memoryMb ?? profile.minMemoryMb;
		if (memoryMb < profile.minMemoryMb) {
			throw new ValidationError(`Memory (${memoryMb} MB) is below model minimum (${profile.minMemoryMb} MB).`);
		}
		const cpus = input.cpus ?? 2;
		const idle: AiServerIdle = {
			mode: input.idle?.mode ?? 'stop',
			afterSeconds: input.idle?.afterSeconds ?? 900,
			coldStartTimeoutSeconds: input.idle?.coldStartTimeoutSeconds ?? AI_COLD_START_SECONDS,
		};
		if (idle.mode === 'sleep') {
			throw new ValidationError('GPU sleep mode ships in phase N6; use "stop" or "always".');
		}
		const limits: AiServerLimits = {
			maxConcurrency: input.limits?.maxConcurrency ?? 4,
			...(input.limits?.maxModelLen ? { maxModelLen: input.limits.maxModelLen } : {}),
		};

		const nodeId = this.place(input.nodeId ?? 'auto', memoryMb, model.manifestHash);
		const hostPort = this.allocatePort(nodeId);
		const id = `${AI_SERVER_ID_PREFIX}${newId('').slice(0, 16)}`;
		const now = this.ctx.now();

		this.ctx.db
			.insert(aiServers)
			.values({
				id,
				scope: 'shared',
				orgId: null,
				projectId: null,
				name: input.name,
				modelId: model.id,
				engine: model.engine,
				engineVersion: driver.defaultVersion,
				nodeId,
				hostPort,
				memoryMb,
				cpus,
				deviceJson: JSON.stringify({ kind: 'cpu' }),
				copies: 1,
				idleJson: JSON.stringify(idle),
				limitsJson: JSON.stringify(limits),
				directJson: JSON.stringify({ private: false, public: false }),
				optionsJson: model.optionsJson,
				restartGeneration: 1,
				status: idle.mode === 'stop' ? 'stopped' : 'pending',
				statusReason: idle.mode === 'stop' ? 'Scaled to zero (idle.mode = stop)' : null,
				deletedAt: null,
				purgeAt: null,
				purgeRequestedAt: null,
				createdBy: principal.userId,
				createdAt: now,
				updatedAt: now,
			})
			.run();

		this.ctx.audit.record({
			principal,
			action: 'ai.shared.create',
			resource: 'aiServer',
			resourceId: id,
			args: { route: `yoal/${input.name}`, model: model.name, nodeId, memoryMb, idleMode: idle.mode },
			result: 'ok',
		});
		this.gateway.reconcileIngressEndpoints();
		this.ctx.projects.bump('platform');

		const created = this.ctx.db.select().from(aiServers).where(eq(aiServers.id, id)).get()!;
		return this.toServerView(created);
	}

	/**
	 * Toggle public direct access on a dedicated server (`aiDirectHost`, AI19–AI20).
	 * Requires `aiServer:expose` permission (step-up gated at REST; never exposed over MCP).
	 */
	setServerPublicDirect(principal: Principal, nameOrId: string, raw: AiServerExposeInput): AiServerView {
		this.assertFeatureEnabled();
		const row = this.requireServerRow(principal, nameOrId);
		if (row.scope !== 'dedicated') {
			throw new ValidationError('Shared models are gateway-only and cannot be exposed for direct access (AI9).');
		}
		this.requireServerPermission(principal, 'aiServer:expose', row);
		const input = aiServerExposeSchema.parse(raw);

		const currentDirect = parseJson<AiServerDirect>(row.directJson, { private: true, public: false });
		const publicHost = input.public ? aiDirectHost(row.id, this.ctx.config.contentDomain) : undefined;
		const nextDirect: AiServerDirect = {
			...currentDirect,
			public: input.public,
			...(publicHost ? { host: publicHost } : { host: undefined }),
		};

		this.ctx.db
			.update(aiServers)
			.set({
				directJson: JSON.stringify(nextDirect),
				updatedAt: this.ctx.now(),
			})
			.where(eq(aiServers.id, row.id))
			.run();

		this.ctx.audit.record({
			principal,
			action: 'aiServer.expose',
			resource: 'aiServer',
			resourceId: row.id,
			args: { name: row.name, public: input.public, host: publicHost ?? null },
			result: 'ok',
		});
		if (row.orgId) this.ctx.projects.bump(row.orgId);

		const updated = this.ctx.db.select().from(aiServers).where(eq(aiServers.id, row.id)).get()!;
		return this.toServerView(updated);
	}

	deleteOrgModel(principal: Principal, idOrName: string): void {
		const row = this.ctx.db
			.select()
			.from(aiModels)
			.where(
				and(
					eq(aiModels.scope, 'org'),
					eq(aiModels.orgId, principal.orgId),
					or(eq(aiModels.id, idOrName), eq(aiModels.name, idOrName)),
				),
			)
			.get();
		if (!row) throw new NotFoundError(`Org AI model "${idOrName}"`);
		this.ctx.iam.require(principal, 'aiModel:delete', { type: 'aiModel', id: row.id });

		const inUse = this.ctx.db
			.select({ id: aiServers.id, name: aiServers.name })
			.from(aiServers)
			.where(and(eq(aiServers.modelId, row.id), isNull(aiServers.deletedAt)))
			.get();
		if (inUse) {
			throw new ConflictError(
				`Model "${row.name}" is used by active AI server "${inUse.name}". Delete the server first.`,
			);
		}

		this.ctx.db.delete(aiModels).where(eq(aiModels.id, row.id)).run();
		this.ctx.audit.record({
			principal,
			action: 'aiModel.delete',
			resource: 'aiModel',
			resourceId: row.id,
			args: { name: row.name },
			result: 'ok',
		});
	}

	// ---------------------------------------------------------------- model servers

	listServers(principal: Principal, options: { includeDeleted?: boolean } = {}): AiServerView[] {
		const filters = [eq(aiServers.orgId, principal.orgId)];
		if (!options.includeDeleted) filters.push(isNull(aiServers.deletedAt));

		const scope = this.ctx.iam.scopeFilter(principal, 'aiServer:read');
		const orgWide = scope === 'all' && this.ctx.iam.can(principal, 'aiServer:read', { type: 'org' });

		return this.ctx.db
			.select()
			.from(aiServers)
			.where(and(...filters))
			.all()
			.filter((row) => orgWide || this.canServerPermission(principal, 'aiServer:read', row))
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((row) => this.toServerView(row));
	}

	getServer(principal: Principal, nameOrId: string, options: { includeDeleted?: boolean } = {}): AiServerView {
		const row = this.requireServerRow(principal, nameOrId, options);
		this.requireServerPermission(principal, 'aiServer:read', row);
		return this.toServerView(row);
	}

	createServer(principal: Principal, raw: AiServerCreateInput): AiServerView {
		this.assertFeatureEnabled();
		this.ctx.iam.require(principal, 'aiServer:create', { type: 'org' });
		const input = aiServerCreateSchema.parse(raw);

		const existing = this.ctx.db
			.select({ id: aiServers.id })
			.from(aiServers)
			.where(
				and(
					eq(aiServers.orgId, principal.orgId),
					eq(aiServers.name, input.name),
					isNull(aiServers.deletedAt),
				),
			)
			.get();
		if (existing) throw new ConflictError(`AI server "${input.name}" already exists.`);

		const model = this.resolveModelRow(principal.orgId, input.model);
		if (model.status !== 'ready') {
			throw new ValidationError(`Model "${model.name}" is "${model.status}" and cannot be served.`);
		}

		const device: AiServerDevice = input.device ?? { kind: 'cpu' };
		if (device.kind === 'gpu') {
			throw new ValidationError(
				'GPU model servers ship in phase N6 once GPU device claims (CAPACITY A7) land. Select device.kind = "cpu".',
			);
		}

		const profile = parseJson<AiModelProfile>(model.profileJson, {
			devices: ['cpu'],
			minMemoryMb: 512,
		});
		if (!profile.devices.includes('cpu')) {
			throw new ValidationError(`Model "${model.name}" requires GPU hardware and cannot run on CPU.`);
		}

		const driver = getEngineDriver(model.engine as AiEngineId);
		if (!driver.devices.includes('cpu')) {
			throw new ValidationError(`Engine "${model.engine}" does not support CPU execution.`);
		}

		const memoryMb = input.memoryMb ?? profile.recommendedMemoryMb ?? profile.minMemoryMb;
		if (memoryMb < profile.minMemoryMb) {
			throw new ValidationError(
				`Model "${model.name}" requires at least ${profile.minMemoryMb} MB memory (requested ${memoryMb} MB).`,
			);
		}
		const cpus = input.cpus ?? Math.min(8, profile.cpuThreadsHint ?? 2);
		const mergedOptions: AiEngineOptions = {
			...parseJson<AiEngineOptions>(model.optionsJson, {}),
			...(input.options ?? {}),
		};
		const limits: AiServerLimits = {
			maxConcurrency: input.limits?.maxConcurrency ?? 4,
			...(input.limits?.maxModelLen ? { maxModelLen: input.limits.maxModelLen } : {}),
			...(input.limits?.maxBatchTokens ? { maxBatchTokens: input.limits.maxBatchTokens } : {}),
		};
		const idle: AiServerIdle = {
			mode: input.idle?.mode ?? 'always',
			afterSeconds: input.idle?.afterSeconds ?? 900,
			coldStartTimeoutSeconds: input.idle?.coldStartTimeoutSeconds ?? AI_COLD_START_SECONDS,
		};
		const direct: AiServerDirect = {
			private: true,
			public: false,
		};

		// Validate engine rendering upfront so invalid options fail before placement/DB writes.
		driver.render({
			modelName: model.name,
			modelDir: `/models/${model.name}`,
			tasks: parseJson<AiTask[]>(model.tasksJson, []),
			engineVersion: driver.defaultVersion,
			device: 'cpu',
			cpus,
			memoryMb,
			maxConcurrency: limits.maxConcurrency,
			maxModelLen: limits.maxModelLen,
			options: mergedOptions,
		});

		let attachProject: ProjectRow | null = null;
		if (input.project) {
			const proj = this.ctx.projects.requireRow(principal, input.project);
			this.ctx.iam.require(principal, 'project:update', { type: 'project', id: proj.id });
			attachProject = proj;
		}

		// Co-locate with attached project if given, otherwise prefer a node with a warm model cache.
		const requestedNode = input.nodeId ?? (attachProject ? this.coLocateNode(attachProject) : 'auto');
		const nodeId = this.place(requestedNode, memoryMb, model.manifestHash);
		this.ctx.quota.assertCanAdmitMemory(principal.orgId, attachProject?.id ?? null, memoryMb);

		const hostPort = this.allocatePort(nodeId);
		const id = `${AI_SERVER_ID_PREFIX}${newId('').slice(0, 16)}`;
		const now = Date.now();
		const envPrefix = input.envPrefix ?? defaultAiEnvPrefix(input.name);

		this.ctx.sqlite.transaction(() => {
			this.ctx.db
				.insert(aiServers)
				.values({
					id,
					scope: 'dedicated',
					orgId: principal.orgId,
					projectId: attachProject?.id ?? null,
					name: input.name,
					modelId: model.id,
					engine: model.engine,
					engineVersion: driver.defaultVersion,
					nodeId,
					hostPort,
					memoryMb,
					cpus,
					deviceJson: JSON.stringify(device),
					copies: 1,
					idleJson: JSON.stringify(idle),
					limitsJson: JSON.stringify(limits),
					directJson: JSON.stringify(direct),
					optionsJson: JSON.stringify(mergedOptions),
					restartGeneration: 1,
					status: 'pending',
					statusReason: null,
					deletedAt: null,
					purgeAt: null,
					purgeRequestedAt: null,
					createdBy: principal.userId,
					createdAt: now,
					updatedAt: now,
				})
				.run();

			if (attachProject) {
				this.insertAttachment(id, attachProject, envPrefix);
			}
		})();

		this.ctx.audit.record({
			principal,
			action: 'aiServer.create',
			resource: 'aiServer',
			resourceId: id,
			args: {
				name: input.name,
				model: model.name,
				engine: model.engine,
				nodeId,
				memoryMb,
				cpus,
				...(attachProject ? { project: attachProject.slug, envPrefix } : {}),
			},
			result: 'ok',
		});

		this.gateway.reconcileIngressEndpoints();
		this.ctx.projects.bump(principal.orgId);
		const created = this.ctx.db.select().from(aiServers).where(eq(aiServers.id, id)).get()!;
		return this.toServerView(created);
	}

	updateServer(principal: Principal, nameOrId: string, raw: AiServerUpdateInput): AiServerView {
		const row = this.requireServerRow(principal, nameOrId);
		this.requireServerPermission(principal, 'aiServer:update', row);
		const input = aiServerUpdateSchema.parse(raw);

		const model = this.ctx.db.select().from(aiModels).where(eq(aiModels.id, row.modelId)).get();
		const profile = model
			? parseJson<AiModelProfile>(model.profileJson, { devices: ['cpu'], minMemoryMb: 256 })
			: { devices: ['cpu' as const], minMemoryMb: 256 };

		const nextMemory = input.memoryMb ?? row.memoryMb;
		if (nextMemory < profile.minMemoryMb) {
			throw new ValidationError(`Memory cannot be below the model minimum of ${profile.minMemoryMb} MB.`);
		}
		const deltaMb = nextMemory - row.memoryMb;
		if (deltaMb > 0 && row.orgId) {
			this.ctx.quota.assertCanAdmitMemory(row.orgId, row.projectId, deltaMb);
		}

		const currentIdle = parseJson<AiServerIdle>(row.idleJson, {
			mode: 'always',
			afterSeconds: 900,
			coldStartTimeoutSeconds: AI_COLD_START_SECONDS,
		});
		const nextIdle: AiServerIdle = {
			...currentIdle,
			...(input.idle ?? {}),
		};
		if (nextIdle.mode === 'sleep') {
			throw new ValidationError('GPU sleep mode ships in phase N6; use "always" or "stop".');
		}

		const currentLimits = parseJson<AiServerLimits>(row.limitsJson, { maxConcurrency: 4 });
		const nextLimits: AiServerLimits = { ...currentLimits, ...(input.limits ?? {}) };

		const currentDirect = parseJson<AiServerDirect>(row.directJson, { private: true, public: false });
		const nextDirect: AiServerDirect = {
			...currentDirect,
			...(input.direct?.private !== undefined ? { private: input.direct.private } : {}),
		};

		this.ctx.db
			.update(aiServers)
			.set({
				memoryMb: nextMemory,
				cpus: input.cpus ?? row.cpus,
				idleJson: JSON.stringify(nextIdle),
				limitsJson: JSON.stringify(nextLimits),
				directJson: JSON.stringify(nextDirect),
				updatedAt: Date.now(),
			})
			.where(eq(aiServers.id, row.id))
			.run();

		this.ctx.audit.record({
			principal,
			action: 'aiServer.update',
			resource: 'aiServer',
			resourceId: row.id,
			args: { name: row.name, memoryMb: nextMemory, cpus: input.cpus ?? row.cpus },
			result: 'ok',
		});

		if (row.orgId) this.ctx.projects.bump(row.orgId);
		const updated = this.ctx.db.select().from(aiServers).where(eq(aiServers.id, row.id)).get()!;
		return this.toServerView(updated);
	}

	restartServer(principal: Principal, nameOrId: string): AiServerView {
		const row = this.requireServerRow(principal, nameOrId);
		this.requireServerPermission(principal, 'aiServer:update', row);

		this.ctx.db
			.update(aiServers)
			.set({
				restartGeneration: row.restartGeneration + 1,
				status: 'starting',
				updatedAt: Date.now(),
			})
			.where(eq(aiServers.id, row.id))
			.run();

		this.ctx.audit.record({
			principal,
			action: 'aiServer.restart',
			resource: 'aiServer',
			resourceId: row.id,
			args: { name: row.name },
			result: 'ok',
		});

		if (row.orgId) this.ctx.projects.bump(row.orgId);
		const updated = this.ctx.db.select().from(aiServers).where(eq(aiServers.id, row.id)).get()!;
		return this.toServerView(updated);
	}

	deleteServer(principal: Principal, nameOrId: string, options: { purge?: boolean } = {}): void {
		const row = this.requireServerRow(principal, nameOrId, { includeDeleted: options.purge });
		this.requireServerPermission(principal, 'aiServer:delete', row);

		const attached = this.attachmentsForServer(row.id);
		if (attached.length > 0) {
			throw new ConflictError(
				`AI server "${row.name}" is still attached to ${attached.map((a) => a.projectSlug).join(', ')}. Detach it first.`,
			);
		}

		const now = Date.now();
		if (options.purge || !row.nodeId) {
			this.ctx.db
				.update(aiServers)
				.set({
					deletedAt: row.deletedAt ?? now,
					purgeAt: now,
					purgeRequestedAt: now,
					status: 'deleting',
					updatedAt: now,
				})
				.where(eq(aiServers.id, row.id))
				.run();
		} else {
			this.ctx.db
				.update(aiServers)
				.set({
					deletedAt: now,
					purgeAt: now + this.ctx.policies.trashMs(),
					status: 'deleting',
					updatedAt: now,
				})
				.where(eq(aiServers.id, row.id))
				.run();
		}

		this.ctx.audit.record({
			principal,
			action: options.purge ? 'aiServer.purge' : 'aiServer.delete',
			resource: 'aiServer',
			resourceId: row.id,
			args: { name: row.name },
			result: 'ok',
		});

		this.gateway.reconcileIngressEndpoints();
		if (row.orgId) this.ctx.projects.bump(row.orgId);
	}

	// ---------------------------------------------------------------- private direct-access attachments

	attachments(principal: Principal, project: ProjectRow): AiServerAttachmentView[] {
		this.ctx.iam.require(principal, 'aiServer:read', { type: 'project', id: project.id });
		return this.attachmentsForProject(project.id);
	}

	attach(
		principal: Principal,
		project: ProjectRow,
		raw: AiServerAttachInput,
	): { attachment: AiServerAttachmentView; warning: string | null } {
		const input = aiServerAttachSchema.parse(raw);
		const row = this.requireServerRow(principal, input.server);
		this.requireServerPermission(principal, 'aiServer:update', row);
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });

		const direct = parseJson<AiServerDirect>(row.directJson, { private: true, public: false });
		if (!direct.private) {
			throw new ValidationError(`Private direct access is disabled on AI server "${row.name}".`);
		}

		const envPrefix = input.envPrefix ?? defaultAiEnvPrefix(row.name);
		const existing = this.ctx.db
			.select()
			.from(aiServerAttachments)
			.where(eq(aiServerAttachments.projectId, project.id))
			.all();

		if (existing.some((a) => a.serverId === row.id)) {
			throw new ConflictError(`AI server "${row.name}" is already attached to "${project.slug}".`);
		}
		if (existing.some((a) => a.envPrefix === envPrefix)) {
			throw new ConflictError(
				`"${project.slug}" already uses env prefix ${envPrefix}. Pick another, e.g. ${envPrefix}_2.`,
			);
		}

		const pinned = (() => {
			try {
				return this.ctx.workloads.attachmentNode(project.id);
			} catch {
				return null;
			}
		})();
		if (pinned && row.nodeId && pinned !== row.nodeId) {
			throw new ValidationError(
				`"${project.slug}" is already attached to services on another node. Private direct attachments must share a node.`,
			);
		}
		if (row.nodeId) {
			const conflict = this.placementConflict(project, row.nodeId);
			if (conflict) throw new ValidationError(conflict);
		}

		this.insertAttachment(row.id, project, envPrefix);

		this.ctx.audit.record({
			principal,
			action: 'aiServer.attach',
			resource: 'aiServer',
			resourceId: row.id,
			args: { name: row.name, project: project.slug, envPrefix },
			result: 'ok',
		});

		this.ctx.projects.bump(principal.orgId);

		const workloadNode = this.ctx.db
			.select({ nodeId: workloads.nodeId })
			.from(workloads)
			.where(eq(workloads.projectId, project.id))
			.get()?.nodeId;
		const warning =
			workloadNode && row.nodeId && workloadNode !== row.nodeId
				? `"${project.slug}" currently runs on another node. Redeploy it to move next to "${row.name}"; until then it gets no ${envPrefix}_URL.`
				: workloadNode
					? null
					: `"${project.slug}" has no running workload yet. Its next deploy is placed next to "${row.name}".`;

		const attachment = this.attachmentsForProject(project.id).find((a) => a.envPrefix === envPrefix)!;
		return { attachment, warning };
	}

	detach(principal: Principal, project: ProjectRow, serverName: string): void {
		const row = this.requireServerRow(principal, serverName, { includeDeleted: true });
		this.requireServerPermission(principal, 'aiServer:update', row);
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });

		const res = this.ctx.sqlite.run(
			'DELETE FROM ai_server_attachments WHERE server_id = ? AND project_id = ?',
			[row.id, project.id],
		);
		if (res.changes === 0) {
			throw new NotFoundError(`Attachment of AI server "${serverName}" to "${project.slug}"`);
		}

		this.ctx.audit.record({
			principal,
			action: 'aiServer.detach',
			resource: 'aiServer',
			resourceId: row.id,
			args: { name: serverName, project: project.slug },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
	}

	// ---------------------------------------------------------------- workload & node integration

	requiredNode(projectId: string): string | null {
		const nodeIds = [
			...new Set(
				this.liveAttachmentRows(projectId)
					.map(({ server }) => server.nodeId)
					.filter((id): id is string => Boolean(id)),
			),
		];
		if (nodeIds.length > 1) {
			throw new ValidationError('Attached AI servers live on different nodes; detach one so they share a node.');
		}
		return nodeIds[0] ?? null;
	}

	placementConflict(project: ProjectRow, nodeId: string): string | null {
		if (project.placement === 'auto' || project.placement === nodeId) return null;
		if (project.placement === 'edge' && this.ctx.workloads.edgeNode() === nodeId) return null;
		const node = this.ctx.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, nodeId)).get();
		return `"${project.slug}" is placed on "${project.placement}" but the AI server runs on "${node?.name ?? nodeId}". Set placement to "auto" or that node.`;
	}

	consumerEnv(projectId: string, nodeId: string | null, runtime: WorkloadRuntime): Record<string, string> {
		const env: Record<string, string> = {
			...this.gateway.consumerEnv(projectId),
		};
		for (const item of this.resolveForConsumer(projectId, nodeId, runtime)) {
			const names = aiServerEnvNames(item.envPrefix);
			env[names.url] = aiServerDirectUrl(item.host, item.port);
			env[names.host] = item.host;
			env[names.port] = String(item.port);
			env[names.model] = item.modelName;
		}
		return env;
	}

	consumerVersion(projectId: string, nodeId: string | null, runtime: WorkloadRuntime): string {
		const gwVer = this.gateway.consumerVersion(projectId);
		const items = this.resolveForConsumer(projectId, nodeId, runtime);
		const directVer = items.length === 0 ? '' : sha256Hex(JSON.stringify(items));
		return [gwVer, directVer].filter(Boolean).join(':');
	}

	/** Live servers on a node with their model and what their engine should run. */
	private renderedServers(nodeId: string) {
		const rows = this.ctx.db
			.select()
			.from(aiServers)
			.where(and(eq(aiServers.nodeId, nodeId), isNull(aiServers.deletedAt)))
			.all();
		if (rows.length === 0) return [];

		const modelIds = [...new Set(rows.map((r) => r.modelId))];
		const modelsById = new Map(
			this.ctx.db
				.select()
				.from(aiModels)
				.where(inArray(aiModels.id, modelIds))
				.all()
				.map((m) => [m.id, m]),
		);

		return rows.flatMap((row) => {
			const model = modelsById.get(row.modelId);
			if (!row.hostPort || !model) return [];
			const idle = parseJson<AiServerIdle>(row.idleJson, {
				mode: 'always',
				afterSeconds: 900,
				coldStartTimeoutSeconds: AI_COLD_START_SECONDS,
			});
			const limits = parseJson<AiServerLimits>(row.limitsJson, { maxConcurrency: 4 });
			const modelOptions = parseJson<AiEngineOptions>(model.optionsJson, {});
			const rendered = getEngineDriver(row.engine as AiEngineId).render({
				modelName: model.name,
				modelDir: `/models/${model.name}`,
				tasks: parseJson<AiTask[]>(model.tasksJson, []),
				engineVersion: row.engineVersion,
				device: 'cpu',
				cpus: row.cpus,
				memoryMb: row.memoryMb,
				maxConcurrency: limits.maxConcurrency,
				maxModelLen: limits.maxModelLen,
				options: {
					...parseJson<AiEngineOptions>(row.optionsJson, {}),
					// Facts about the weights, not choices of this server: its copy goes stale when the
					// catalogue ships other files.
					modelFile: modelOptions.modelFile,
					voicesFile: modelOptions.voicesFile,
					pooling: modelOptions.pooling,
				},
			});
			return [
				{
					row: { ...row, hostPort: row.hostPort },
					model,
					rendered,
					source: parseJson<AiModelSource | null>(model.sourceJson, null),
					taskManifest: model.taskManifestJson
						? parseJson<Record<string, unknown> | null>(model.taskManifestJson, null)
						: null,
					// Asleep: absent from the desired workloads until a request wakes it (N2).
					asleep: row.status === 'stopped' && idle.mode === 'stop',
				},
			];
		});
	}

	/** Sleeping servers of a node, so it keeps (or fetches) what a wake-up needs. */
	standbyForNode(nodeId: string): AiStandby[] {
		return this.renderedServers(nodeId)
			.filter((server) => server.asleep)
			.slice(0, 200)
			.map(({ row, model, rendered, source, taskManifest }) => ({
				id: row.id,
				image: rendered.image,
				manifestHash: model.manifestHash,
				// The built-in moderation server exists on every install; most never call it.
				prefetch: row.createdBy !== 'system' || row.lastActiveAt !== null,
				...(source ? { source } : {}),
				...(taskManifest ? { taskManifest } : {}),
			}));
	}

	desiredForNode(nodeId: string): WorkloadDesired[] {
		const orgNetworks = featureEnabled(this.ctx.config, 'ORG_NETWORKS');
		const out: WorkloadDesired[] = [];

		for (const { row, model, rendered, source, taskManifest, asleep } of this.renderedServers(nodeId)) {
			if (asleep) continue;
			const activationVersion = sha256Hex(
				JSON.stringify({
					id: row.id,
					modelId: row.modelId,
					manifestHash: model.manifestHash,
					image: rendered.image,
					args: rendered.args,
					env: rendered.env,
					memoryMb: row.memoryMb,
					cpus: row.cpus,
					restartGeneration: row.restartGeneration,
				}),
			);

			out.push({
				id: row.id,
				projectId: row.projectId ?? row.id,
				projectSlug: `ai-${row.name}`,
				deploymentId: row.id,
				release: model.manifestHash,
				runtime: 'container',
				status: 'running',
				upstream: `127.0.0.1:${row.hostPort}`,
				image: rendered.image,
				port: row.hostPort,
				healthPath: rendered.readinessPath,
				readinessPath: rendered.readinessPath,
				memoryMb: row.memoryMb,
				cpus: row.cpus,
				socketActivation: false,
				env: {},
				secrets: [],
				dataSizeMb: null,
				activationVersion,
				...(orgNetworks && row.orgId
					? { orgId: row.orgId, networkName: orgNetworkName(row.orgId) }
					: {}),
				aiServer: {
					engine: row.engine as AiEngineId,
					engineVersion: row.engineVersion,
					modelName: model.name,
					manifestHash: model.manifestHash,
					containerPort: rendered.containerPort,
					readinessPath: rendered.readinessPath,
					args: rendered.args,
					engineEnv: rendered.env,
					...(rendered.shmSizeMb ? { shmSizeMb: rendered.shmSizeMb } : {}),
					...(source ? { source } : {}),
					...(taskManifest ? { taskManifest } : {}),
				},
			});
		}
		return out;
	}

	activation(nodeId: string, serverId: string): WorkloadActivation {
		const row = this.ctx.db
			.select()
			.from(aiServers)
			.where(and(eq(aiServers.id, serverId), eq(aiServers.nodeId, nodeId), isNull(aiServers.deletedAt)))
			.get();
		if (!row) throw new NotFoundError(`AI server "${serverId}" on node "${nodeId}"`);
		const desired = this.desiredForNode(nodeId).find((w) => w.id === serverId);
		return {
			workloadId: row.id,
			activationVersion: desired?.activationVersion ?? sha256Hex(`${row.id}:${row.restartGeneration}`),
			env: {},
			files: {},
		};
	}

	applyHeartbeat(
		nodeId: string,
		reports: ReadonlyArray<{ id: string; status: WorkloadStatus; reason?: string }> | undefined,
	): void {
		if (!reports?.length) return;
		const byId = new Map(reports.filter((r) => isAiServerId(r.id)).map((r) => [r.id, r]));
		if (byId.size === 0) return;

		const rows = this.ctx.db
			.select()
			.from(aiServers)
			.where(and(eq(aiServers.nodeId, nodeId), isNull(aiServers.deletedAt)))
			.all();

		const now = Date.now();
		for (const row of rows) {
			const rep = byId.get(row.id);
			if (!rep) continue;
			// Put to sleep here: the node may still report the engine it is about to stop, and believing
			// that would wake the server again. Only a request does (`wakeServer`).
			const idle = parseJson<Partial<AiServerIdle>>(row.idleJson, {});
			if (row.status === 'stopped' && idle.mode === 'stop') continue;
			// `stopped` from a node is an engine between two starts. A server that should sleep is not
			// in its desired state, so it never reports one.
			const next: AiServerStatus =
				rep.status === 'running' ? 'ready' : rep.status === 'failed' ? 'failed' : 'starting';
			const reason =
				next === 'ready' ? null : (rep.reason?.slice(0, 500) ?? (row.status === next ? row.statusReason : null));
			if (row.status !== next || row.statusReason !== reason) {
				this.ctx.db
					.update(aiServers)
					.set({ status: next, statusReason: reason, updatedAt: now })
					.where(eq(aiServers.id, row.id))
					.run();
			}
		}
	}

	applyModelCache(nodeId: string, entries: readonly AiModelCacheEntry[] | undefined): void {
		if (!entries) return;
		const now = Date.now();
		this.ctx.sqlite.transaction(() => {
			this.ctx.db.delete(aiNodeModelCache).where(eq(aiNodeModelCache.nodeId, nodeId)).run();
			for (const entry of entries) {
				this.ctx.db
					.insert(aiNodeModelCache)
					.values({
						nodeId,
						manifestHash: entry.manifestHash,
						bytes: entry.bytes,
						lastUsedAt: entry.lastUsedAt,
						updatedAt: now,
					})
					.run();
			}
		})();
	}

	purgesForNode(nodeId: string): string[] {
		return this.ctx.db
			.select({ id: aiServers.id })
			.from(aiServers)
			.where(
				and(
					eq(aiServers.nodeId, nodeId),
					isNotNull(aiServers.deletedAt),
					isNotNull(aiServers.purgeRequestedAt),
				),
			)
			.all()
			.map((r) => r.id);
	}

	requestExpiredPurges(now = Date.now()): number {
		const expired = this.ctx.db
			.select({ id: aiServers.id, orgId: aiServers.orgId })
			.from(aiServers)
			.where(
				and(
					isNotNull(aiServers.deletedAt),
					isNotNull(aiServers.purgeAt),
					isNull(aiServers.purgeRequestedAt),
					lte(aiServers.purgeAt, now),
				),
			)
			.all();
		if (expired.length === 0) return 0;

		const orgs = new Set<string>();
		for (const row of expired) {
			this.ctx.db
				.update(aiServers)
				.set({ purgeRequestedAt: now, updatedAt: now })
				.where(eq(aiServers.id, row.id))
				.run();
			if (row.orgId) orgs.add(row.orgId);
		}
		for (const orgId of orgs) this.ctx.projects.bump(orgId);
		return expired.length;
	}

	applyPurged(nodeId: string, ids: readonly string[]): void {
		const valid = ids.filter((id) => isAiServerId(id));
		if (valid.length === 0) return;
		this.ctx.sqlite.transaction(() => {
			for (const id of valid) {
				const row = this.ctx.db
					.select({ id: aiServers.id })
					.from(aiServers)
					.where(and(eq(aiServers.id, id), eq(aiServers.nodeId, nodeId), isNotNull(aiServers.deletedAt)))
					.get();
				if (!row) continue;
				this.ctx.db.delete(aiServerAttachments).where(eq(aiServerAttachments.serverId, id)).run();
				this.ctx.db.delete(aiServers).where(eq(aiServers.id, id)).run();
			}
		})();
	}

	/**
	 * Move servers whose node is gone (D533). A model server keeps nothing but a cache of its weights,
	 * so it starts somewhere else by itself; without this it stayed `starting` on the deleted node for
	 * good. One that fits nowhere says so and is tried again on every maintenance pass. Returns how
	 * many rows changed.
	 */
	rehomeServers(): number {
		const known = new Set(this.ctx.db.select({ id: nodes.id }).from(nodes).all().map((node) => node.id));
		const lost = this.ctx.db
			.select()
			.from(aiServers)
			.all()
			.filter((row) => !row.nodeId || !known.has(row.nodeId));
		let changed = 0;
		for (const row of lost) {
			if (row.deletedAt) {
				// Nobody is left to confirm the purge, and there is nothing to purge.
				if (!row.purgeRequestedAt) continue;
				this.ctx.sqlite.transaction(() => {
					this.ctx.db.delete(aiServerAttachments).where(eq(aiServerAttachments.serverId, row.id)).run();
					this.ctx.db.delete(aiServers).where(eq(aiServers.id, row.id)).run();
				})();
				changed += 1;
				continue;
			}
			const model = this.ctx.db.select().from(aiModels).where(eq(aiModels.id, row.modelId)).get();
			if (!model) continue;
			const asleep =
				row.status === 'stopped' && parseJson<Partial<AiServerIdle>>(row.idleJson, {}).mode === 'stop';
			let next: Partial<typeof aiServers.$inferInsert>;
			try {
				const nodeId = this.placeNear(this.attachedAppNode(row.id), row.memoryMb, model.manifestHash);
				next = {
					nodeId,
					hostPort: this.allocatePort(nodeId),
					...(asleep ? {} : { status: 'pending', statusReason: 'Moved here because its node was removed' }),
				};
			} catch (error) {
				const why = error instanceof Error ? error.message : String(error);
				next = {
					nodeId: null,
					status: 'failed',
					statusReason: `Its node was removed and it fits on no other one: ${why}`.slice(0, 500),
				};
				if (row.nodeId === null && row.statusReason === next.statusReason) continue;
			}
			this.ctx.db
				.update(aiServers)
				.set({ ...next, updatedAt: Date.now() })
				.where(eq(aiServers.id, row.id))
				.run();
			changed += 1;
		}
		if (changed > 0) {
			this.gateway.reconcileIngressEndpoints();
			this.ctx.projects.bump();
		}
		return changed;
	}

	/** The preferred node when it fits there, any other one otherwise. */
	private placeNear(preferred: string | null, memoryMb: number, manifestHash: string): string {
		if (preferred) {
			try {
				return this.place(preferred, memoryMb, manifestHash);
			} catch {}
		}
		return this.place('auto', memoryMb, manifestHash);
	}

	/** Where an app attached to this server runs: private access only works on the same node. */
	private attachedAppNode(serverId: string): string | null {
		return (
			this.ctx.db
				.select({ nodeId: workloads.nodeId })
				.from(aiServerAttachments)
				.innerJoin(workloads, eq(workloads.projectId, aiServerAttachments.projectId))
				.where(eq(aiServerAttachments.serverId, serverId))
				.get()?.nodeId ?? null
		);
	}

	reservedByNode(): Map<string, number> {
		const totals = new Map<string, number>();
		const rows = this.ctx.db
			.select({ nodeId: aiServers.nodeId, memoryMb: aiServers.memoryMb, status: aiServers.status })
			.from(aiServers)
			.where(isNull(aiServers.deletedAt))
			.all();
		for (const row of rows) {
			if (!row.nodeId) continue;
			if (!ACTIVE_SERVER_STATUSES.includes(row.status as AiServerStatus)) continue;
			totals.set(row.nodeId, (totals.get(row.nodeId) ?? 0) + row.memoryMb);
		}
		return totals;
	}

	reservedMemoryForOrg(orgId: string, projectId?: string | null): number {
		const filters = [eq(aiServers.orgId, orgId), isNull(aiServers.deletedAt)];
		if (projectId) filters.push(eq(aiServers.projectId, projectId));
		return this.ctx.db
			.select({ memoryMb: aiServers.memoryMb, status: aiServers.status })
			.from(aiServers)
			.where(and(...filters))
			.all()
			.filter((r) => ACTIVE_SERVER_STATUSES.includes(r.status as AiServerStatus))
			.reduce((sum, r) => sum + r.memoryMb, 0);
	}

	countByNode(): Map<string, number> {
		const counts = new Map<string, number>();
		const rows = this.ctx.db
			.select({ nodeId: aiServers.nodeId })
			.from(aiServers)
			.where(isNull(aiServers.deletedAt))
			.all();
		for (const row of rows) {
			if (!row.nodeId) continue;
			counts.set(row.nodeId, (counts.get(row.nodeId) ?? 0) + 1);
		}
		return counts;
	}

	// ---------------------------------------------------------------- internals

	private resolveModelRow(orgId: string, idOrName: string): AiModelRow {
		// Org model takes precedence over platform model when names collide.
		const orgMatch = this.ctx.db
			.select()
			.from(aiModels)
			.where(
				and(
					eq(aiModels.scope, 'org'),
					eq(aiModels.orgId, orgId),
					or(eq(aiModels.id, idOrName), eq(aiModels.name, idOrName)),
				),
			)
			.get();
		if (orgMatch) return orgMatch;

		const platformMatch = this.ctx.db
			.select()
			.from(aiModels)
			.where(
				and(
					eq(aiModels.scope, 'platform'),
					or(eq(aiModels.id, idOrName), eq(aiModels.name, idOrName), eq(aiModels.catalogueId, idOrName)),
				),
			)
			.get();
		if (platformMatch) return platformMatch;

		const catalogueEntry = findCatalogueEntry(idOrName);
		if (catalogueEntry) {
			throw new ValidationError(
				`Catalogue model "${catalogueEntry.name}" is not enabled yet. Enable it first in AI → Models or via "yoal ai models enable ${catalogueEntry.id}".`,
			);
		}
		throw new NotFoundError(`AI model "${idOrName}"`);
	}

	private requireServerRow(
		principal: Principal,
		nameOrId: string,
		options: { includeDeleted?: boolean } = {},
	): AiServerRow {
		let row = this.ctx.db
			.select()
			.from(aiServers)
			.where(
				and(
					eq(aiServers.orgId, principal.orgId),
					or(eq(aiServers.name, nameOrId), eq(aiServers.id, nameOrId)),
				),
			)
			.get();
		if (!row && this.ctx.platformIam.allows(principal, 'platform:ai')) {
			row = this.ctx.db
				.select()
				.from(aiServers)
				.where(
					and(
						eq(aiServers.scope, 'shared'),
						or(eq(aiServers.name, nameOrId), eq(aiServers.id, nameOrId)),
					),
				)
				.get();
		}
		if (!row || (row.deletedAt && !options.includeDeleted)) {
			throw new NotFoundError(`AI server "${nameOrId}"`);
		}
		return row;
	}

	private serverResources(row: AiServerRow): ResourceRef[] {
		const refs: ResourceRef[] = [{ type: 'aiServer', id: row.id }];
		if (row.projectId) refs.push({ type: 'aiServer', id: row.id, projectId: row.projectId });
		for (const att of this.attachmentsForServer(row.id)) {
			refs.push({ type: 'aiServer', id: row.id, projectId: att.projectId });
		}
		return refs;
	}

	private canServerPermission(principal: Principal, permission: Permission, row: AiServerRow): boolean {
		if (row.scope === 'shared') {
			if (this.ctx.platformIam.allows(principal, 'platform:ai')) return true;
			return permission === 'ai:read' && this.ctx.iam.can(principal, 'ai:read', { type: 'org' });
		}
		return this.serverResources(row).some((ref) => this.ctx.iam.can(principal, permission, ref));
	}

	private requireServerPermission(principal: Principal, permission: Permission, row: AiServerRow): void {
		if (!this.canServerPermission(principal, permission, row)) {
			this.ctx.iam.require(principal, permission, { type: 'aiServer', id: row.id });
		}
	}

	private coLocateNode(project: ProjectRow): string {
		try {
			const pinned = this.ctx.workloads.attachmentNode(project.id);
			if (pinned) return pinned;
		} catch {}
		const workload = this.ctx.db
			.select({ nodeId: workloads.nodeId })
			.from(workloads)
			.where(eq(workloads.projectId, project.id))
			.get();
		if (workload?.nodeId) return workload.nodeId;
		return project.placement || 'auto';
	}

	private place(requested: string, memoryMb: number, manifestHash: string): string {
		const rawCandidates = this.ctx.workloads.placementCandidates();
		const eligible = rawCandidates.filter((c) => {
			const nodeRow = this.ctx.db
				.select({ capabilitiesJson: nodes.capabilitiesJson })
				.from(nodes)
				.where(eq(nodes.id, c.id))
				.get();
			const caps = nodeRow?.capabilitiesJson ? parseJson<string[]>(nodeRow.capabilitiesJson, []) : [];
			return caps.includes(AI_SERVERS_CAPABILITY);
		});
		if (eligible.length === 0) {
			throw new ValidationError(
				'No online node advertises the "ai-servers" capability yet. Update a compute node to run AI model servers.',
			);
		}

		// Warm-cache preference (§6.2): if placement is automatic and a warm node fits, prefer it.
		if (requested === 'auto') {
			const warmIds = new Set(
				this.ctx.db
					.select({ nodeId: aiNodeModelCache.nodeId })
					.from(aiNodeModelCache)
					.where(eq(aiNodeModelCache.manifestHash, manifestHash))
					.all()
					.map((r) => r.nodeId),
			);
			const warmCandidates: PlacementCandidate[] = eligible.filter((c) => warmIds.has(c.id));
			if (warmCandidates.length > 0) {
				const warmDecision = resolvePlacement({
					runtime: 'container',
					requested: 'auto',
					memoryMb,
					edgeNodeId: this.ctx.workloads.edgeNode(),
					candidates: warmCandidates,
				});
				if (warmDecision.ok) return warmDecision.nodeId;
			}
		}

		const decision = resolvePlacement({
			runtime: 'container',
			requested,
			memoryMb,
			edgeNodeId: this.ctx.workloads.edgeNode(),
			candidates: eligible,
		});
		if (!decision.ok) {
			throw new ValidationError(decision.message.replace('this app reserves', 'this AI server reserves'), decision.freeByNode);
		}
		return decision.nodeId;
	}

	private allocatePort(nodeId: string): number {
		const used = new Set(
			this.ctx.db
				.select({ hostPort: aiServers.hostPort })
				.from(aiServers)
				.where(and(eq(aiServers.nodeId, nodeId), isNull(aiServers.deletedAt)))
				.all()
				.map((r) => r.hostPort)
				.filter((p): p is number => typeof p === 'number'),
		);
		for (let port = AI_SERVER_PORT_MIN; port <= AI_SERVER_PORT_MAX; port++) {
			if (!used.has(port)) return port;
		}
		throw new CoreError('AI_PORTS_EXHAUSTED', `No free AI server ports left on node "${nodeId}".`, 507);
	}

	private insertAttachment(serverId: string, project: ProjectRow, envPrefix: string): void {
		this.ctx.db
			.insert(aiServerAttachments)
			.values({
				id: newId('aia'),
				serverId,
				projectId: project.id,
				envPrefix,
				createdAt: Date.now(),
			})
			.run();
	}

	private attachmentsForServer(serverId: string): AiServerAttachmentView[] {
		const rows = this.ctx.db
			.select()
			.from(aiServerAttachments)
			.where(eq(aiServerAttachments.serverId, serverId))
			.all();
		if (rows.length === 0) return [];
		const projIds = [...new Set(rows.map((r) => r.projectId))];
		const projs = new Map(
			this.ctx.db
				.select({ id: projects.id, slug: projects.slug })
				.from(projects)
				.where(inArray(projects.id, projIds))
				.all()
				.map((p) => [p.id, p.slug]),
		);
		// A project purged before 0.24.5 left its row behind; nobody could detach it, so it must not count.
		return rows
			.filter((r) => projs.has(r.projectId))
			.map((r) => ({
				projectId: r.projectId,
				projectSlug: projs.get(r.projectId)!,
				envPrefix: r.envPrefix,
				createdAt: r.createdAt,
			}));
	}

	private attachmentsForProject(projectId: string): AiServerAttachmentView[] {
		const rows = this.ctx.db
			.select()
			.from(aiServerAttachments)
			.where(eq(aiServerAttachments.projectId, projectId))
			.all();
		const proj = this.ctx.db
			.select({ slug: projects.slug })
			.from(projects)
			.where(eq(projects.id, projectId))
			.get();
		return rows.map((r) => ({
			projectId: r.projectId,
			projectSlug: proj?.slug ?? projectId,
			envPrefix: r.envPrefix,
			createdAt: r.createdAt,
		}));
	}

	private liveAttachmentRows(projectId: string): Array<{
		attachment: typeof aiServerAttachments.$inferSelect;
		server: AiServerRow;
		model: AiModelRow;
	}> {
		const atts = this.ctx.db
			.select()
			.from(aiServerAttachments)
			.where(eq(aiServerAttachments.projectId, projectId))
			.all();
		if (atts.length === 0) return [];
		const serverIds = atts.map((a) => a.serverId);
		const servers = this.ctx.db
			.select()
			.from(aiServers)
			.where(and(inArray(aiServers.id, serverIds), isNull(aiServers.deletedAt)))
			.all();
		const serverMap = new Map(servers.map((s) => [s.id, s]));
		const modelIds = [...new Set(servers.map((s) => s.modelId))];
		const modelMap = new Map(
			modelIds.length
				? this.ctx.db
						.select()
						.from(aiModels)
						.where(inArray(aiModels.id, modelIds))
						.all()
						.map((m) => [m.id, m])
				: [],
		);
		const out: Array<{
			attachment: typeof aiServerAttachments.$inferSelect;
			server: AiServerRow;
			model: AiModelRow;
		}> = [];
		for (const att of atts) {
			const server = serverMap.get(att.serverId);
			if (!server) continue;
			const model = modelMap.get(server.modelId);
			if (!model) continue;
			out.push({ attachment: att, server, model });
		}
		return out;
	}

	private resolveForConsumer(
		projectId: string,
		nodeId: string | null,
		runtime: WorkloadRuntime,
	): Array<{ envPrefix: string; host: string; port: number; modelName: string }> {
		const items = this.liveAttachmentRows(projectId);
		const orgNetworks = featureEnabled(this.ctx.config, 'ORG_NETWORKS');
		const out: Array<{ envPrefix: string; host: string; port: number; modelName: string }> = [];

		for (const { attachment, server, model } of items) {
			if (!server.nodeId || !server.hostPort) continue;
			if (nodeId && server.nodeId !== nodeId) continue;
			const direct = parseJson<AiServerDirect>(server.directJson, { private: true, public: false });
			if (!direct.private) continue;

			const driver = getEngineDriver(server.engine as AiEngineId);
			const useContainerAlias = runtime === 'container' && orgNetworks && Boolean(server.orgId);
			const host = useContainerAlias ? aiServerAlias(server.id) : '127.0.0.1';
			const port = useContainerAlias ? driver.containerPort : server.hostPort;
			if (isFunctionTier({ runtime })) {
				// Functions use loopback to the node's published port.
				out.push({ envPrefix: attachment.envPrefix, host: '127.0.0.1', port: server.hostPort, modelName: model.name });
			} else {
				out.push({ envPrefix: attachment.envPrefix, host, port, modelName: model.name });
			}
		}
		return out;
	}

	private toModelView(row: AiModelRow): AiModelView {
		return {
			id: row.id,
			catalogueId: row.catalogueId,
			scope: row.scope as AiModelScope,
			orgId: row.orgId,
			name: row.name,
			tasks: parseJson<AiTask[]>(row.tasksJson, []),
			engine: row.engine as AiEngineId,
			source: parseJson<AiModelSource>(row.sourceJson, { kind: 'oci', ref: '' }),
			format: row.format as AiModelFormat,
			bytes: row.bytes,
			manifestHash: row.manifestHash,
			profile: parseJson<AiModelProfile>(row.profileJson, { devices: ['cpu'], minMemoryMb: 512 }),
			options: parseJson<AiEngineOptions>(row.optionsJson, {}),
			licence: parseJson<AiModelLicence>(row.licenceJson, {
				url: 'https://opensource.org',
				commercialUse: 'yes',
				conditions: [],
				gated: false,
			}),
			status: row.status as AiModelStatus,
			createdBy: row.createdBy,
			createdAt: row.createdAt,
		};
	}

	/** The host is worked out, not read: rows from before D535 hold one no certificate covers. */
	private directView(row: typeof aiServers.$inferSelect): AiServerDirect {
		const { host: _stored, ...direct } = parseJson<AiServerDirect>(row.directJson, { private: true, public: false });
		return direct.public ? { ...direct, host: aiDirectHost(row.id, this.ctx.config.contentDomain) } : direct;
	}

	private toServerView(row: AiServerRow): AiServerView {
		const model = this.ctx.db.select().from(aiModels).where(eq(aiModels.id, row.modelId)).get();
		const driver = getEngineDriver(row.engine as AiEngineId);
		return {
			id: row.id,
			scope: row.scope as AiServerScope,
			orgId: row.orgId,
			projectId: row.projectId,
			name: row.name,
			modelId: row.modelId,
			modelName: model?.name ?? row.modelId,
			tasks: model ? parseJson<AiTask[]>(model.tasksJson, []) : [],
			engine: row.engine as AiEngineId,
			engineVersion: row.engineVersion,
			protocol: driver.protocol,
			nodeId: row.nodeId,
			hostPort: row.hostPort,
			memoryMb: row.memoryMb,
			cpus: row.cpus,
			device: parseJson<AiServerDevice>(row.deviceJson, { kind: 'cpu' }),
			copies: row.copies,
			idle: parseJson<AiServerIdle>(row.idleJson, {
				mode: 'always',
				afterSeconds: 900,
				coldStartTimeoutSeconds: AI_COLD_START_SECONDS,
			}),
			limits: parseJson<AiServerLimits>(row.limitsJson, { maxConcurrency: 4 }),
			direct: this.directView(row),
			status: row.status as AiServerStatus,
			statusReason: row.statusReason,
			attachments: this.attachmentsForServer(row.id),
			createdAt: row.createdAt,
			deletedAt: row.deletedAt,
		};
	}
}
