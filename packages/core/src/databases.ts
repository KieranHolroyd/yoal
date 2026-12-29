import { and, desc, eq, inArray, isNotNull, isNull, lte } from 'drizzle-orm';
import {
	databaseAttachments,
	databaseBackups,
	studioSavedQueries,
	databasePitr,
	databasePitrTasks,
	databaseCredentials,
	databaseRotations,
	databases,
	nodes,
	projects,
	serviceEndpoints,
	workloads,
} from '@yoal/db';
import {
	databaseBackupFormat,
	DATABASE_MONITOR_USER,
	DATABASE_PORT_MAX,
	DATABASE_PORT_MIN,
	DB_MEMBER_CAPABILITY,
	PITR_ARCHIVE_TIMEOUT_SECONDS,
	PITR_DIFF_SCHEDULE,
	PITR_FULL_SCHEDULE,
	PITR_RETENTION_DIFF,
	PITR_RETENTION_FULL,
	PITR_REWIND_CAPABILITY,
	PITR_SHARE_REPOS_CAPABILITY,
	PITR_STATUS_INTERVAL_MS,
	DATABASE_POOLER_PORT_MAX,
	DATABASE_POOLER_PORT_MIN,
	databaseAlias,
	CONTAINER_GATEWAY_ADDRESS,
	type ContainerAddHost,
	databaseAttachSchema,
	databaseBackupCreateSchema,
	databaseBackupPolicySchema,
	databaseConnectionSnippets,
	databaseConnectionUrl,
	databaseCreateSchema,
	databaseVariantExtensionError,
	databaseVariantRegistry,
	databaseVariantSupported,
	databaseCredentialCreateSchema,
	databaseCapabilities,
	databaseEngineRegistry,
	databasePublicUrlSchemes,
	databaseUrlDatabase,
	databaseEnvNames,
	databaseIdentifier,
	databaseImage,
	databasePitrBackupSchema,
	databasePitrPolicySchema,
	databasePitrRestoreSchema,
	databasePublicUrlUpdateSchema,
	databaseRestartSchema,
	databaseRestoreSchema,
	databaseRotateSchema,
	databaseUpdateSchema,
	orgNetworkName,
	databaseUpgradeSchema,
	pitrStanzaFor,
	pitrUnsupportedReason,
	postgresPitrImage,
	validatePitrTargetTime,
	validatePitrTargetInWindow,
	type BackupTargetChoiceView,
	type DatabaseAttach,
	type DatabaseAttachmentView,
	type DatabasePublicAccessSummary,
	type DiskSummary,
	type DatabaseBackupResult,
	type DatabaseBackupSummary,
	type DatabaseBackupTask,
	type DatabaseBackupView,
	type DatabaseCreate,
	type DatabaseCredentialActivation,
	type DatabaseCredentialCreate,
	type DatabaseCredentialResult,
	type DatabaseCredentialRole,
	type DatabaseCredentialTask,
	type DatabaseCredentialView,
	type DatabaseCredentials,
	type DatabaseMetricBucket,
	type DatabaseMetricPoint,
	type DatabasePitrActivation,
	type DatabasePitrStoreActivation,
	type DatabasePitrShareActivation,
	pitrRepositoryView,
	type DatabasePitrResult,
	type DatabasePitrStatus,
	type DatabasePitrTask,
	type DatabasePublicUrlReveal,
	type DatabasePublicUrlView,
	type DatabaseRotationActivation,
	type DatabaseRotationResult,
	type DatabaseRotationTask,
	type DatabaseRotationView,
	type DatabaseSnapshot,
	type DatabaseEngineCapabilities,
	type DatabaseSslMode,
	type DatabaseStatus,
	type DatabaseTableStat,
	type DatabaseUpdate,
	type DatabaseUpgradeInput,
	type DatabaseUpgradePlan,
	type DatabaseUpgradeStep,
	type DatabaseView,
	type Permission,
	type Principal,
	type ResourceRef,
	type WorkloadActivation,
	type WorkloadDesired,
	type WorkloadRuntime,
	type WorkloadStatus,
	DATABASE_REPLICATION_MAX_SLOTS,
	databaseReplicaReadable,
	type DatabaseReplicaSpread,
	type DatabaseReplicaStatus,
} from '@yoal/contracts';
import { featureEnabled } from './config.ts';
import { pickReplicaNodes, replicaFleet } from './database-replica-placement.ts';
import { nodeHasCapability } from './capability-gate.ts';
import { pitrActivationFor, pitrStoreProblem } from './pitr-store-gate.ts';
import type { CoreContext } from './context.ts';
import { nextCronTime } from './cron.ts';
import { ConflictError, CoreError, NotFoundError, ValidationError } from './errors.ts';
import { gatewayRoute } from './service-endpoints.ts';
import { assertRegionWrites } from './region-gate.ts';
import { resolvePlacement } from './placement.ts';
import type { ProjectRow } from './projects.ts';
import type { DiskRow } from './disks.ts';
import { isPostgresMajorChange, postgresMajor } from './upgrade-plan.ts';
import { newId, parseJson, randomBytes, sha256Hex } from './util.ts';

export type DatabaseRow = typeof databases.$inferSelect;

const ACTIVE: DatabaseStatus[] = ['pending', 'starting', 'running'];
const DAY_MS = 86_400_000;
/** Presigned upload/download URLs handed to a node; regenerated on every desired-state pull. */
const BACKUP_TASK_TTL_SECONDS = 3_600;
const BACKUP_OBJECT_PREFIX = 'database-backups';
/** Full backups are kept ~4 weeks; differentials cover the rest of the retention window. */
const PITR_RETENTION_DAYS = PITR_RETENTION_FULL * 7 + PITR_RETENTION_DIFF;
const PITR_SCHEDULER_KIND = 'database.pitr.basebackup';

/** A consumer's view of one attachment, resolved for the node and runtime it runs on. */
interface ResolvedAttachment {
	databaseId: string;
	prefix: string;
	host: string;
	port: number;
	user: string;
	databaseName: string;
	scheme: string;
	row: DatabaseRow;
	/** Loopback port of the pooled endpoint (H24) or the legacy pooler port. */
	poolerPort: number | null;
	poolHost: string | null;
	/** True when this attachment goes through an endpoint on the consumer (H24, same node too). */
	gateway: boolean;
	/** Under the gateway: the attachment exposes `<P>_READ_*` through the read endpoint (0133). */
	readEndpoint: boolean;
	/** Sealed password the app connects with: the owner's, or its named credential's. */
	secretSealed: string;
	/** Set when the attachment connects as a named (non-owner) credential. */
	credential: { id: string; role: DatabaseCredentialRole } | null;
}

type CredentialRow = typeof databaseCredentials.$inferSelect;

/**
 * Managed databases (docs/DATABASES.md, D55–D61). A database is an org resource that runs as a
 * tier-3 container on one node. Credentials are sealed with the org key; connection values reach
 * attached apps only at activation (D56, D58).
 */
export class DatabaseService {
	/**
	 * Latest TLS state reported by nodes, keyed by database id. It is derived from the helper's
	 * certificate files and deliberately not persisted: a control-plane restart loses only the CA
	 * PEM until the next heartbeat (10 s), never the certificate itself.
	 */
	private readonly tlsReports = new Map<string, { caPem: string | null; error: string | null }>();

	constructor(private readonly ctx: CoreContext) {}

	// ---------------------------------------------------------------- reads

	list(principal: Principal, options: { includeDeleted?: boolean } = {}): DatabaseView[] {
		const filters = [eq(databases.orgId, principal.orgId)];
		if (!options.includeDeleted) filters.push(isNull(databases.deletedAt));
		// A guest sees only the databases they hold a binding on (IAM.md §6.3). A database has no
		// `project_id`: a project-scope binding covers it through any of its attachments, and a
		// database-scope binding covers it directly, so each row is checked against its resources.
		const scope = this.ctx.iam.scopeFilter(principal, 'database:read', 'project');
		// `scopeFilter` reads bindings only; a credential restriction still narrows an org grant.
		const orgWide =
			scope === 'all' && this.ctx.iam.can(principal, 'database:read', { type: 'org' });
		const rawRows = this.ctx.db
			.select()
			.from(databases)
			.where(and(...filters))
			.all();
		const visible = orgWide
			? rawRows
			: (() => {
					const attachedProjects = this.attachmentProjects(principal.orgId);
					return this.ctx.iam.filterAllowed(principal, 'database:read', rawRows, (row) =>
						this.databaseResources(row, attachedProjects.get(row.id) ?? []),
					);
				})();
		visible.sort((a, b) => a.name.localeCompare(b.name));
		if (visible.length === 0) return [];
		const batch = this.loadViewBatch(principal.orgId, visible);
		return visible.map((row) => this.toView(row, batch));
	}

	get(principal: Principal, name: string, options: { includeDeleted?: boolean } = {}): DatabaseView {
		const row = this.requireRow(principal, name, options);
		this.requireDatabasePermission(principal, 'database:read', row);
		return this.toView(row);
	}

	requireRow(principal: Principal, name: string, options: { includeDeleted?: boolean } = {}): DatabaseRow {
		const row = this.ctx.db
			.select()
			.from(databases)
			.where(and(eq(databases.orgId, principal.orgId), eq(databases.name, name)))
			.get();
		if (!row || (row.deletedAt && !options.includeDeleted)) throw new NotFoundError(`Database "${name}"`);
		return row;
	}

	/**
	 * The resources a database check may match. A database is an org resource that can be attached
	 * to more than one project (and has no `project_id` column), so a project-scope grant covers it
	 * through any attachment; a database-scope grant covers the database itself.
	 */
	private databaseResources(row: DatabaseRow, projectIds: readonly string[]): ResourceRef[] {
		return [
			{ type: 'database', id: row.id },
			...[...new Set(projectIds)].map((projectId) => ({
				type: 'database' as const,
				id: row.id,
				projectId,
			})),
		];
	}

	/** `require` with the resource threaded through: the database, or any project it is attached to. */
	requireDatabasePermission(
		principal: Principal,
		permission: Permission,
		row: DatabaseRow,
		projectIds?: readonly string[],
	): void {
		const database: ResourceRef = { type: 'database', id: row.id };
		// An org- or database-scope grant covers the resource without looking at attachments.
		if (this.ctx.iam.can(principal, permission, database)) return;
		const resources = this.databaseResources(row, projectIds ?? this.attachedProjectIds(row.id));
		if (resources.some((resource) => this.ctx.iam.can(principal, permission, resource))) return;
		// Ask the engine for the decision (and reason) against the database itself.
		this.ctx.iam.require(principal, permission, database);
	}

	private canDatabasePermission(
		principal: Principal,
		permission: Permission,
		row: DatabaseRow,
		projectIds: readonly string[] = this.attachedProjectIds(row.id),
	): boolean {
		return this.databaseResources(row, projectIds).some((resource) =>
			this.ctx.iam.can(principal, permission, resource),
		);
	}

	private attachedProjectIds(databaseId: string): string[] {
		return this.ctx.db
			.select({ projectId: databaseAttachments.projectId })
			.from(databaseAttachments)
			.where(eq(databaseAttachments.databaseId, databaseId))
			.all()
			.map((row) => row.projectId);
	}

	/** Every database's attachment projects in one query, for the list filter. */
	private attachmentProjects(orgId: string): Map<string, string[]> {
		const projects = new Map<string, string[]>();
		for (const row of this.ctx.db
			.select({ databaseId: databaseAttachments.databaseId, projectId: databaseAttachments.projectId })
			.from(databaseAttachments)
			.where(eq(databaseAttachments.orgId, orgId))
			.all()) {
			const ids = projects.get(row.databaseId) ?? [];
			ids.push(row.projectId);
			projects.set(row.databaseId, ids);
		}
		return projects;
	}

	// ---------------------------------------------------------------- lifecycle

	create(principal: Principal, raw: DatabaseCreate): DatabaseView {
		// A database exists as an org resource before any project attachment, so creation is org-scoped.
		this.ctx.iam.require(principal, 'database:create', { type: 'org' });
		const input = databaseCreateSchema.parse(raw);
		assertRegionWrites(this.ctx.config, [{ field: 'database.standbyRegion', value: input.standbyRegion }]);
		const info = databaseEngineRegistry[input.engine];
		const version = input.version ?? info.defaultVersion;
		const memoryMb = input.memoryMb ?? info.defaultMemoryMb;
		// A variant exists for its extension (D126): create it on first start without being asked.
		const variantExtension = databaseVariantRegistry[input.variant].extension;
		const extensions =
			variantExtension && !input.extensions.includes(variantExtension)
				? [...input.extensions, variantExtension]
				: input.extensions;
		if (input.engine === 'postgres' && input.name.startsWith('pg-'))
			throw new ValidationError('Database names cannot start with "pg-" (Postgres reserves pg_ roles).');
		// Features the engine lacks are off, whatever the schema defaulted (docs/DATABASES.md §17).
		const pooler = input.pooler && info.capabilities.pooler;
		const backups = info.capabilities.backups;
		const policies = this.ctx.policies.get();

		const existing = this.ctx.db
			.select({ id: databases.id, deletedAt: databases.deletedAt })
			.from(databases)
			.where(and(eq(databases.orgId, principal.orgId), eq(databases.name, input.name)))
			.get();
		if (existing)
			throw new ConflictError(
				existing.deletedAt
					? `Database "${input.name}" is in the trash. Restore it or pick another name.`
					: `Database "${input.name}" already exists.`,
			);

		let project: ProjectRow | null = null;
		let requested = input.placement;
		if (input.project) {
			project = this.ctx.projects.requireRow(principal, input.project);
			this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
			if (project.runtime === 'static')
				throw new ValidationError(
					`Project "${project.slug}" is static; only process or container projects can use a database.`,
				);
			// Co-locate with the app (D56): its current workload node, else its placement request.
			const workloadNode = this.ctx.db
				.select({ nodeId: workloads.nodeId })
				.from(workloads)
				.where(eq(workloads.projectId, project.id))
				.get()?.nodeId;
			const pinned = this.ctx.workloads.attachmentNode(project.id);
			requested = pinned ?? workloadNode ?? project.placement;
		}

		// The storage target (chosen at creation, else the databases default) narrows the nodes; a
		// named disk pins its node (docs/STORAGE.md §2.2).
		const edgeNodeId = this.ctx.workloads.edgeNode();
		const storage = this.ctx.disks.prepare({
			kind: 'databases',
			storage: input.storage,
			requested,
			storageMb: input.storageMb,
			edgeNodeId,
			candidates: this.ctx.workloads.placementCandidates(),
		});
		// D454: a node selector narrows the nodes and tolerations admit tainted ones; both are
		// resolved here, once, like the rest of a database's placement (D41).
		const selector = input.nodeSelector && Object.keys(input.nodeSelector).length > 0 ? input.nodeSelector : undefined;
		const decision = resolvePlacement({
			runtime: 'container',
			requested: storage.requested,
			memoryMb,
			edgeNodeId,
			candidates: storage.candidates,
			...(selector ? { spec: { labels: selector } } : {}),
			...(input.tolerations?.length ? { tolerations: input.tolerations } : {}),
		});
		if (!decision.ok)
			throw new ValidationError(decision.message.replace('this app reserves', 'this database reserves'), decision.freeByNode);

		const disk: DiskRow | null = this.ctx.disks.pick(storage.plan, decision.nodeId, input.storageMb);
		this.ctx.quota.assertCanCreateDatabase(principal.orgId, project?.id, input.storageMb, memoryMb);
		// HA-PLAN H26: a standby region places an async replica there, in the same transaction as
		// the database, so a refusal leaves nothing behind. Refused before anything is written when
		// the region cannot hold it.
		const standby =
			input.standbyRegion !== undefined
				? this.ctx.regions.standbyTarget({ primaryNodeId: decision.nodeId, region: input.standbyRegion, memoryMb })
				: null;
		const replicaNodes = this.planCreateReplicas(input, { nodeId: decision.nodeId, diskId: disk?.id ?? null, memoryMb, standbyNodeId: standby?.nodeId ?? null });

		const id = newId('db_');
		const now = this.ctx.now();
		const hostPort = this.allocatePort(decision.nodeId);
		const poolerPort = pooler ? this.allocatePoolerPort(decision.nodeId) : null;
		const ownerSecret = this.ctx.secrets.seal(principal.orgId, password());
		const monitorSecret = this.ctx.secrets.seal(principal.orgId, password());
		this.ctx.sqlite.transaction(() => {
			this.ctx.db
				.insert(databases)
				.values({
					id,
					orgId: principal.orgId,
					name: input.name,
					engine: input.engine,
					version,
					variant: input.variant,
					nodeId: decision.nodeId,
					hostPort,
					memoryMb,
					cpus: input.cpus,
					storageMb: input.storageMb,
					diskId: disk?.id ?? null,
					extensionsJson: JSON.stringify(extensions),
					poolerEnabled: pooler,
					poolerPort,
					status: 'pending',
					ownerSecret,
					monitorSecret,
					backupEnabled: backups,
					backupSchedule: policies.databaseBackupSchedule,
					backupRetentionDays: policies.databaseBackupRetentionDays,
					nextBackupAt: backups ? nextCronTime(policies.databaseBackupSchedule, now) : null,
					createdBy: principal.userId,
					createdAt: now,
					updatedAt: now,
					...(input.standbyRegion !== undefined ? { standbyRegion: input.standbyRegion } : {}),
				})
				.run();
			this.insertBuiltInCredentials(principal, id, input.name, ownerSecret, monitorSecret, info.capabilities.monitorRole);
			if (project)
				this.insertAttachment(principal, id, project, input.envPrefix ?? info.defaultEnvPrefix);
			if (standby && !standby.existing)
				this.ctx.databaseReplicas.add(principal, input.name, { node: standby.nodeId, mode: 'async' });
			// D256: the replicas asked for at create, on the nodes planned above; any refusal rolls the whole create back.
			for (const nodeId of replicaNodes) this.ctx.databaseReplicas.add(principal, input.name, { node: nodeId, mode: 'async' });
		})();
		this.ctx.audit.record({
			principal,
			action: 'database.create',
			resource: 'database',
			resourceId: id,
			args: {
				name: input.name,
				engine: input.engine,
				version,
				...(input.variant !== 'standard' ? { variant: input.variant } : {}),
				nodeId: decision.nodeId,
				memoryMb,
				...(disk ? { disk: disk.name } : {}),
				...(project ? { project: project.slug } : {}),
				...(replicaNodes.length ? { replicas: replicaNodes.length } : {}),
			},
			result: 'ok',
		});
		// The read-only studio principal (plan 22 track G); the node applies it once running. Engines
		// without a studio (ClickHouse) have no principal, and their helper verb refuses one.
		if (info.capabilities.console) this.ctx.databaseStudio.principals.ensure(id, 'create');
		this.ctx.projects.bump(principal.orgId);
		return this.toView(this.requireRow(principal, input.name));
	}

	/**
	 * Nodes for the replicas a create asks for (D256), chosen before anything is written so a fleet
	 * that cannot hold them refuses the create instead of leaving a database without its replicas.
	 */
	private planCreateReplicas(
		input: { name: string; replicas: number; spread?: DatabaseReplicaSpread; storageMb: number },
		primary: { nodeId: string; diskId: string | null; memoryMb: number; standbyNodeId: string | null },
	): string[] {
		if (input.replicas === 0) return [];
		const max = Math.min(this.ctx.cluster.get().database.maxReplicas, DATABASE_REPLICATION_MAX_SLOTS);
		const total = input.replicas + (primary.standbyNodeId ? 1 : 0);
		if (total > max)
			throw new ValidationError(
				`This install allows at most ${max} replica(s) per database${primary.standbyNodeId ? ' (the standby region holds one)' : ''}; raise database.maxReplicas in System → Server networking or ask for fewer.`,
			);
		const picked = pickReplicaNodes(this.ctx, {
			row: { nodeId: primary.nodeId, diskId: primary.diskId, storageMb: input.storageMb, name: input.name },
			nodes: replicaFleet(this.ctx),
			liveReplicas: primary.standbyNodeId ? [primary.standbyNodeId] : [],
			removingOn: [],
			count: input.replicas,
			spread: input.spread,
			memoryMb: primary.memoryMb,
			pitr: false,
		});
		if (picked.problem) throw new ValidationError(`"${input.name}" cannot have ${input.replicas} replica(s) yet: ${picked.problem}`);
		return picked.nodes.map((node) => node.id);
	}

	update(principal: Principal, name: string, raw: DatabaseUpdate): DatabaseView {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:update', row);
		const patch = databaseUpdateSchema.parse(raw);
		assertRegionWrites(this.ctx.config, [{ field: 'database.standbyRegion', value: patch.standbyRegion, current: row.standbyRegion }]);
		if (patch.standbyRegion !== undefined && patch.standbyRegion !== null && row.engine !== 'postgres')
			throw new ValidationError('A standby region is only available for PostgreSQL.');
		this.ctx.moves.assertNotMoving(row);
		// HA-PLAN H26: a new standby region needs an async replica there; refused before anything is
		// written when the region cannot hold one. Clearing it keeps the replica (remove it with
		// `yoal db replicas remove`): it is still never promoted automatically, being in another region.
		const standby =
			patch.standbyRegion != null && patch.standbyRegion !== row.standbyRegion
				? this.ctx.regions.standbyTarget({ primaryNodeId: row.nodeId, region: patch.standbyRegion, memoryMb: row.memoryMb, databaseId: row.id })
				: null;
		const info = databaseEngineRegistry[row.engine];
		const projectId = this.attachmentsOf(row.id)[0]?.projectId;
		if (patch.storageMb !== undefined || patch.memoryMb !== undefined)
			this.ctx.quota.assertCanResizeDatabase(
				principal.orgId,
				projectId,
				{ storageMb: row.storageMb, memoryMb: row.memoryMb },
				{
					...(patch.storageMb !== undefined ? { storageMb: patch.storageMb } : {}),
					...(patch.memoryMb !== undefined ? { memoryMb: patch.memoryMb } : {}),
				},
			);
		if (patch.version !== undefined && patch.version !== row.version) {
			if (!info.versions.includes(patch.version))
				throw new ValidationError(`${info.label} versions: ${info.versions.join(', ')}.`);
			if (!databaseVariantSupported(row.engine, patch.version, row.variant))
				throw new ValidationError(
					`The ${databaseVariantRegistry[row.variant].label} variant has no ${info.label} ${patch.version} image.`,
				);
			if (row.engine === 'postgres' && isPostgresMajorChange(row.version, patch.version))
				throw new ConflictError(
					`PostgreSQL ${row.version} → ${patch.version} is a major-version upgrade. ` +
						`Run \`yoal db upgrade ${name} --to ${patch.version} --plan\`; the platform never switches a Postgres major automatically.`
				);
			if (row.engine !== 'postgres') {
				// Versions are listed newest first, so a smaller index is newer.
				const forward = info.versions.indexOf(patch.version) < info.versions.indexOf(row.version);
				if (info.inPlaceUpgrade === 'never' || !forward)
					throw new ConflictError(
						forward
							? `${info.label} ${row.version} → ${patch.version} cannot be changed in place. Back up "${name}" and restore it into a new database on ${patch.version}.`
							: `${info.label} cannot be downgraded in place (${row.version} → ${patch.version}). Restore a backup into a new database instead.`,
					);
			}
		}
		if (patch.memoryMb !== undefined) {
			if (patch.memoryMb < info.minMemoryMb)
				throw new ValidationError(`${info.label} needs at least ${info.minMemoryMb} MB.`);
			if (patch.memoryMb > row.memoryMb) this.admit(row, patch.memoryMb);
		}
		const { extensions, pooler, ...columns } = patch;
		if (pooler === true && !info.capabilities.pooler)
			throw new ValidationError(`Connection pooling is only available for PostgreSQL, not ${info.label}.`);
		if (extensions && extensions.length > 0 && !info.capabilities.extensions)
			throw new ValidationError(`Extensions are only available for PostgreSQL, not ${info.label}.`);
		const extensionError = extensions ? databaseVariantExtensionError(row.variant, extensions) : null;
		if (extensionError) throw new ValidationError(extensionError);
		const poolerEnabled = pooler ?? row.poolerEnabled;
		const poolerPort =
			pooler === false
				? null
				: row.poolerPort ?? (poolerEnabled ? this.allocatePoolerPort(row.nodeId) : null);
		this.ctx.sqlite.transaction(() => {
			this.ctx.db
				.update(databases)
				.set({
					...columns,
					...(extensions ? { extensionsJson: JSON.stringify(extensions) } : {}),
					poolerEnabled,
					poolerPort,
					updatedAt: this.ctx.now(),
				})
				.where(eq(databases.id, row.id))
				.run();
			// The replica is added with the row, so a refusal (a PITR database without
			// PITR_REWIND, an agent too old) leaves the standby region unset.
			if (standby && !standby.existing) this.ctx.databaseReplicas.add(principal, name, { node: standby.nodeId, mode: 'async' });
		})();
		// An engine version change restarts on a new image: re-apply the studio principal after it.
		if (patch.version !== undefined && patch.version !== row.version)
			this.ctx.databaseStudio.principals.invalidate(row.id, 'version-change');
		this.ctx.audit.record({
			principal,
			action: 'database.update',
			resource: 'database',
			resourceId: row.id,
			args: { name, ...patch },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return this.toView(this.requireRow(principal, name));
	}

	/**
	 * A PostgreSQL major upgrade is a data-layer operation, never a row update. Plan it, refuse
	 * when it cannot be reversed, and—on `apply`—queue a pinned backup and return the runbook.
	 * The platform deliberately does not start the version switch itself in this release.
	 */
	upgradeDatabase(principal: Principal, name: string, raw: DatabaseUpgradeInput): DatabaseUpgradePlan {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:update', row);
		const input = databaseUpgradeSchema.parse(raw);
		this.ctx.moves.assertNotMoving(row);
		const info = databaseEngineRegistry[row.engine];
		this.requireCapability(row, 'upgradePlan', 'The upgrade planner');
		if (!info.versions.includes(input.targetVersion))
			throw new ValidationError(`${info.label} versions: ${info.versions.join(', ')}.`);
		const fromMajor = postgresMajor(row.version);
		const toMajor = postgresMajor(input.targetVersion);
		if (!fromMajor || !toMajor)
			throw new ValidationError(`Cannot compare PostgreSQL version "${row.version}" with "${input.targetVersion}".`);
		if (fromMajor === toMajor)
			throw new ValidationError(
				`"${name}" already runs PostgreSQL ${fromMajor}, so there is no major upgrade to plan. Yoal runs one image per ` +
					`PostgreSQL major and has no separate minor-update step; use \`yoal db update ${name}\` to change memory, ` +
					`CPUs, storage, pooling or extensions.`
			);

		const blockers: string[] = [];
		const warnings: string[] = [];
		if (row.pendingRestoreId) blockers.push('A backup restore is running on this database.');
		// A replica cannot stream across a major version (docs/CLUSTERING.md §9.2).
		if (this.ctx.databaseReplicas.hasReplicas(row.id))
			blockers.push('Remove its read replicas first; a replica cannot follow a primary of another major version.');
		const busy = this.ctx.db
			.select({ id: databaseBackups.id })
			.from(databaseBackups)
			.where(and(eq(databaseBackups.databaseId, row.id), inArray(databaseBackups.status, ['pending', 'running'])))
			.get();
		if (busy) blockers.push('Wait for the in-flight backup to finish.');
		if (row.status !== 'running' && row.status !== 'stopped')
			blockers.push(`The database is ${row.status}; start it and verify it is healthy first.`);
		if (!databaseVariantSupported(row.engine, input.targetVersion, row.variant))
			blockers.push(
				`The ${databaseVariantRegistry[row.variant].label} variant has no PostgreSQL ${input.targetVersion} image yet.`,
			);
		const attachments = this.attachmentsOf(row.id);
		if (attachments.length > 0)
			warnings.push(
				`Attached projects (${attachments.map((item) => item.projectSlug).join(', ')}) must be stopped for the duration of the dump/restore.`
			);
		const extensions = parseJson<string[]>(row.extensionsJson, []);
		if (extensions.length > 0)
			warnings.push(
				`Verify extension compatibility for ${extensions.join(', ')} in PostgreSQL ${input.targetVersion}; missing extensions block the restore.`
			);
		warnings.push(
			'The old data directory is kept until the new instance passes a canary and a row-count check. Re-pointing it back is the rollback path.'
		);

		const steps: DatabaseUpgradeStep[] = [
			{
				id: 'freeze',
				title: 'Stop consumers',
				detail:
					attachments.length > 0
						? `Stop or detach ${attachments.map((item) => item.projectSlug).join(', ')} so no writes occur during the dump.`
						: 'Confirm no external clients are connected; the database listens on loopback only (D56).',
				automatic: false
			},
			{
				id: 'backup',
				title: 'Take a pinned backup',
				detail: input.apply
					? 'Queued a manual pinned backup; wait for it to reach status ok before continuing.'
					: 'Queue a manual pinned backup and verify it reaches status ok.',
				automatic: true
			},
			{
				id: 'preflight',
				title: 'Run pg_upgrade --check or verify dump/restore',
				detail:
					`Run \`pg_upgrade --check\` in the PostgreSQL ${input.targetVersion} image if available. ` +
					'Otherwise export with pg_dump (custom format) and verify it restores into a scratch instance of the new major.',
				automatic: false
			},
			{
				id: 'upgrade',
				title: 'Switch the data directory',
				detail:
					`Use the new PostgreSQL ${input.targetVersion} image with a new data dir (pg_upgrade) or restore the dump into it. ` +
					'Never point an old major at a data dir written by a newer major.',
				automatic: false
			},
			{
				id: 'verify',
				title: 'Verify and run a canary',
				detail: 'Check row counts, the expected extensions, and attach one non-production consumer before switching production.',
				automatic: false
			}
		];

		let backupId: string | null = null;
		if (input.apply && blockers.length === 0) {
			const backup = this.createBackup(principal, name, { pinned: true });
			backupId = backup.id;
		}
		const status: DatabaseUpgradePlan['status'] =
			blockers.length > 0 ? 'blocked' : input.apply ? 'manual' : 'planned';
		this.ctx.audit.record({
			principal,
			action: input.apply ? 'database.upgrade-request' : 'database.upgrade-plan',
			resource: 'database',
			resourceId: row.id,
			args: {
				name,
				from: row.version,
				to: input.targetVersion,
				apply: input.apply,
				backupId,
				blockers: blockers.length
			},
			result: blockers.length > 0 ? 'error' : 'ok'
		});
		return {
			databaseId: row.id,
			name: row.name,
			fromVersion: row.version,
			toVersion: input.targetVersion,
			majorChange: true,
			status,
			mode: 'dump-restore',
			blockers,
			warnings,
			steps,
			backupId,
			docs: 'docs/OPS.md#425-postgres-major-upgrades',
			message:
				status === 'manual'
					? `Pre-upgrade backup ${backupId} is queued. Follow the steps, then update the database version only after the new instance is verified.`
					: status === 'blocked'
						? `This major upgrade is blocked: ${blockers.join(' ')}`
						: 'Plan only. Re-run with --apply to queue the pinned pre-upgrade backup.'
		};
	}

	/** Soft delete (D59): the container stops, the data dir stays on the node for `trashDays`. */	delete(principal: Principal, name: string): DatabaseView {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:delete', row);
		this.ctx.moves.assertNotMoving(row);
		const attached = this.attachmentsOf(row.id);
		if (attached.length > 0)
			throw new ConflictError(
				`Database "${name}" is attached to ${attached.map((item) => item.projectSlug).join(', ')}. Detach it first.`,
			);
		const now = this.ctx.now();
		this.ctx.db
			.update(databases)
			.set({
				deletedAt: now,
				purgeAt: now + this.ctx.policies.trashMs(),
				status: 'stopped',
				updatedAt: now
			})
			.where(eq(databases.id, row.id))
			.run();
		this.ctx.databaseStudio.closeForDatabase(row.id, 'deleted', principal);
		// A deleted database loses public access, so a restore never reopens it silently (D241).
		this.ctx.databasePublicAccess.onDatabaseDeleted(row.id, principal);
		// A backup queued before the delete can no longer run; fail it rather than leaving a task
		// pending forever on a node that no longer receives the database.
		this.ctx.db
			.update(databaseBackups)
			.set({ status: 'failed', error: 'Database was deleted before the backup ran.', finishedAt: now })
			.where(and(eq(databaseBackups.databaseId, row.id), inArray(databaseBackups.status, ['pending', 'running'])))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.delete',
			resource: 'database',
			resourceId: row.id,
			args: { name },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return this.toView(this.requireRow(principal, name, { includeDeleted: true }));
	}

	restore(principal: Principal, name: string): DatabaseView {
		const row = this.requireRow(principal, name, { includeDeleted: true });
		this.requireDatabasePermission(principal, 'database:delete', row);
		if (!row.deletedAt) return this.toView(row);
		if (row.purgeRequestedAt)
			throw new ConflictError(`Database "${name}" is being purged and can no longer be restored.`);
		this.ctx.quota.assertCanCreateDatabase(
			principal.orgId,
			this.attachmentsOf(row.id)[0]?.projectId,
			row.storageMb,
			row.memoryMb,
		);
		this.admit(row, row.memoryMb);
		this.ctx.disks.assertReady(row.diskId, row.storageMb);
		this.ctx.db
			.update(databases)
			.set({ deletedAt: null, purgeAt: null, status: 'pending', message: null, updatedAt: this.ctx.now() })
			.where(eq(databases.id, row.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.restore',
			resource: 'database',
			resourceId: row.id,
			args: { name },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return this.toView(this.requireRow(principal, name));
	}

	/** Permanently delete a trashed database now. The node deletes the data, then the row goes. */
	purgeNow(principal: Principal, name: string): void {
		const row = this.requireRow(principal, name, { includeDeleted: true });
		this.requireDatabasePermission(principal, 'database:delete', row);
		if (!row.deletedAt) throw new ConflictError(`Database "${name}" must be deleted before it can be purged.`);
		const now = this.ctx.now();
		this.ctx.db
			.update(databases)
			.set({ purgeAt: now, purgeRequestedAt: now, updatedAt: now })
			.where(eq(databases.id, row.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.purge',
			resource: 'database',
			resourceId: row.id,
			args: { name },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
	}

	/** Maintenance sweep: hand expired trash to its node. Returns how many purges were requested. */
	requestExpiredPurges(): number {
		const now = this.ctx.now();
		const due = this.ctx.db
			.select({ id: databases.id })
			.from(databases)
			.where(
				and(
					isNotNull(databases.deletedAt),
					isNotNull(databases.purgeAt),
					lte(databases.purgeAt, now),
					isNull(databases.purgeRequestedAt),
				),
			)
			.all();
		if (due.length === 0) return 0;
		this.ctx.db
			.update(databases)
			.set({ purgeRequestedAt: now })
			.where(inArray(databases.id, due.map((row) => row.id)))
			.run();
		this.ctx.projects.bump();
		return due.length;
	}

	/** The owner URL and password (D58): dashboard or CLI API key, never MCP. Audited. */
	credentials(principal: Principal, name: string): DatabaseCredentials {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:credentials', row);
		this.assertCredentialRevealAllowed(principal);
		const user = databaseIdentifier(row.name);
		const pass = this.ctx.secrets.open(row.orgId, row.ownerSecret);
		const info = databaseEngineRegistry[row.engine];
		const node = this.ctx.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, row.nodeId)).get();
		this.ctx.audit.record({
			principal,
			action: 'database.credentials',
			resource: 'database',
			resourceId: row.id,
			args: { name },
			result: 'ok',
		});
		const tls = this.tlsState(row);
		const urlDatabase = databaseUrlDatabase(row.engine, user);
		const directUrl = databaseConnectionUrl({
			scheme: info.scheme,
			user,
			pass,
			host: '127.0.0.1',
			port: row.hostPort,
			database: urlDatabase,
			sslmode: tls.mode,
			query: info.urlQuery,
		});
		const poolerUrl =
			row.poolerEnabled && row.poolerPort !== null
				? databaseConnectionUrl({
						scheme: info.scheme,
						user,
						pass,
						host: '127.0.0.1',
						port: row.poolerPort,
						database: user,
						sslmode: tls.mode,
					})
				: null;
		const tlsNote = !info.capabilities.tls
			? `Connections are unencrypted; ${info.label} is reachable only on loopback and the private container network.`
			: tls.enabled
				? 'TLS is on; use sslmode=require (or verify-full with the CA).'
				: 'TLS is off; enable YOAL_FEATURE_DB_TLS to encrypt connections.';
		const sessionNote = info.capabilities.pooler ? ' Use the direct URL for migrations and session-only features.' : '';
		return {
			databaseId: row.id,
			name: row.name,
			username: user,
			password: pass,
			databaseName: urlDatabase,
			url: directUrl,
			directUrl,
			poolerUrl,
			host: '127.0.0.1',
			port: row.hostPort,
			sslmode: tls.mode,
			tlsEnabled: tls.enabled,
			caPem: tls.caPem,
			connectionSnippets: databaseConnectionSnippets({
				directUrl,
				poolerUrl,
				sslmode: tls.mode,
				caPem: tls.caPem,
				engine: row.engine,
			}),
			// The outside URL when public access lets the owner in (D241).
			publicUrl: this.ctx.databasePublicAccess.publicUrlFor(row, { id: null, username: user, password: pass }),
			note: `${tlsNote} Listens on loopback on node "${node?.name ?? row.nodeId}" only. From elsewhere, tunnel: ssh -L ${row.hostPort}:127.0.0.1:${row.hostPort} <node>.${sessionNote}`,
		};
	}

	// ---------------------------------------------------------------- public connection URL

	/** Metadata only: whether a public URL exists and when it was last set. */
	publicUrl(principal: Principal, name: string): DatabasePublicUrlView {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:read', row);
		return this.publicUrlView(row);
	}

	/**
	 * Store an operator-managed public URL. The value is sealed with the org key before it touches
	 * SQLite; the URL is never written to the audit row, desired state or a view.
	 */
	setPublicUrl(principal: Principal, name: string, raw: unknown): DatabasePublicUrlView {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:update', row);
		const input = databasePublicUrlUpdateSchema.parse(raw);
		const schemes = databasePublicUrlSchemes(row.engine);
		const scheme = input.url.slice(0, input.url.indexOf('://')).toLowerCase();
		if (!schemes.includes(scheme))
			throw new ValidationError(
				`${databaseEngineRegistry[row.engine].label} public URLs start with ${schemes.map((item) => `${item}://`).join(' or ')}.`,
			);
		const now = this.ctx.now();
		this.ctx.db
			.update(databases)
			.set({
				publicUrlSealed: this.ctx.secrets.seal(row.orgId, input.url),
				publicUrlUpdatedAt: now,
				publicUrlUpdatedBy: principal.userId,
				updatedAt: now,
			})
			.where(eq(databases.id, row.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.public-url.set',
			resource: 'database',
			resourceId: row.id,
			args: { name },
			result: 'ok',
		});
		return this.publicUrlView(this.requireRow(principal, name));
	}

	/** Decrypt the public URL. This is the only read path; every call is audited. */
	revealPublicUrl(principal: Principal, name: string): DatabasePublicUrlReveal {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:read', row);
		this.requireDatabasePermission(principal, 'database:credentials', row);
		this.assertCredentialRevealAllowed(principal);
		if (!row.publicUrlSealed) throw new NotFoundError(`Public URL for "${name}"`);
		const url = this.ctx.secrets.open(row.orgId, row.publicUrlSealed);
		this.ctx.audit.record({
			principal,
			action: 'database.public-url.reveal',
			resource: 'database',
			resourceId: row.id,
			args: { name },
			result: 'ok',
		});
		return {
			configured: true,
			url,
			updatedAt: row.publicUrlUpdatedAt ? new Date(row.publicUrlUpdatedAt).toISOString() : null,
			updatedBy: row.publicUrlUpdatedBy,
		};
	}

	clearPublicUrl(principal: Principal, name: string): DatabasePublicUrlView {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:update', row);
		this.ctx.db
			.update(databases)
			.set({
				publicUrlSealed: null,
				publicUrlUpdatedAt: null,
				publicUrlUpdatedBy: null,
				updatedAt: this.ctx.now(),
			})
			.where(eq(databases.id, row.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.public-url.clear',
			resource: 'database',
			resourceId: row.id,
			args: { name },
			result: 'ok',
		});
		return this.publicUrlView(this.requireRow(principal, name));
	}

	// ---------------------------------------------------------------- restarts

	/**
	 * Restart the database container (and its pooler) by bumping the restart generation, or only
	 * the PgBouncer sidecar through a small request flag the node acknowledges.
	 */
	restart(principal: Principal, name: string, raw: unknown = {}): DatabaseView {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:update', row);
		const input = databaseRestartSchema.parse(raw);
		this.ctx.moves.assertNotMoving(row);
		const now = this.ctx.now();
		if (input.target === 'pooler') {
			if (!row.poolerEnabled || row.poolerPort === null)
				throw new ConflictError(`Database "${name}" does not have a pooler. Enable it first.`);
			this.ctx.db
				.update(databases)
				.set({ poolerRestartRequestedAt: now, updatedAt: now })
				.where(eq(databases.id, row.id))
				.run();
		} else {
			this.ctx.db
				.update(databases)
				.set({
					restartGeneration: row.restartGeneration + 1,
					message: 'Restart requested.',
					updatedAt: now,
				})
				.where(eq(databases.id, row.id))
				.run();
		}
		this.ctx.logs.appendServiceSystem({
			kind: 'database',
			serviceId: row.id,
			orgId: row.orgId,
			nodeId: row.nodeId,
			message:
				input.target === 'pooler'
					? 'Pooler restart requested.'
					: 'Database restart requested; the container and its pooler will restart.',
		});
		this.ctx.audit.record({
			principal,
			action: input.target === 'pooler' ? 'database.pooler-restart' : 'database.restart',
			resource: 'database',
			resourceId: row.id,
			args: { name, target: input.target },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return this.toView(this.requireRow(principal, name));
	}

	poolerRestartTasksForNode(nodeId: string): string[] {
		return this.ctx.db
			.select({ id: databases.id })
			.from(databases)
			.where(
				and(
					eq(databases.nodeId, nodeId),
					eq(databases.poolerEnabled, true),
					isNotNull(databases.poolerRestartRequestedAt),
					isNull(databases.deletedAt),
				),
			)
			.all()
			.map((row) => row.id);
	}

	applyPoolerRestarted(nodeId: string, ids: string[]): void {
		let changed = false;
		for (const id of ids) {
			const row = this.ctx.db.select().from(databases).where(eq(databases.id, id)).get();
			if (!row || row.nodeId !== nodeId || row.poolerRestartRequestedAt === null) continue;
			this.ctx.db
				.update(databases)
				.set({ poolerRestartRequestedAt: null, updatedAt: this.ctx.now() })
				.where(eq(databases.id, id))
				.run();
			this.ctx.audit.record({
				orgId: row.orgId,
				action: 'database.pooler-restarted',
				resource: 'database',
				resourceId: id,
				args: { name: row.name },
				result: 'ok',
			});
			changed = true;
		}
		if (changed) this.ctx.projects.bump();
	}

	// ---------------------------------------------------------------- native studio (D96)

	/** Checks the native studio (D96) runs before a session may open. */
	assertStudioOpenable(row: DatabaseRow): void {
		this.requireCapability(row, 'console', 'The database studio');
		this.ctx.moves.assertNotMoving(row);
		if (row.deletedAt)
			throw new ConflictError(`Database "${row.name}" is in the trash. Restore it before opening the studio.`);
		if (row.status !== 'running')
			throw new ConflictError(
				`Database "${row.name}" is ${row.status}. Start it and wait until it is running before opening the studio.`,
			);
	}

	/**
	 * Owner connection facts for a native studio activation (plan 22), built the same way as
	 * `credentials()`. It opens the owner secret, so only the node-authenticated activation calls it.
	 */
	studioConnection(row: DatabaseRow): {
		hostPort: number;
		user: string;
		database: string;
		ownerPassword: string;
		tls: { caPem: string | null } | null;
	} {
		const user = databaseIdentifier(row.name);
		const tls = this.tlsState(row);
		return {
			hostPort: row.hostPort,
			user,
			database: databaseUrlDatabase(row.engine, user),
			ownerPassword: this.ctx.secrets.open(row.orgId, row.ownerSecret),
			tls: tls.enabled ? { caPem: tls.caPem } : null,
		};
	}

	// ---------------------------------------------------------------- credential rotation

	rotations(principal: Principal, name: string): DatabaseRotationView[] {
		const db = this.requireRow(principal, name, { includeDeleted: true });
		this.requireDatabasePermission(principal, 'database:read', db);
		return this.ctx.db
			.select()
			.from(databaseRotations)
			.where(eq(databaseRotations.databaseId, db.id))
			.orderBy(desc(databaseRotations.createdAt))
			.all()
			.map(toRotationView);
	}

	/**
	 * Rotate the owner or monitor password. The new value is sealed in the rotation row and the
	 * node applies `ALTER ROLE`; the live secret is replaced only after the node confirms, so a
	 * failed rotation cannot lock an app out.
	 */
	rotateCredentials(principal: Principal, name: string, raw: unknown): DatabaseRotationView {
		const db = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:credentials', db);
		this.requireDatabasePermission(principal, 'database:update', db);
		const input = databaseRotateSchema.parse(raw);
		this.ctx.moves.assertNotMoving(db);
		this.requireCapability(db, 'rotation', 'Credential rotation');
		if (input.role === 'monitor') this.requireCapability(db, 'monitorRole', 'The monitor role');
		const pending = this.ctx.db
			.select({ id: databaseRotations.id })
			.from(databaseRotations)
			.where(
				and(
					eq(databaseRotations.databaseId, db.id),
					inArray(databaseRotations.status, ['pending', 'running']),
				),
			)
			.get();
		if (pending) throw new ConflictError(`A ${input.role} rotation for "${name}" is already running.`);
		const id = newId('rot_');
		const now = this.ctx.now();
		this.ctx.db
			.insert(databaseRotations)
			.values({
				id,
				orgId: db.orgId,
				databaseId: db.id,
				role: input.role,
				status: 'pending',
				secretSealed: this.ctx.secrets.seal(db.orgId, password()),
				createdBy: principal.userId,
				createdAt: now,
			})
			.run();
		this.ctx.logs.appendServiceSystem({
			kind: 'database',
			serviceId: db.id,
			orgId: db.orgId,
			nodeId: db.nodeId,
			message: `${input.role === 'owner' ? 'Owner' : 'Monitor'} credential rotation requested.`,
		});
		this.ctx.audit.record({
			principal,
			action: 'database.rotate',
			resource: 'database',
			resourceId: db.id,
			args: { name, role: input.role, rotationId: id },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return this.rotations(principal, name)[0]!;
	}

	rotationTasksForNode(nodeId: string): DatabaseRotationTask[] {
		return this.ctx.db
			.select({ rotation: databaseRotations, db: databases })
			.from(databaseRotations)
			.innerJoin(databases, eq(databases.id, databaseRotations.databaseId))
			.where(
				and(
					eq(databases.nodeId, nodeId),
					eq(databaseRotations.status, 'pending'),
					isNull(databases.deletedAt),
				),
			)
			.all()
			.map(({ rotation }) => ({
				id: rotation.id,
				databaseId: rotation.databaseId,
				role: rotation.role,
			}));
	}

	rotationActivation(nodeId: string, id: string): DatabaseRotationActivation {
		const row = this.ctx.db
			.select({ rotation: databaseRotations, db: databases })
			.from(databaseRotations)
			.innerJoin(databases, eq(databases.id, databaseRotations.databaseId))
			.where(eq(databaseRotations.id, id))
			.get();
		if (!row || row.db.nodeId !== nodeId)
			throw new CoreError('forbidden', 'This rotation is not on this node.', 403);
		if (row.rotation.status !== 'pending' && row.rotation.status !== 'running')
			throw new ConflictError('This rotation has already finished.');
		return {
			id: row.rotation.id,
			databaseId: row.db.id,
			role: row.rotation.role,
			password: this.ctx.secrets.open(row.db.orgId, row.rotation.secretSealed),
		};
	}

	applyRotationResults(nodeId: string, results: DatabaseRotationResult[]): void {
		const now = this.ctx.now();
		let changed = false;
		for (const result of results) {
			const row = this.ctx.db
				.select({ rotation: databaseRotations, db: databases })
				.from(databaseRotations)
				.innerJoin(databases, eq(databases.id, databaseRotations.databaseId))
				.where(eq(databaseRotations.id, result.taskId))
				.get();
			if (!row || row.db.nodeId !== nodeId) continue;
			if (row.rotation.status === 'ok' || row.rotation.status === 'failed') continue;
			if (result.status === 'ok') {
				this.ctx.sqlite.transaction(() => {
					this.ctx.db
						.update(databases)
						.set({
							...(result.role === 'owner'
								? { ownerSecret: row.rotation.secretSealed }
								: { monitorSecret: row.rotation.secretSealed }),
							message: null,
							updatedAt: now,
						})
						.where(eq(databases.id, row.db.id))
						.run();
					this.ctx.db
						.update(databaseRotations)
						.set({ status: 'ok', finishedAt: now, error: null })
						.where(eq(databaseRotations.id, row.rotation.id))
						.run();
					// Keep the built-in credential row in step with the live secret.
					this.ctx.db
						.update(databaseCredentials)
						.set({
							secretSealed: row.rotation.secretSealed,
							pendingSecretSealed: null,
							status: 'ready',
							updatedAt: now,
						})
						.where(
							and(
								eq(databaseCredentials.databaseId, row.db.id),
								eq(databaseCredentials.role, result.role),
							),
						)
						.run();
				})();
			} else {
				this.ctx.db
					.update(databaseRotations)
					.set({
						status: 'failed',
						finishedAt: now,
						error: result.error ?? 'Rotation failed on the node.',
					})
					.where(eq(databaseRotations.id, row.rotation.id))
					.run();
				this.ctx.db
					.update(databases)
					.set({ message: `Credential rotation failed: ${result.error ?? 'unknown error'}`, updatedAt: now })
					.where(eq(databases.id, row.db.id))
					.run();
			}
			this.ctx.audit.record({
				orgId: row.db.orgId,
				action: result.status === 'ok' ? 'database.rotate-ok' : 'database.rotate-failed',
				resource: 'database',
				resourceId: row.db.id,
				args: { name: row.db.name, role: result.role, rotationId: row.rotation.id },
				result: result.status === 'ok' ? 'ok' : 'error',
				...(result.status === 'ok' ? {} : { error: result.error ?? 'Rotation failed on the node.' }),
			});
			changed = true;
		}
		if (changed) this.ctx.projects.bump();
	}

	// ---------------------------------------------------------------- named credentials

	listCredentials(principal: Principal, name: string): DatabaseCredentialView[] {
		const db = this.requireRow(principal, name, { includeDeleted: true });
		this.requireDatabasePermission(principal, 'database:read', db);
		this.ensureBuiltInCredential(db.id, 'owner');
		if (databaseCapabilities(db.engine).monitorRole) this.ensureBuiltInCredential(db.id, 'monitor');
		return this.credentialsOf(db.id).map(toCredentialView);
	}

	createCredential(principal: Principal, name: string, raw: unknown): DatabaseCredentialView {
		const db = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:credentials', db);
		this.requireDatabasePermission(principal, 'database:update', db);
		const input = databaseCredentialCreateSchema.parse(raw ?? {}) as DatabaseCredentialCreate;
		this.ctx.moves.assertNotMoving(db);
		this.requireCapability(db, 'namedCredentials', 'Named credentials');
		if (input.role !== 'app' && input.role !== 'readonly' && input.role !== 'backup')
			throw new ValidationError('Only app, readonly and backup credentials can be created.');
		const now = this.ctx.now();
		const id = newId('dbc_');
		const username = `yoal_${input.role}_${randomBytes(4).toString('hex')}`;
		this.ctx.db
			.insert(databaseCredentials)
			.values({
				id,
				orgId: db.orgId,
				databaseId: db.id,
				role: input.role,
				username,
				secretSealed: null,
				pendingSecretSealed: this.ctx.secrets.seal(db.orgId, password()),
				purpose: input.purpose ?? null,
				status: 'pending',
				expiresAt: input.expiresAt ? Date.parse(input.expiresAt) : null,
				createdBy: principal.userId,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.credential.create',
			resource: 'database',
			resourceId: db.id,
			args: { name, credentialId: id, role: input.role, username },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return toCredentialView(this.requireCredential(db.id, id));
	}

	rotateNamedCredential(principal: Principal, name: string, credentialId: string): DatabaseCredentialView {
		const db = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:credentials', db);
		this.requireDatabasePermission(principal, 'database:update', db);
		const credential = this.requireCredential(db.id, credentialId);
		if (credential.role === 'owner' || credential.role === 'monitor')
			throw new ValidationError('Rotate the owner or monitor credential with rotate_database_credentials.');
		if (credential.status === 'revoked') throw new ConflictError('This credential is revoked.');
		this.ctx.db
			.update(databaseCredentials)
			.set({
				pendingSecretSealed: this.ctx.secrets.seal(db.orgId, password()),
				status: 'pending',
				updatedAt: this.ctx.now(),
			})
			.where(eq(databaseCredentials.id, credential.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.credential.rotate',
			resource: 'database',
			resourceId: db.id,
			args: { name, credentialId, role: credential.role },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return toCredentialView(this.requireCredential(db.id, credential.id));
	}

	revokeCredential(principal: Principal, name: string, credentialId: string): DatabaseCredentialView {
		const db = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:credentials', db);
		this.requireDatabasePermission(principal, 'database:update', db);
		const credential = this.requireCredential(db.id, credentialId);
		if (credential.role === 'owner' || credential.role === 'monitor')
			throw new ValidationError('The built-in owner and monitor credentials cannot be revoked here.');
		if (credential.status === 'revoked') return toCredentialView(credential);
		// Revoking a credential an app connects with would lock that app out at its next start.
		const users = this.attachmentsUsing(credential.id);
		if (users.length > 0)
			throw new ConflictError(
				`${users.join(', ')} ${users.length === 1 ? 'connects' : 'connect'} as this credential. Detach ${users.length === 1 ? 'it' : 'them'} first.`,
			);
		const now = this.ctx.now();
		this.ctx.db
			.update(databaseCredentials)
			.set({ status: 'revoking', revokedAt: now, pendingSecretSealed: null, updatedAt: now })
			.where(eq(databaseCredentials.id, credential.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.credential.revoke',
			resource: 'database',
			resourceId: db.id,
			args: { name, credentialId, role: credential.role },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return toCredentialView(this.requireCredential(db.id, credential.id));
	}

	/**
	 * Reveal one credential's password, gated exactly like the owner URL (D58): the dashboard
	 * session or the CLI's API key with `database:credentials`, never MCP. Every read is audited.
	 */
	revealCredential(
		principal: Principal,
		name: string,
		credentialId: string,
	): DatabaseCredentialView & { password: string; publicUrl: string | null } {
		const db = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:credentials', db);
		this.assertCredentialRevealAllowed(principal);
		if (principal.credential === 'system')
			throw new CoreError('forbidden', 'Credential reveal needs a user session or API key.', 403);
		const credential = this.requireCredential(db.id, credentialId);
		if (credential.status !== 'ready' || credential.revokedAt !== null)
			throw new ConflictError('This credential is not active.');
		if (credential.expiresAt !== null && credential.expiresAt <= this.ctx.now())
			throw new ConflictError('This credential has expired.');
		const secret = credential.secretSealed
			? this.ctx.secrets.open(db.orgId, credential.secretSealed)
			: credential.role === 'owner'
				? this.ctx.secrets.open(db.orgId, db.ownerSecret)
				: null;
		if (!secret) throw new ConflictError('This credential has no active secret.');
		this.ctx.db
			.update(databaseCredentials)
			.set({ lastUsedAt: this.ctx.now() })
			.where(eq(databaseCredentials.id, credential.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.credentials.reveal',
			resource: 'database',
			resourceId: db.id,
			args: { name, credentialId, role: credential.role },
			result: 'ok',
		});
		return {
			...toCredentialView(credential),
			password: secret,
			// The outside URL when public access lets this role in (D241); revealed under the same audit.
			publicUrl: this.ctx.databasePublicAccess.publicUrlFor(db, { id: credential.id, username: credential.username, password: secret }),
		};
	}

	credentialTasksForNode(nodeId: string): DatabaseCredentialTask[] {
		return this.ctx.db
			.select({ credential: databaseCredentials, db: databases })
			.from(databaseCredentials)
			.innerJoin(databases, eq(databases.id, databaseCredentials.databaseId))
			.where(
				and(
					eq(databases.nodeId, nodeId),
					inArray(databaseCredentials.status, ['pending', 'revoking']),
					isNull(databases.deletedAt),
				),
			)
			.all()
			.map(({ credential }) => ({
				id: credential.id,
				databaseId: credential.databaseId,
				action: credential.status === 'revoking' ? ('revoke' as const) : ('grant' as const),
				role: credential.role,
				username: credential.username,
			}));
	}

	credentialActivation(nodeId: string, id: string): DatabaseCredentialActivation {
		const row = this.ctx.db
			.select({ credential: databaseCredentials, db: databases })
			.from(databaseCredentials)
			.innerJoin(databases, eq(databases.id, databaseCredentials.databaseId))
			.where(eq(databaseCredentials.id, id))
			.get();
		if (!row || row.db.nodeId !== nodeId)
			throw new CoreError('forbidden', 'This credential is not on this node.', 403);
		if (row.credential.status !== 'pending' && row.credential.status !== 'revoking')
			throw new ConflictError('This credential task has already finished.');
		const action = row.credential.status === 'revoking' ? ('revoke' as const) : ('grant' as const);
		const password =
			action === 'grant' && row.credential.pendingSecretSealed
				? this.ctx.secrets.open(row.db.orgId, row.credential.pendingSecretSealed)
				: undefined;
		return {
			id: row.credential.id,
			databaseId: row.db.id,
			action,
			role: row.credential.role,
			username: row.credential.username,
			...(password ? { password } : {}),
		};
	}

	applyCredentialResults(nodeId: string, results: DatabaseCredentialResult[]): void {
		const now = this.ctx.now();
		let changed = false;
		for (const result of results) {
			const row = this.ctx.db
				.select({ credential: databaseCredentials, db: databases })
				.from(databaseCredentials)
				.innerJoin(databases, eq(databases.id, databaseCredentials.databaseId))
				.where(eq(databaseCredentials.id, result.taskId))
				.get();
			if (!row || row.db.nodeId !== nodeId) continue;
			if (row.credential.status === 'ready' || row.credential.status === 'revoked') continue;
			const action = row.credential.status === 'revoking' ? ('revoke' as const) : ('grant' as const);
			if (result.status === 'ok') {
				this.ctx.db
					.update(databaseCredentials)
					.set(
						action === 'revoke'
							? {
									status: 'revoked',
									pendingSecretSealed: null,
									revokedAt: now,
									updatedAt: now,
								}
							: {
									status: 'ready',
									secretSealed: row.credential.pendingSecretSealed,
									pendingSecretSealed: null,
									updatedAt: now,
								},
					)
					.where(eq(databaseCredentials.id, row.credential.id))
					.run();
			} else {
				this.ctx.db
					.update(databaseCredentials)
					.set({
						status: action === 'revoke' ? 'revoked' : 'failed',
						pendingSecretSealed: null,
						updatedAt: now,
					})
					.where(eq(databaseCredentials.id, row.credential.id))
					.run();
			}
			this.ctx.audit.record({
				orgId: row.db.orgId,
				action: result.status === 'ok' ? 'database.credential.ready' : 'database.credential.failed',
				resource: 'database',
				resourceId: row.db.id,
				args: { name: row.db.name, credentialId: row.credential.id, action },
				result: result.status === 'ok' ? 'ok' : 'error',
				...(result.status === 'ok' ? {} : { error: result.error ?? 'Credential task failed on the node.' }),
			});
			changed = true;
		}
		if (changed) this.ctx.projects.bump();
	}

	private credentialsOf(databaseId: string): Array<typeof databaseCredentials.$inferSelect> {
		return this.ctx.db
			.select()
			.from(databaseCredentials)
			.where(eq(databaseCredentials.databaseId, databaseId))
			.orderBy(desc(databaseCredentials.createdAt))
			.all();
	}

	private requireCredential(databaseId: string, credentialId: string): typeof databaseCredentials.$inferSelect {
		const row = this.ctx.db
			.select()
			.from(databaseCredentials)
			.where(and(eq(databaseCredentials.databaseId, databaseId), eq(databaseCredentials.id, credentialId)))
			.get();
		if (!row) throw new NotFoundError('Database credential');
		return row;
	}

	/**
	 * The named credential an attachment should connect as: an id, or a role when exactly one ready
	 * credential has it. Only ready app/readonly/backup credentials qualify.
	 */
	private attachableCredential(db: DatabaseRow, ref: string): CredentialRow {
		this.requireCapability(db, 'namedCredentials', 'Named credentials');
		const live = this.credentialsOf(db.id).filter(
			(item) => namedCredential(item) !== null && item.status !== 'revoked' && item.status !== 'revoking',
		);
		let credential: CredentialRow | undefined;
		if (ref === 'app' || ref === 'readonly' || ref === 'backup') {
			const matches = live.filter((item) => item.role === ref && item.status === 'ready');
			if (matches.length === 0)
				throw new NotFoundError(`A ready ${ref} credential on "${db.name}"`);
			if (matches.length > 1)
				throw new ValidationError(
					`"${db.name}" has ${matches.length} ready ${ref} credentials; pass the credential id instead.`,
				);
			credential = matches[0];
		} else {
			credential = live.find((item) => item.id === ref);
			if (!credential) throw new NotFoundError(`Credential "${ref}" on "${db.name}"`);
		}
		if (!credential || credential.status !== 'ready' || !credential.secretSealed)
			throw new ConflictError('That credential is not ready yet. Wait for the node to provision it.');
		if (credential.expiresAt !== null && credential.expiresAt <= this.ctx.now())
			throw new ConflictError('That credential has expired.');
		return credential;
	}

	/** Slugs of live projects whose attachment connects as this credential. */
	private attachmentsUsing(credentialId: string): string[] {
		return this.ctx.db
			.select({ slug: projects.slug })
			.from(databaseAttachments)
			.innerJoin(projects, eq(projects.id, databaseAttachments.projectId))
			.where(and(eq(databaseAttachments.credentialId, credentialId), isNull(projects.deletedAt)))
			.all()
			.map((row) => row.slug)
			.sort();
	}

	// ---------------------------------------------------------------- backups

	/** Backup policy and last known result for one database. */
	backupSummary(row: DatabaseRow, targetChoice?: BackupTargetChoiceView): DatabaseBackupSummary {
		return {
			enabled: row.backupEnabled,
			schedule: row.backupSchedule,
			retentionDays: row.backupRetentionDays,
			nextBackupAt: row.nextBackupAt ? new Date(row.nextBackupAt).toISOString() : null,
			lastBackupAt: row.lastBackupAt ? new Date(row.lastBackupAt).toISOString() : null,
			lastBackupStatus: row.lastBackupStatus ?? null,
			lastBackupError: row.lastBackupError,
			lastVerifiedAt: row.lastVerifiedAt ? new Date(row.lastVerifiedAt).toISOString() : null,
			pendingRestoreId: row.pendingRestoreId,
			verify: {
				intervalDays: row.verifyIntervalDays,
				nextAt: row.nextVerifyAt ? new Date(row.nextVerifyAt).toISOString() : null,
				runningSince: row.verifyStartedAt ? new Date(row.verifyStartedAt).toISOString() : null,
				runningBackupId: row.verifyBackupId,
				lastAt: row.lastVerifyAt ? new Date(row.lastVerifyAt).toISOString() : null,
				lastStatus: row.lastVerifyStatus ?? null,
				lastError: row.lastVerifyError,
			},
			target: targetChoice ?? this.ctx.backupTargets.choiceFor(row.orgId, 'databases', row.backupTargetId),
			targetIsOwn: row.backupTargetId !== null,
		};
	}

	backupPolicy(principal: Principal, name: string): DatabaseBackupSummary {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:read', row);
		return this.backupSummary(row);
	}

	setBackupPolicy(principal: Principal, name: string, raw: unknown): DatabaseBackupSummary {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:update', row);
		const patch = databaseBackupPolicySchema.parse(raw);
		this.requireCapability(row, 'backups', 'Backups');
		const schedule = patch.schedule ?? row.backupSchedule;
		const enabled = patch.enabled ?? row.backupEnabled;
		if (enabled) {
			const next = nextCronTime(schedule, this.ctx.now());
			if (next === null)
				throw new ValidationError(`Backup schedule "${schedule}" never fires; check the cron fields.`);
		}
		// D255: the database's own target; null follows the org's database default again.
		const target = patch.target === undefined ? undefined : this.ctx.backupTargets.resolveChoice(row.orgId, 'databases', patch.target);
		const now = this.ctx.now();
		this.ctx.db
			.update(databases)
			.set({
				backupEnabled: enabled,
				backupSchedule: schedule,
				...(patch.retentionDays !== undefined ? { backupRetentionDays: patch.retentionDays } : {}),
				...(target !== undefined ? { backupTargetId: target?.id ?? null } : {}),
				...(patch.verifyIntervalDays !== undefined
					? {
							verifyIntervalDays: patch.verifyIntervalDays,
							// A new interval reschedules from now; 0 clears the schedule (D414).
							nextVerifyAt: patch.verifyIntervalDays > 0 ? now + patch.verifyIntervalDays * 86_400_000 : null,
						}
					: {}),
				nextBackupAt: enabled ? nextCronTime(schedule, now) : null,
				updatedAt: now,
			})
			.where(eq(databases.id, row.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.backup-policy',
			resource: 'database',
			resourceId: row.id,
			args: { name, ...patch, ...(target !== undefined ? { target: target?.name ?? null } : {}) },
			result: 'ok',
		});
		return this.backupSummary(this.requireRow(principal, name));
	}

	listBackups(principal: Principal, name: string, options: { includeDeleted?: boolean } = {}): DatabaseBackupView[] {
		const db = this.requireRow(principal, name, options);
		this.requireDatabasePermission(principal, 'database:read', db);
		return this.ctx.db
			.select()
			.from(databaseBackups)
			.where(eq(databaseBackups.databaseId, db.id))
			.orderBy(desc(databaseBackups.createdAt))
			.all()
			.map((row) => this.toBackupView(row, db.name, db.engine));
	}

	getBackup(principal: Principal, name: string, backupId: string): DatabaseBackupView {
		const db = this.requireRow(principal, name, { includeDeleted: true });
		this.requireDatabasePermission(principal, 'database:read', db);
		const row = this.ctx.db
			.select()
			.from(databaseBackups)
			.where(and(eq(databaseBackups.id, backupId), eq(databaseBackups.databaseId, db.id)))
			.get();
		if (!row) throw new NotFoundError('Backup');
		return this.toBackupView(row, db.name, db.engine);
	}

	/** Queue a dump now. The node picks it up on its next desired-state pull. */
	createBackup(principal: Principal, name: string, raw: unknown = {}): DatabaseBackupView {
		const db = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:update', db);
		const input = databaseBackupCreateSchema.parse(raw);
		this.ctx.moves.assertNotMoving(db);
		this.requireCapability(db, 'backups', 'Backups');
		const pending = this.ctx.db
			.select({ id: databaseBackups.id })
			.from(databaseBackups)
			.where(and(eq(databaseBackups.databaseId, db.id), inArray(databaseBackups.status, ['pending', 'running'])))
			.get();
		if (pending) throw new ConflictError(`A backup for "${name}" is already running.`);
		const now = this.ctx.now();
		const id = newId('bkp_');
		this.ctx.db
			.insert(databaseBackups)
			.values({
				id,
				orgId: db.orgId,
				databaseId: db.id,
				kind: 'manual',
				status: 'pending',
				objectKey: backupObjectKey(db.orgId, db.id, id),
				...this.ctx.backupTargets.placementFor(db.orgId, undefined, { service: 'databases', resourceTargetId: db.backupTargetId }),
				pinned: input.pinned,
				createdBy: principal.userId,
				createdAt: now,
				expiresAt: now + db.backupRetentionDays * DAY_MS,
			})
			.run();
		this.ctx.db
			.update(databases)
			.set({ lastBackupStatus: 'pending', lastBackupError: null, updatedAt: now })
			.where(eq(databases.id, db.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.backup',
			resource: 'database',
			resourceId: db.id,
			args: { name, backupId: id },
			result: 'ok',
		});
		// Every backup is an activity (D315); a manual one is followed by the person who asked.
		this.ctx.inbox?.activities.track({
			source: 'backup',
			sourceId: id,
			kind: 'database.backup',
			title: `Back up ${name}`,
			orgId: db.orgId,
			visibility: 'org',
			status: 'queued',
			message: 'Waiting for the node to start the dump…',
			subject: { kind: 'database', id: db.id, label: name },
			actor: { type: 'user', id: principal.userId },
			href: `/databases/${encodeURIComponent(name)}?tab=backups`,
		});
		this.ctx.projects.bump(principal.orgId);
		return this.getBackup(principal, name, id);
	}

	/** Delete one artifact. The object goes first; a missing object is treated as already gone. */
	async deleteBackup(principal: Principal, name: string, backupId: string): Promise<void> {
		const db = this.requireRow(principal, name, { includeDeleted: true });
		this.requireDatabasePermission(principal, 'database:delete', db);
		const backup = this.ctx.db
			.select()
			.from(databaseBackups)
			.where(and(eq(databaseBackups.id, backupId), eq(databaseBackups.databaseId, db.id)))
			.get();
		if (!backup) throw new NotFoundError('Backup');
		if (backup.status === 'pending' || backup.status === 'running')
			throw new ConflictError('Wait for the backup to finish before deleting it.');
		if (db.pendingRestoreId === backup.id)
			throw new ConflictError('This backup is being restored into a database right now.');
		// The object is deleted from the target it was written to, not the one that applies now. When
		// that target was deleted the object cannot be reached: drop the row and say where it was left.
		const recorded = this.ctx.backupTargets.openRecorded(backup);
		if (recorded.available) {
			if (recorded.target) this.ctx.backupTargets.assertDeleteAllowed(recorded.target);
			await recorded.store.delete(backup.objectKey).catch(() => undefined);
		}
		this.ctx.db.delete(databaseBackups).where(eq(databaseBackups.id, backup.id)).run();
		this.ctx.audit.record({
			principal,
			action: 'database.backup-delete',
			resource: 'database',
			resourceId: db.id,
			args: {
				name,
				backupId,
				targetId: recorded.location.id,
				location: recorded.location.location,
				objectDeleted: recorded.available,
			},
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
	}

	/**
	 * Restore a backup into a brand-new database (the default and the only mode in v1). The new
	 * instance gets new credentials and is marked `pendingRestoreId` until its node confirms the
	 * `pg_restore` succeeded; consumers can attach it immediately.
	 */
	restoreBackup(principal: Principal, sourceName: string, backupId: string, raw: unknown): DatabaseView {
		// The new database may carry a project, but it does not exist yet, so creation is org-scoped
		// (`create` re-checks it and the project attachment separately).
		this.ctx.iam.require(principal, 'database:create', { type: 'org' });
		const source = this.requireRow(principal, sourceName, { includeDeleted: true });
		const backup = this.ctx.db
			.select()
			.from(databaseBackups)
			.where(and(eq(databaseBackups.id, backupId), eq(databaseBackups.databaseId, source.id)))
			.get();
		if (!backup) throw new NotFoundError('Backup');
		if (backup.status !== 'ok')
			throw new ConflictError(`Backup "${backupId}" is ${backup.status}; only a completed backup can be restored.`);
		// Fail before creating anything when the recorded target is gone.
		this.ctx.backupTargets.requireRecorded(backup);
		const input = databaseRestoreSchema.parse(raw);
		const created = this.create(principal, {
			name: input.name,
			engine: source.engine,
			version: source.version,
			variant: source.variant,
			placement: input.placement,
			...(input.memoryMb !== undefined ? { memoryMb: input.memoryMb } : {}),
			...(input.cpus !== undefined ? { cpus: input.cpus } : {}),
			...(input.storageMb !== undefined ? { storageMb: input.storageMb } : {}),
			...(input.storage !== undefined ? { storage: input.storage } : {}),
			...(input.project !== undefined ? { project: input.project } : {}),
			...(input.envPrefix !== undefined ? { envPrefix: input.envPrefix } : {}),
			extensions: parseJson(source.extensionsJson, []),
			pooler: source.poolerEnabled,
		});
		const row = this.requireRow(principal, input.name);
		this.ctx.db
			.update(databases)
			.set({
				pendingRestoreId: backup.id,
				// No scheduled dump can fire while the new instance is still being restored.
				backupEnabled: false,
				nextBackupAt: null,
				message: `Restoring backup ${backup.id}.`,
				updatedAt: this.ctx.now(),
			})
			.where(eq(databases.id, row.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.restore-backup',
			resource: 'database',
			resourceId: row.id,
			args: { source: sourceName, backupId, name: input.name },
			result: 'ok',
		});
		this.ctx.inbox?.activities.track({
			source: 'restore',
			sourceId: `${row.id}:${backup.id}`,
			kind: 'database.restore',
			title: `Restore ${sourceName} into ${input.name}`,
			orgId: row.orgId,
			visibility: 'org',
			status: 'queued',
			message: 'Waiting for the new database to start…',
			subject: { kind: 'database', id: row.id, label: input.name },
			actor: { type: 'user', id: principal.userId },
			href: `/databases/${encodeURIComponent(input.name)}`,
			broadcast: { failure: 'backup.failed', permission: 'database:read' },
		});
		this.ctx.projects.bump(principal.orgId);
		return this.toView(this.requireRow(principal, input.name));
	}

	/**
	 * Maintenance: queue one scheduled backup per database whose `nextBackupAt` is due. A database
	 * with a pending/running backup is skipped so a slow dump cannot pile up.
	 */
	tickBackups(now = this.ctx.now()): number {
		const due = this.ctx.db
			.select()
			.from(databases)
			.where(
				and(
					isNull(databases.deletedAt),
					eq(databases.backupEnabled, true),
					isNotNull(databases.nextBackupAt),
					lte(databases.nextBackupAt, now),
				),
			)
			.all();
		let queued = 0;
		for (const db of due) {
			// Engines without backups are created with the policy off; skip any row that predates it.
			if (!databaseCapabilities(db.engine).backups) continue;
			const busy = this.ctx.db
				.select({ id: databaseBackups.id })
				.from(databaseBackups)
				.where(
					and(
						eq(databaseBackups.databaseId, db.id),
						inArray(databaseBackups.status, ['pending', 'running']),
					),
				)
				.get();
			const next = nextCronTime(db.backupSchedule, now);
			if (busy || next === null) {
				this.ctx.db
					.update(databases)
					.set({
						nextBackupAt: next,
						...(next === null
							? {
									backupEnabled: false,
									lastBackupError: `Backup schedule "${db.backupSchedule}" never fires.`,
								}
							: {}),
						updatedAt: now,
					})
					.where(eq(databases.id, db.id))
					.run();
				continue;
			}
			const id = newId('bkp_');
			this.ctx.sqlite.transaction(() => {
				this.ctx.db
					.insert(databaseBackups)
					.values({
						id,
						orgId: db.orgId,
						databaseId: db.id,
						kind: 'scheduled',
						status: 'pending',
						objectKey: backupObjectKey(db.orgId, db.id, id),
						...this.ctx.backupTargets.placementFor(db.orgId, undefined, { service: 'databases', resourceTargetId: db.backupTargetId }),
						createdBy: 'system',
						createdAt: now,
						expiresAt: now + db.backupRetentionDays * DAY_MS,
					})
					.run();
				this.ctx.db
					.update(databases)
					.set({
						nextBackupAt: next,
						lastBackupStatus: 'pending',
						lastBackupError: null,
						updatedAt: now,
					})
					.where(eq(databases.id, db.id))
					.run();
			})();
			this.ctx.audit.record({
				orgId: db.orgId,
				action: 'database.backup',
				resource: 'database',
				resourceId: db.id,
				args: { name: db.name, backupId: id, scheduled: true },
				result: 'ok',
			});
			// A system actor has no followers, so a scheduled backup that succeeds tells nobody; a
			// failure still notifies the org as `backup.failed` from `emitBackup` (D315).
			this.ctx.inbox?.activities.track({
				source: 'backup',
				sourceId: id,
				kind: 'database.backup.scheduled',
				title: `Scheduled backup of ${db.name}`,
				orgId: db.orgId,
				visibility: 'org',
				status: 'queued',
				message: 'Waiting for the node to start the dump…',
				subject: { kind: 'database', id: db.id, label: db.name },
				actor: { type: 'system', name: 'Backup schedule' },
				href: `/databases/${encodeURIComponent(db.name)}?tab=backups`,
			});
			queued += 1;
		}
		if (queued > 0) this.ctx.projects.bump();
		return queued;
	}

	/**
	 * Tasks for one node. Presigned URLs expire in an hour; a pending task whose URL expired is
	 * regenerated on the next pull without changing the backup row.
	 */
	async backupTasksForNode(nodeId: string): Promise<DatabaseBackupTask[]> {
		const tasks: DatabaseBackupTask[] = [];
		// Work whose recorded target was deleted can never run; fail it instead of leaving it pending.
		const unreachable: DatabaseBackupResult[] = [];
		const backups = this.ctx.db
			.select({ backup: databaseBackups, db: databases })
			.from(databaseBackups)
			.innerJoin(databases, eq(databases.id, databaseBackups.databaseId))
			.where(and(eq(databases.nodeId, nodeId), eq(databaseBackups.status, 'pending'), isNull(databases.deletedAt)))
			.all();
		for (const { backup, db } of backups) {
			// The target recorded when the backup was queued, even if the default changed since.
			const recorded = this.ctx.backupTargets.openRecorded(backup);
			if (!recorded.available) {
				unreachable.push({ taskId: backup.id, action: 'backup', databaseId: db.id, backupId: null, status: 'failed', error: recorded.reason });
				continue;
			}
			const { store } = recorded;
			this.ctx.inbox?.activities.update('backup', backup.id, { status: 'running', message: 'Dumping on the node…' });
			tasks.push({
				id: backup.id,
				action: 'backup',
				databaseId: db.id,
				databaseName: databaseIdentifier(db.name),
				engine: db.engine,
				backupId: null,
				objectKey: backup.objectKey,
				url: await store.presignPut(backup.objectKey, BACKUP_TASK_TTL_SECONDS, 'application/octet-stream'),
				format: databaseBackupFormat(db.engine) ?? 'pg_dump-custom',
			});
		}
		const restores = this.ctx.db
			.select()
			.from(databases)
			.where(and(eq(databases.nodeId, nodeId), isNotNull(databases.pendingRestoreId), isNull(databases.deletedAt)))
			.all();
		for (const db of restores) {
			const backup = this.ctx.db
				.select()
				.from(databaseBackups)
				.where(eq(databaseBackups.id, db.pendingRestoreId!))
				.get();
			if (!backup) continue;
			const recorded = this.ctx.backupTargets.openRecorded(backup);
			if (!recorded.available) {
				unreachable.push({
					taskId: `restore:${db.id}`,
					action: 'restore',
					databaseId: db.id,
					backupId: backup.id,
					status: 'failed',
					error: recorded.reason,
				});
				continue;
			}
			const { store } = recorded;
			this.ctx.inbox?.activities.update('restore', `${db.id}:${backup.id}`, { status: 'running', message: 'Restoring on the node…' });
			tasks.push({
				id: `restore:${db.id}`,
				action: 'restore',
				databaseId: db.id,
				databaseName: databaseIdentifier(db.name),
				engine: db.engine,
				backupId: backup.id,
				objectKey: backup.objectKey,
				url: await store.presignGet(backup.objectKey, BACKUP_TASK_TTL_SECONDS),
				format: databaseBackupFormat(db.engine) ?? 'pg_dump-custom',
			});
		}
		if (unreachable.length > 0) this.applyBackupResults(nodeId, unreachable);
		return tasks;
	}

	/** Record dump/restore outcomes from a node's heartbeat. */
	applyBackupResults(nodeId: string, results: DatabaseBackupResult[]): void {
		const now = this.ctx.now();
		let changed = false;
		for (const result of results) {
			if (result.action === 'backup') {
				const backup = this.ctx.db
					.select({ backup: databaseBackups, db: databases })
					.from(databaseBackups)
					.innerJoin(databases, eq(databases.id, databaseBackups.databaseId))
					.where(eq(databaseBackups.id, result.taskId))
					.get();
				if (!backup || backup.db.nodeId !== nodeId) continue;
				if (backup.backup.status === 'ok' || backup.backup.status === 'failed') continue;
				const ok = result.status === 'ok';
				this.ctx.db
					.update(databaseBackups)
					.set({
						status: ok ? 'ok' : 'failed',
						sizeBytes: result.sizeBytes ?? backup.backup.sizeBytes,
						sha256: result.sha256 ?? backup.backup.sha256,
						error: ok ? null : result.error ?? 'Backup failed on the node.',
						startedAt: backup.backup.startedAt ?? now,
						finishedAt: now,
					})
					.where(eq(databaseBackups.id, backup.backup.id))
					.run();
				this.ctx.db
					.update(databases)
					.set({
						lastBackupAt: ok ? now : backup.db.lastBackupAt,
						lastBackupStatus: ok ? 'ok' : 'failed',
						lastBackupError: ok ? null : result.error ?? 'Backup failed on the node.',
						updatedAt: now,
					})
					.where(eq(databases.id, backup.db.id))
					.run();
				this.ctx.audit.record({
					orgId: backup.db.orgId,
					action: ok ? 'database.backup-ok' : 'database.backup-failed',
					resource: 'database',
					resourceId: backup.db.id,
					args: { name: backup.db.name, backupId: backup.backup.id, sizeBytes: result.sizeBytes ?? null },
					result: ok ? 'ok' : 'error',
					...(ok ? {} : { error: result.error ?? 'Backup failed on the node.' }),
				});
				this.ctx.events.emitBackup(backup.db.orgId, backup.db.id, ok ? 'completed' : 'failed', {
					database: backup.db.name,
					databaseId: backup.db.id,
					engine: backup.db.engine,
					backupId: backup.backup.id,
					sizeBytes: result.sizeBytes ?? backup.backup.sizeBytes ?? null,
					error: ok ? null : result.error ?? 'Backup failed on the node.',
				});
				this.ctx.inbox?.activities.update('backup', backup.backup.id, {
					status: ok ? 'succeeded' : 'failed',
					message: ok ? `Backed up ${backup.db.name}${result.sizeBytes ? ` (${(result.sizeBytes / 1048576).toFixed(1)} MiB)` : ''}.` : null,
					error: ok ? null : result.error ?? 'Backup failed on the node.',
				});
				// A move's final dump advances the move (D97).
				this.ctx.moves.onBackupResult(backup.backup.id, ok, ok ? null : result.error ?? 'Backup failed on the node.');
				changed = true;
				continue;
			}

			const db = this.ctx.db
				.select()
				.from(databases)
				.where(and(eq(databases.id, result.databaseId), eq(databases.nodeId, nodeId)))
				.get();
			if (!db || !db.pendingRestoreId) continue;
			const backup = this.ctx.db
				.select()
				.from(databaseBackups)
				.where(eq(databaseBackups.id, db.pendingRestoreId))
				.get();
			if (!backup) continue;
			const ok = result.status === 'ok';
			// The restored data may not carry the studio principal (a move restores into a new node).
			if (ok) this.ctx.databaseStudio.principals.invalidate(db.id, 'restore');
			// A moving database finishes (or rolls back) its move instead of the restore-to-new path.
			if (this.ctx.moves.onRestoreResult(db, ok, ok ? null : result.error ?? 'Restore failed on the node.')) {
				changed = true;
				continue;
			}
			this.ctx.db
				.update(databases)
				.set({
					pendingRestoreId: null,
					message: ok ? null : `Restore failed: ${result.error ?? 'unknown error'}`,
					status: ok ? db.status : 'running',
					// A verification's scratch copy (D414) never takes backups of its own.
					backupEnabled: ok && !db.verifySourceId,
					nextBackupAt: ok && !db.verifySourceId ? nextCronTime(db.backupSchedule, now) : null,
					lastVerifiedAt: ok ? now : db.lastVerifiedAt,
					updatedAt: now,
				})
				.where(eq(databases.id, db.id))
				.run();
			if (ok) {
				this.ctx.db
					.update(databaseBackups)
					.set({ verifiedAt: now, restoredDatabaseId: db.id })
					.where(eq(databaseBackups.id, backup.id))
					.run();
				// The database the backup came from is what "verified N days ago" describes (D414).
				// A scheduled verification sets it only once its sanity check passes.
				if (!db.verifySourceId)
					this.ctx.db
						.update(databases)
						.set({ lastVerifiedAt: now })
						.where(eq(databases.id, backup.databaseId))
						.run();
			}
			this.ctx.inbox?.activities.update('restore', `${db.id}:${backup.id}`, {
				status: ok ? 'succeeded' : 'failed',
				message: ok ? `${db.name} is restored from backup ${backup.id}.` : null,
				error: ok ? null : result.error ?? 'Restore failed on the node.',
			});
			this.ctx.audit.record({
				orgId: db.orgId,
				action: ok ? 'database.restore-backup-ok' : 'database.restore-backup-failed',
				resource: 'database',
				resourceId: db.id,
				args: { name: db.name, backupId: backup.id },
				result: ok ? 'ok' : 'error',
				...(ok ? {} : { error: result.error ?? 'Restore failed on the node.' }),
			});
			changed = true;
		}
		if (changed) this.ctx.projects.bump();
	}

	/**
	 * Retention sweep; never deletes a pinned backup or the newest good backup of a database. Each
	 * object is deleted from the target it was recorded on. A backup whose target was deleted, or
	 * sits on a write-only target, is skipped: its row is the only record of where the object is.
	 */
	async pruneBackups(now = this.ctx.now()): Promise<number> {
		const candidates = this.ctx.db
			.select({ backup: databaseBackups, db: databases })
			.from(databaseBackups)
			.innerJoin(databases, eq(databases.id, databaseBackups.databaseId))
			.where(
				and(
					eq(databaseBackups.status, 'ok'),
					eq(databaseBackups.pinned, false),
					isNotNull(databaseBackups.expiresAt),
					lte(databaseBackups.expiresAt, now),
				),
			)
			.all();
		let removed = 0;
		const newestRestorable = new Map<string, string | null>();
		for (const { backup, db } of candidates) {
			if (!newestRestorable.has(db.id)) {
				// The newest ok backup Yoal can still reach; an unreachable newer one does not count.
				const good = this.ctx.db
					.select()
					.from(databaseBackups)
					.where(and(eq(databaseBackups.databaseId, db.id), eq(databaseBackups.status, 'ok')))
					.orderBy(desc(databaseBackups.createdAt))
					.all();
				const newest = good.find((row) => this.ctx.backupTargets.describeRecorded(row).available);
				newestRestorable.set(db.id, newest?.id ?? null);
			}
			if (newestRestorable.get(db.id) === backup.id) continue;
			const recorded = this.ctx.backupTargets.openRecorded(backup);
			if (!recorded.available || recorded.writeOnly) continue;
			await recorded.store.delete(backup.objectKey).catch(() => undefined);
			this.ctx.db.delete(databaseBackups).where(eq(databaseBackups.id, backup.id)).run();
			removed += 1;
		}
		if (removed > 0) this.ctx.projects.bump();
		return removed;
	}

	// ---------------------------------------------------------------- point-in-time recovery

	/** PITR state for one database (docs/PITR.md). Readable while the feature flag is off. */
	pitrStatus(principal: Principal, name: string): DatabasePitrStatus {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:read', row);
		const state = this.ctx.db.select().from(databasePitr).where(eq(databasePitr.databaseId, row.id)).get();
		let repo: DatabasePitrStatus['repo'];
		if (state) {
			// The fallback is only built when the stored view is unreadable: it needs a repository.
			const stored = parseJson<DatabasePitrStatus['repo'] | null>(state.repoJson, null);
			repo = stored ?? this.pitrRepoView(state.targetId);
		} else {
			repo = this.pitrRepoView(this.pitrDefaultTarget(row.orgId)?.id ?? null);
		}
		const toIso = (value: number | null | undefined) => (value ? new Date(value).toISOString() : null);
		return {
			databaseId: row.id,
			databaseName: row.name,
			enabled: state?.enabled ?? false,
			stanza: state?.stanza ?? pitrStanzaFor(row.id),
			status: state?.status ?? 'pending',
			repo,
			archiveStatus: state?.archiveStatus ?? null,
			archiveAt: toIso(state?.archiveAt),
			lastBaseBackupAt: toIso(state?.lastBaseBackupAt),
			lastBaseBackupType: state?.lastBaseBackupType ?? null,
			nextFullAt: toIso(state?.nextFullAt),
			nextDiffAt: toIso(state?.nextDiffAt),
			lastRestoreTargetAt: toIso(state?.lastRestoreTargetAt),
			lastRestoreDatabaseId: state?.lastRestoreDatabaseId ?? null,
			verifiedAt: toIso(state?.verifiedAt),
			error: state?.error ?? null,
			recoverableFrom: toIso(state?.recoverableFromAt),
			recoverableTo: toIso(state?.recoverableToAt),
			windowCheckedAt: toIso(state?.windowCheckedAt),
			target: state?.targetId ? { id: state.targetId, name: state.targetName ?? state.targetId } : null,
		};
	}

	/** Enable or disable WAL archiving and the full/diff base-backup schedule. */
	setPitrPolicy(principal: Principal, name: string, raw: unknown): DatabasePitrStatus {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:update', row);
		this.requirePitrFeature();
		const input = databasePitrPolicySchema.parse(raw);
		this.ctx.moves.assertNotMoving(row);
		this.requireCapability(row, 'pitr', 'Point-in-time recovery');
		const current = this.ctx.db.select().from(databasePitr).where(eq(databasePitr.databaseId, row.id)).get();
		// D255: a stanza stays on the repository it was created on while PITR is on; turning PITR on
		// picks the named target, else the org/platform PITR default, else the yoal.env repository.
		let pitrTarget: { id: string; name: string } | null;
		if (current?.enabled) {
			pitrTarget = current.targetId ? { id: current.targetId, name: current.targetName ?? current.targetId } : null;
			if (input.target !== undefined) {
				const asked = this.ctx.backupTargets.resolveChoice(row.orgId, 'pitr', input.target);
				if (asked?.id !== pitrTarget?.id)
					throw new ConflictError(
						`Point-in-time recovery for "${row.name}" keeps its repository on ${pitrTarget ? `"${pitrTarget.name}"` : 'the yoal.env repository'}. Turn it off first to start a new repository elsewhere.`,
					);
			}
		} else if (!input.enabled) {
			pitrTarget = current?.targetId ? { id: current.targetId, name: current.targetName ?? current.targetId } : null;
		} else if (input.target !== undefined) {
			pitrTarget = this.ctx.backupTargets.resolveChoice(row.orgId, 'pitr', input.target);
		} else {
			pitrTarget = this.pitrDefaultTarget(row.orgId);
		}
		const pitrRepo = pitrTarget ? this.ctx.backupTargets.pitrRepository(pitrTarget.id) : this.ctx.config.pitrRepository;
		if (input.enabled && pitrRepo) {
			const storeProblem = pitrStoreProblem(this.ctx, pitrRepo, row.nodeId);
			if (storeProblem) throw new ValidationError(storeProblem);
		}
		if (input.enabled) {
			// Only the standard Postgres 18 image has a pgBackRest build (docs/PITR.md).
			const unsupported = pitrUnsupportedReason(row.engine, row.version, row.variant);
			if (unsupported) throw new ValidationError(unsupported);
			// The PITR image and WAL archive follow a replica only once rewind/PITR with replicas is
			// opted in (HA-PLAN W10) and every node has an agent that understands it; off, the old
			// refusal stands.
			if (this.ctx.databaseReplicas.hasReplicas(row.id)) {
				const capable =
					this.pitrRewindForNode(row.nodeId) &&
					this.ctx.databaseReplicas.rowsFor(row.id).every((replica) => !replica.removingAt && this.pitrRewindForNode(replica.nodeId));
				if (!capable)
					throw new ValidationError(
						`"${row.name}" has read replicas; turning point-in-time recovery on needs YOAL_FEATURE_PITR_REWIND and the "${PITR_REWIND_CAPABILITY}" agent capability on every member, or remove the replicas first.`,
					);
			}
		}
		const now = this.ctx.now();
		const existing = current;
		const repo = this.pitrRepoView(pitrTarget?.id ?? null);
		let nextFullAt: number | null = null;
		let nextDiffAt: number | null = null;
		if (input.enabled) {
			nextFullAt = nextCronTime(PITR_FULL_SCHEDULE, now);
			nextDiffAt = nextCronTime(PITR_DIFF_SCHEDULE, now);
			if (nextFullAt === null || nextDiffAt === null)
				throw new ValidationError('The PITR base-backup schedule never fires; check the cron constants.');
		}
		if (existing) {
			this.ctx.db
				.update(databasePitr)
				.set({
					enabled: input.enabled,
					repoJson: JSON.stringify(repo),
					targetId: pitrTarget?.id ?? null,
					targetName: pitrTarget?.name ?? null,
					status: input.enabled ? 'pending' : existing.status,
					nextFullAt,
					nextDiffAt,
					error: input.enabled ? null : existing.error,
					updatedAt: now,
				})
				.where(eq(databasePitr.databaseId, row.id))
				.run();
		} else {
			this.ctx.db
				.insert(databasePitr)
				.values({
					databaseId: row.id,
					orgId: row.orgId,
					enabled: input.enabled,
					stanza: pitrStanzaFor(row.id),
					repoJson: JSON.stringify(repo),
					targetId: pitrTarget?.id ?? null,
					targetName: pitrTarget?.name ?? null,
					status: input.enabled ? 'pending' : 'paused',
					nextFullAt,
					nextDiffAt,
					createdAt: now,
					updatedAt: now,
				})
				.run();
		}
		// Backups and status checks need the PITR container; once it is off they can only fail.
		if (!input.enabled)
			this.ctx.db
				.update(databasePitrTasks)
				.set({ status: 'failed', finishedAt: now, error: 'Point-in-time recovery was turned off.' })
				.where(
					and(
						eq(databasePitrTasks.databaseId, row.id),
						inArray(databasePitrTasks.action, ['basebackup', 'status']),
						eq(databasePitrTasks.status, 'pending'),
					),
				)
				.run();
		// A window needs a base backup: take the first full one now instead of waiting for Sunday.
		// The node runs it once the database is back up on the PITR image.
		const firstBackup =
			input.enabled && !existing?.enabled ? this.queuePitrBaseBackup(row, 'full', now, principal.userId) : null;
		this.ctx.audit.record({
			principal,
			action: 'database.pitr-policy',
			resource: 'database',
			resourceId: row.id,
			args: {
				name,
				enabled: input.enabled,
				target: pitrTarget?.name ?? null,
				...(firstBackup ? { firstBackupTaskId: firstBackup } : {}),
			},
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return this.pitrStatus(principal, name);
	}

	/** Queue a base backup now; the scheduler handles the recurring full/diff pair. */
	pitrBackup(principal: Principal, name: string, raw: unknown = {}): DatabasePitrTask {
		const row = this.requireRow(principal, name);
		this.requireDatabasePermission(principal, 'database:update', row);
		this.requirePitrFeature();
		const input = databasePitrBackupSchema.parse(raw);
		const state = this.requirePitrEnabled(row);
		const now = this.ctx.now();
		const id = this.queuePitrBaseBackup(row, input.type, now, principal.userId);
		if (!id) throw new ConflictError(`A PITR base backup for "${name}" is already queued.`);
		this.ctx.db
			.update(databasePitr)
			.set({ status: 'pending', error: null, updatedAt: now })
			.where(eq(databasePitr.databaseId, row.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'database.pitr-basebackup',
			resource: 'database',
			resourceId: row.id,
			args: { name, type: input.type, taskId: id },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return {
			id,
			action: 'basebackup',
			databaseId: row.id,
			databaseName: databaseIdentifier(row.name),
			engine: row.engine,
			stanza: state.stanza,
			baseBackupType: input.type,
			targetDatabaseId: null,
			targetTime: null,
		};
	}

	/**
	 * Restore to a timestamp into a NEW database on the source's node. The target is created with
	 * fresh credentials and stays `pending` with scheduled dumps paused until the node verifies it.
	 */
	restoreToTimestamp(principal: Principal, sourceName: string, raw: unknown): DatabaseView {
		// The restored-to database is a new org resource, so creation is org-scoped (`create` re-checks).
		this.ctx.iam.require(principal, 'database:create', { type: 'org' });
		this.requirePitrFeature();
		const input = databasePitrRestoreSchema.parse(raw);
		const source = this.requireRow(principal, sourceName);
		const state = this.requirePitrEnabled(source);
		const targetTime = Date.parse(input.targetTime);
		const now = this.ctx.now();
		const check = validatePitrTargetTime(targetTime, now, PITR_RETENTION_DAYS);
		if (!check.ok) throw new ValidationError(check.message);
		const inWindow = validatePitrTargetInWindow(targetTime, this.pitrRestorableWindow(state, now));
		if (!inWindow.ok) throw new ValidationError(inWindow.message);
		const target = this.create(principal, {
			name: input.name,
			engine: source.engine,
			version: source.version,
			variant: source.variant,
			placement: source.nodeId,
			...(input.memoryMb !== undefined ? { memoryMb: input.memoryMb } : {}),
			...(input.cpus !== undefined ? { cpus: input.cpus } : {}),
			...(input.storageMb !== undefined ? { storageMb: input.storageMb } : {}),
			...(input.storage !== undefined ? { storage: input.storage } : {}),
			extensions: parseJson<string[]>(source.extensionsJson, []) as DatabaseCreate['extensions'],
			pooler: source.poolerEnabled,
		});
		const id = newId('pitr_');
		this.ctx.sqlite.transaction(() => {
			this.ctx.db
				.update(databases)
				.set({
					status: 'pending',
					message: `Restoring to ${new Date(targetTime).toISOString()}.`,
					backupEnabled: false,
					nextBackupAt: null,
					updatedAt: now,
				})
				.where(eq(databases.id, target.id))
				.run();
			this.ctx.db
				.insert(databasePitrTasks)
				.values({
					id,
					orgId: source.orgId,
					databaseId: source.id,
					targetDatabaseId: target.id,
					action: 'restore',
					status: 'pending',
					targetTime,
					createdBy: principal.userId,
					createdAt: now,
				})
				.run();
			this.ctx.db
				.update(databasePitr)
				.set({
					status: 'pending',
					lastRestoreTargetAt: targetTime,
					lastRestoreDatabaseId: target.id,
					error: null,
					updatedAt: now,
				})
				.where(eq(databasePitr.databaseId, source.id))
				.run();
		})();
		this.ctx.audit.record({
			principal,
			action: 'database.pitr-restore',
			resource: 'database',
			resourceId: target.id,
			args: { source: sourceName, name: input.name, targetTime: new Date(targetTime).toISOString(), taskId: id },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return this.toView(this.requireRow(principal, input.name));
	}

	/** Pending PITR tasks for one node, additive to the logical backup task list. */
	async pitrTasksForNode(nodeId: string): Promise<DatabasePitrTask[]> {
		if (!featureEnabled(this.ctx.config, 'PITR')) return [];
		const rows = this.ctx.db
			.select({ task: databasePitrTasks, db: databases, state: databasePitr })
			.from(databasePitrTasks)
			.innerJoin(databases, eq(databases.id, databasePitrTasks.databaseId))
			.leftJoin(databasePitr, eq(databasePitr.databaseId, databasePitrTasks.databaseId))
			.where(and(eq(databasePitrTasks.status, 'pending'), isNull(databases.deletedAt), eq(databases.nodeId, nodeId)))
			.all();
		return rows.flatMap(({ task, db, state }) => {
			// Every PITR task runs on the primary's node. pgBackRest cannot back up from a standby
			// with this single-host config (`backup-standby` needs both `pg1-*` and `pg2-*` hosts);
			// routing a backup to a replica is deferred until that two-host config exists. The
			// stanza is still the database's, so a later replica path writes the same history.
			const workload = this.pitrWorkloadFor(db);
			if (workload.nodeId !== nodeId) return [];
			return [
				{
					id: task.id,
					action: task.action,
					databaseId: db.id,
					databaseName: databaseIdentifier(db.name),
					...(workload.workloadId === db.id ? {} : { workloadId: workload.workloadId }),
					engine: db.engine,
					stanza: state?.stanza ?? pitrStanzaFor(db.id),
					baseBackupType: task.baseBackupType ?? null,
					targetDatabaseId: task.targetDatabaseId ?? null,
					targetTime: task.targetTime ?? null,
				},
			];
		});
	}

	/** Repository credentials for one node task; never reaches desired state or SQLite. */
	pitrActivation(nodeId: string, taskId: string): DatabasePitrActivation | DatabasePitrStoreActivation | DatabasePitrShareActivation {
		this.requirePitrFeature();
		const row = this.ctx.db
			.select({ task: databasePitrTasks, db: databases, state: databasePitr })
			.from(databasePitrTasks)
			.innerJoin(databases, eq(databases.id, databasePitrTasks.databaseId))
			.leftJoin(databasePitr, eq(databasePitr.databaseId, databasePitrTasks.databaseId))
			.where(eq(databasePitrTasks.id, taskId))
			.get();
		if (!row) throw new NotFoundError('PITR task');
		// PITR tasks run on the primary's node; backing up from a replica is deferred until the
		// two-host `pg1`/`pg2` pgBackRest configuration exists.
		if (row.db.nodeId !== nodeId)
			throw new CoreError('forbidden', 'This PITR task belongs to another node.', 403);
		// D255: the repository is the one the stanza was created on, never today's default.
		const repo = row.state?.targetId ? this.ctx.backupTargets.pitrRepository(row.state.targetId) : this.ctx.config.pitrRepository;
		if (!repo) throw new ValidationError(this.pitrRepoMissingMessage());
		const storeProblem = pitrStoreProblem(this.ctx, repo, nodeId);
		if (storeProblem) throw new ConflictError(storeProblem);
		return pitrActivationFor(
			{
				taskId: row.task.id,
				databaseId: row.db.id,
				action: row.task.action,
				stanza: row.state?.stanza ?? pitrStanzaFor(row.db.id),
				archiveTimeoutSeconds: PITR_ARCHIVE_TIMEOUT_SECONDS,
			},
			repo,
		);
	}

	/** Record base-backup, restore and status outcomes from a node heartbeat. */
	applyPitrResults(nodeId: string, results: DatabasePitrResult[]): void {
		const now = this.ctx.now();
		let changed = false;
		for (const result of results) {
			const row = this.ctx.db
				.select({ task: databasePitrTasks, db: databases })
				.from(databasePitrTasks)
				.innerJoin(databases, eq(databases.id, databasePitrTasks.databaseId))
				.where(eq(databasePitrTasks.id, result.taskId))
				.get();
			if (!row) continue;
			// Every PITR task (backup, restore, status) belongs to the primary's node.
			if (row.db.nodeId !== nodeId) continue;
			if (row.task.status === 'ok' || row.task.status === 'failed') continue;
			const ok = result.status === 'ok';
			this.ctx.db
				.update(databasePitrTasks)
				.set({
					status: ok ? 'ok' : 'failed',
					startedAt: row.task.startedAt ?? now,
					finishedAt: now,
					error: ok ? null : result.error ?? 'PITR task failed on the node.',
				})
				.where(eq(databasePitrTasks.id, row.task.id))
				.run();

			if (row.task.action === 'basebackup') {
				this.ctx.db
					.update(databasePitr)
					.set({
						status: ok ? 'ok' : 'failed',
						archiveStatus: ok ? 'ok' : 'failing',
						archiveAt: now,
						lastBaseBackupAt: ok ? now : undefined,
						lastBaseBackupType: ok ? (result.baseBackupType ?? row.task.baseBackupType) : undefined,
						error: ok ? null : result.error ?? 'Base backup failed on the node.',
						updatedAt: now,
					})
					.where(eq(databasePitr.databaseId, row.db.id))
					.run();
				// Refresh the window now rather than at the next 15-minute check.
				if (ok) this.queuePitrStatus(row.db, now);
			} else if (row.task.action === 'restore') {
				const targetId = row.task.targetDatabaseId;
				this.ctx.db
					.update(databasePitr)
					.set({
						status: ok ? 'ok' : 'failed',
						lastRestoreTargetAt: result.targetTime ?? row.task.targetTime ?? null,
						lastRestoreDatabaseId: targetId,
						verifiedAt: ok ? now : undefined,
						error: ok ? null : result.error ?? 'PITR restore failed on the node.',
						updatedAt: now,
					})
					.where(eq(databasePitr.databaseId, row.db.id))
					.run();
				if (targetId) {
					const target = this.ctx.db.select().from(databases).where(eq(databases.id, targetId)).get();
					if (target) {
						this.ctx.db
							.update(databases)
							.set({
								status: ok ? 'running' : 'failed',
								message: ok ? null : `PITR restore failed: ${result.error ?? 'unknown error'}`,
								backupEnabled: ok,
								nextBackupAt: ok ? nextCronTime(target.backupSchedule, now) : null,
								lastVerifiedAt: ok ? now : target.lastVerifiedAt,
								updatedAt: now,
							})
							.where(eq(databases.id, targetId))
							.run();
						// The restored cluster carries the source's roles: re-apply the target's own principal.
						if (ok) this.ctx.databaseStudio.principals.invalidate(targetId, 'pitr-restore');
					}
				}
			} else {
				const window = ok ? result.window : undefined;
				const archiveStatus = ok ? (result.archiveStatus ?? 'unknown') : 'unknown';
				const problem = !ok
					? (result.error ?? 'PITR status check failed on the node.')
					: (window?.repoMessage ??
						(archiveStatus === 'failing' ? 'WAL archiving is failing; new writes are not recoverable yet.' : null));
				this.ctx.db
					.update(databasePitr)
					.set({
						archiveStatus,
						archiveAt: now,
						...(window
							? {
									recoverableFromAt: window.recoverableFrom,
									recoverableToAt: window.recoverableTo,
									windowCheckedAt: now,
								}
							: {}),
						// A status check never clears a base-backup or restore failure; it records its own.
						...(problem ? { error: problem } : {}),
						updatedAt: now,
					})
					.where(eq(databasePitr.databaseId, row.db.id))
					.run();
			}
			this.ctx.audit.record({
				orgId: row.db.orgId,
				action: ok ? `database.pitr-${row.task.action}-ok` : `database.pitr-${row.task.action}-failed`,
				resource: 'database',
				resourceId: row.task.action === 'restore' && row.task.targetDatabaseId ? row.task.targetDatabaseId : row.db.id,
				args: { name: row.db.name, taskId: row.task.id, targetTime: row.task.targetTime },
				result: ok ? 'ok' : 'error',
				...(ok ? {} : { error: result.error ?? 'PITR task failed on the node.' }),
			});
			changed = true;
		}
		if (changed) this.ctx.projects.bump();
	}

	/**
	 * Maintenance sweep: enqueue due full/diff backups through the F4 scheduler, then claim the
	 * pitr kind only and turn each claim into a node task. `kind + key` prevents duplicate slots.
	 * Every enabled database also gets a `status` task every `PITR_STATUS_INTERVAL_MS`: it reports
	 * the recoverable window and rewrites the node's tmpfs config after a reboot.
	 */
	tickPitr(now = this.ctx.now()): number {
		if (!featureEnabled(this.ctx.config, 'PITR')) return 0;
		const rows = this.ctx.db.select().from(databasePitr).where(eq(databasePitr.enabled, true)).all();
		let statusQueued = 0;
		for (const row of rows) {
			const lastStatus = this.ctx.db
				.select({ createdAt: databasePitrTasks.createdAt })
				.from(databasePitrTasks)
				.where(and(eq(databasePitrTasks.databaseId, row.databaseId), eq(databasePitrTasks.action, 'status')))
				.orderBy(desc(databasePitrTasks.createdAt))
				.limit(1)
				.get();
			if (!lastStatus || now - lastStatus.createdAt >= PITR_STATUS_INTERVAL_MS) {
				const db = this.ctx.db.select().from(databases).where(eq(databases.id, row.databaseId)).get();
				if (db && !db.deletedAt && this.activePitr(db) && this.queuePitrStatus(db, now)) statusQueued += 1;
			}
			for (const [type, dueAt, schedule] of [
				['full', row.nextFullAt, PITR_FULL_SCHEDULE],
				['diff', row.nextDiffAt, PITR_DIFF_SCHEDULE],
			] as const) {
				if (dueAt === null || dueAt > now) continue;
				this.ctx.scheduler.enqueue({
					kind: PITR_SCHEDULER_KIND,
					key: `${row.databaseId}:${type}:${new Date(dueAt).toISOString()}`,
					runAt: dueAt,
					payload: { databaseId: row.databaseId, type },
				});
				const next = nextCronTime(schedule, now);
				this.ctx.db
					.update(databasePitr)
					.set(type === 'full' ? { nextFullAt: next, updatedAt: now } : { nextDiffAt: next, updatedAt: now })
					.where(eq(databasePitr.databaseId, row.databaseId))
					.run();
			}
		}
		let queued = 0;
		for (const claimed of this.ctx.scheduler.claim('maintenance:pitr', 50, now, undefined, PITR_SCHEDULER_KIND)) {
			try {
				const payload = claimed.payloadJson ? (JSON.parse(claimed.payloadJson) as { databaseId?: string; type?: string }) : {};
				const databaseId = payload.databaseId;
				const type =
					payload.type === 'full' || payload.type === 'diff' || payload.type === 'incr'
						? payload.type
						: null;
				if (!databaseId || !type) {
					this.ctx.scheduler.fail(claimed.id, 'PITR scheduler payload is invalid.');
					continue;
				}
				const db = this.ctx.db.select().from(databases).where(eq(databases.id, databaseId)).get();
				if (!db || db.deletedAt) {
					this.ctx.scheduler.complete(claimed.id, JSON.stringify({ skipped: 'database-gone' }));
					continue;
				}
				if (!this.queuePitrBaseBackup(db, type, now)) {
					this.ctx.scheduler.complete(claimed.id, JSON.stringify({ skipped: 'busy' }));
					continue;
				}
				this.ctx.scheduler.complete(claimed.id, JSON.stringify({ task: 'queued' }));
				queued += 1;
			} catch (error) {
				this.ctx.scheduler.fail(claimed.id, error instanceof Error ? error.message : String(error));
			}
		}
		if (queued + statusQueued > 0) this.ctx.projects.bump();
		return queued + statusQueued;
	}

	/**
	 * The PITR stanza a database's workload and a backup task use, or null when PITR is not active.
	 * Public so the replica service can give a replica of a PITR database the same image and stanza
	 * (HA-PLAN W10): the stanza follows the primary across a promotion.
	 */
	pitrRuntimeFor(row: DatabaseRow): { stanza: string; archiveTimeoutSeconds: number } | null {
		const state = this.activePitr(row);
		if (!state) return null;
		return { stanza: state.stanza, archiveTimeoutSeconds: PITR_ARCHIVE_TIMEOUT_SECONDS };
	}

	/** HA-PLAN W10: the opt-in flag that permits replicas of PITR databases and pg_rewind. */
	pitrRewindEnabled(): boolean {
		return featureEnabled(this.ctx.config, 'PITR_REWIND');
	}

	/**
	 * True when the flag is on and this node's agent advertises the W10 capability (fail closed).
	 * `db-member` is the Wave 3 name lane B/B' advertises; accept it as equivalent so a mixed fleet
	 * is not fail-closed while some nodes still report the lane-C capability name.
	 */
	pitrRewindForNode(nodeId: string): boolean {
		if (!this.pitrRewindEnabled()) return false;
		const node = this.ctx.db
			.select({ capabilitiesJson: nodes.capabilitiesJson })
			.from(nodes)
			.where(eq(nodes.id, nodeId))
			.get();
		return node
			? nodeHasCapability(node, PITR_REWIND_CAPABILITY) || nodeHasCapability(node, DB_MEMBER_CAPABILITY)
			: false;
	}

	/**
	 * The workload a PITR task runs in: the primary's own container. A replica's workload id would
	 * only exist on that replica's node, and pgBackRest needs the primary for this single-host
	 * config; backing up from a standby is deferred until `pg1`/`pg2` two-host configuration ships.
	 */
	pitrWorkloadFor(database: DatabaseRow): { workloadId: string; nodeId: string } {
		return { workloadId: database.id, nodeId: database.nodeId };
	}

	/** Queue a status check for one database now (a promotion writes the new primary's config). */
	queuePitrStatusFor(databaseId: string): void {
		const row = this.ctx.db.select().from(databases).where(eq(databases.id, databaseId)).get();
		if (row && this.activePitr(row) && this.queuePitrStatus(row, this.ctx.now())) this.ctx.projects.bump();
	}

	private requirePitrFeature(): void {
		if (!featureEnabled(this.ctx.config, 'PITR'))
			throw new ValidationError('PITR is disabled on this control plane (YOAL_FEATURE_PITR).');
	}

	private pitrRepoMissingMessage(): string {
		return 'PITR is enabled but no pgBackRest repository is configured; choose a backup target for point-in-time recovery (yoal backup-target default pitr <target>) or set YOAL_PITR_REPO_BUCKET, YOAL_PITR_ACCESS_KEY_ID and YOAL_PITR_SECRET_ACCESS_KEY.';
	}

	/** The credential-free view of a target's repository, or of the yoal.env one (`targetId` null). */
	private pitrRepoView(targetId: string | null = null): DatabasePitrStatus['repo'] {
		const repo = targetId ? this.ctx.backupTargets.pitrRepository(targetId) : this.ctx.config.pitrRepository;
		if (!repo) throw new ValidationError(this.pitrRepoMissingMessage());
		return pitrRepositoryView(repo);
	}

	/** The PITR default target for an org (D255); null means the yoal.env repository. */
	pitrDefaultTarget(orgId: string): { id: string; name: string } | null {
		const choice = this.ctx.backupTargets.choiceFor(orgId, 'pitr');
		return choice.targetId ? { id: choice.targetId, name: choice.targetName } : null;
	}

	/**
	 * The window a restore may target. The node's last status check bounds it; while that check
	 * found a healthy archive, WAL keeps landing every `archive_timeout`, so the upper bound moves
	 * with the clock (minus two archive timeouts of slack). A failing or unknown archive keeps it at
	 * the last archived segment.
	 */
	private pitrRestorableWindow(
		state: typeof databasePitr.$inferSelect,
		now: number,
	): { recoverableFrom: number | null; recoverableTo: number | null } {
		const from = state.recoverableFromAt ?? null;
		const to = state.recoverableToAt ?? null;
		if (from === null || to === null) return { recoverableFrom: null, recoverableTo: null };
		const live = state.archiveStatus === 'ok' ? now - 2 * PITR_ARCHIVE_TIMEOUT_SECONDS * 1000 : to;
		return { recoverableFrom: from, recoverableTo: Math.max(to, live) };
	}

	/**
	 * The PITR row that shapes this database's workload: archiving on (and the PITR image) only
	 * while the flag is on, the policy is enabled and the engine/version/variant has a pgBackRest
	 * build. Desired state and activation must agree, so both read it here.
	 */
	/**
	 * D292: the network share a database's PITR repository lives on, while the share is mounted on
	 * the database's node; null for any other repository or while it is not mounted. It is part of
	 * the activation version, so the database re-renders (and mounts its repository) once the node
	 * reports the share. A deleted target leaves it null and the activation endpoint explains why.
	 */
	private pitrRepoShare(
		state: typeof databasePitr.$inferSelect | undefined,
		nodeId: string,
	): { name: string; protocol: 'nfs' | 'smb'; pathPrefix: string } | null {
		if (!state?.targetId) return null;
		const target = this.ctx.backupTargets.getById(state.targetId);
		if (target?.kind !== 'share') return null;
		// An older helper refuses an unknown `database.pitr` key, which would stop the database.
		const node = this.ctx.db.select({ capabilitiesJson: nodes.capabilitiesJson }).from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node || !nodeHasCapability(node, PITR_SHARE_REPOS_CAPABILITY)) return null;
		let repo;
		try {
			repo = this.ctx.backupTargets.pitrRepository(state.targetId);
		} catch {
			return null;
		}
		if (!('share' in repo) || !repo.share) return null;
		return this.ctx.backupTargets.shareMountedOn(repo.share.name, nodeId) ? repo.share : null;
	}

	private activePitr(row: DatabaseRow): typeof databasePitr.$inferSelect | undefined {
		if (!databaseCapabilities(row.engine).pitr || !featureEnabled(this.ctx.config, 'PITR')) return undefined;
		if (pitrUnsupportedReason(row.engine, row.version, row.variant) !== null) return undefined;
		return this.ctx.db
			.select()
			.from(databasePitr)
			.where(and(eq(databasePitr.databaseId, row.id), eq(databasePitr.enabled, true)))
			.get();
	}

	/** Queue a `status` task unless one is already waiting (window refresh, config rewrite). */
	private queuePitrStatus(db: { id: string; orgId: string }, now: number, createdBy = 'system'): boolean {
		const waiting = this.ctx.db
			.select({ id: databasePitrTasks.id })
			.from(databasePitrTasks)
			.where(
				and(
					eq(databasePitrTasks.databaseId, db.id),
					eq(databasePitrTasks.action, 'status'),
					inArray(databasePitrTasks.status, ['pending', 'running']),
				),
			)
			.get();
		if (waiting) return false;
		this.ctx.db
			.insert(databasePitrTasks)
			.values({
				id: newId('pitr_'),
				orgId: db.orgId,
				databaseId: db.id,
				action: 'status',
				status: 'pending',
				createdBy,
				createdAt: now,
			})
			.run();
		return true;
	}

	/** Queue a base backup unless one is already waiting. Returns the new task id, or null. */
	private queuePitrBaseBackup(
		db: { id: string; orgId: string },
		type: 'full' | 'diff' | 'incr',
		now: number,
		createdBy = 'system',
	): string | null {
		const busy = this.ctx.db
			.select({ id: databasePitrTasks.id })
			.from(databasePitrTasks)
			.where(
				and(
					eq(databasePitrTasks.databaseId, db.id),
					eq(databasePitrTasks.action, 'basebackup'),
					inArray(databasePitrTasks.status, ['pending', 'running']),
				),
			)
			.get();
		if (busy) return null;
		const id = newId('pitr_');
		this.ctx.db
			.insert(databasePitrTasks)
			.values({
				id,
				orgId: db.orgId,
				databaseId: db.id,
				action: 'basebackup',
				status: 'pending',
				baseBackupType: type,
				createdBy,
				createdAt: now,
			})
			.run();
		return id;
	}

	private requirePitrEnabled(row: DatabaseRow): typeof databasePitr.$inferSelect {
		const state = this.ctx.db.select().from(databasePitr).where(eq(databasePitr.databaseId, row.id)).get();
		if (!state?.enabled)
			throw new ConflictError(`PITR is not enabled for "${row.name}". Enable it before using base backups or restores.`);
		return state;
	}

	private toBackupView(
		row: typeof databaseBackups.$inferSelect,
		databaseName: string,
		engine: DatabaseRow['engine'],
	): DatabaseBackupView {
		return {
			id: row.id,
			databaseId: row.databaseId,
			databaseName,
			kind: row.kind,
			status: row.status,
			format: databaseBackupFormat(engine) ?? 'pg_dump-custom',
			sizeBytes: row.sizeBytes,
			sha256: row.sha256,
			objectKey: row.objectKey,
			pinned: row.pinned,
			error: row.error,
			verifiedAt: row.verifiedAt ? new Date(row.verifiedAt).toISOString() : null,
			restoredDatabaseId: row.restoredDatabaseId,
			startedAt: new Date(row.startedAt ?? row.createdAt).toISOString(),
			finishedAt: row.finishedAt ? new Date(row.finishedAt).toISOString() : null,
			expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
			target: this.ctx.backupTargets.describeRecorded(row),
		};
	}

	// ---------------------------------------------------------------- attachments

	attachments(principal: Principal, project: ProjectRow): DatabaseAttachmentView[] {
		this.ctx.iam.require(principal, 'database:read', { type: 'project', id: project.id });
		return this.attachmentsForProject(project.id);
	}

	attach(
		principal: Principal,
		project: ProjectRow,
		raw: DatabaseAttach,
	): { attachment: DatabaseAttachmentView; warning: string | null } {
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		const input = databaseAttachSchema.parse(raw);
		if (project.runtime === 'static')
			throw new ValidationError(
				`Project "${project.slug}" is static; only process or container projects can use a database.`,
			);
		const row = this.requireRow(principal, input.database);
		this.requireDatabasePermission(principal, 'database:update', row);
		this.ctx.moves.assertNotMoving(row);
		// A project already stopped for another database's move cannot pick up a new pin mid-move.
		if (this.ctx.moves.quiescedProjectIds().has(project.id))
			throw new ConflictError(`"${project.slug}" is stopped while a database it uses moves. Wait for that to finish.`);
		const envPrefix = input.envPrefix ?? databaseEngineRegistry[row.engine].defaultEnvPrefix;
		const current = this.attachmentsForProject(project.id);
		if (current.some((item) => item.databaseId === row.id))
			throw new ConflictError(`Database "${row.name}" is already attached to "${project.slug}".`);
		if (current.some((item) => item.envPrefix === envPrefix))
			throw new ConflictError(
				`"${project.slug}" already uses the env prefix ${envPrefix}. Pick another, e.g. ${envPrefix}_2.`,
			);
		const others = new Set(current.map((item) => this.rowById(item.databaseId)?.nodeId).filter(Boolean));
		if (others.size > 0 && !others.has(row.nodeId))
			throw new ValidationError(
				`"${project.slug}" already uses a database on another node. Attached databases must share a node (D56).`,
			);
		const storageNode = this.ctx.storage.requiredNode(project.id);
		if (!this.crossNodeAllowed(project) && storageNode && storageNode !== row.nodeId)
			throw new ValidationError(
				`"${project.slug}" uses private storage on another node. Databases and private storage must share a node (D56).`,
			);
		const placementProblem = this.placementConflict(project, row.nodeId);
		if (placementProblem) throw new ValidationError(placementProblem);
		const credential = input.credential ? this.attachableCredential(row, input.credential) : null;

		this.insertAttachment(principal, row.id, project, envPrefix, credential?.id);
		// Running copies get the endpoint now rather than on the next deploy (a container on another
		// node would otherwise have no URL until then).
		this.ctx.endpoints.attached(project.id);
		this.ctx.audit.record({
			principal,
			action: 'database.attach',
			resource: 'database',
			resourceId: row.id,
			args: {
				name: row.name,
				project: project.slug,
				envPrefix,
				...(credential ? { credentialId: credential.id, role: credential.role } : {}),
			},
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);

		const workloadNode = this.ctx.db
			.select({ nodeId: workloads.nodeId })
			.from(workloads)
			.where(eq(workloads.projectId, project.id))
			.get()?.nodeId;
		const warning =
			workloadNode && workloadNode !== row.nodeId
				? this.crossNodeAllowed(project)
					? null
					: `"${project.slug}" currently runs on another node. Redeploy it to move it next to "${row.name}"; until then it gets no ${envPrefix}_URL.`
				: workloadNode
					? null
					: `"${project.slug}" has no running workload yet. Its next deploy is placed next to "${row.name}".`;
		const attachment = this.attachmentsForProject(project.id).find((item) => item.databaseId === row.id)!;
		return { attachment, warning };
	}

	detach(principal: Principal, project: ProjectRow, name: string): void {
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		const row = this.requireRow(principal, name, { includeDeleted: true });
		this.requireDatabasePermission(principal, 'database:update', row);
		const result = this.ctx.sqlite.run('DELETE FROM database_attachments WHERE database_id = ? AND project_id = ?', [
			row.id,
			project.id,
		]);
		if (result.changes === 0) throw new NotFoundError(`Attachment of "${name}" to "${project.slug}"`);
		this.ctx.audit.record({
			principal,
			action: 'database.detach',
			resource: 'database',
			resourceId: row.id,
			args: { name, project: project.slug },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
	}

	/**
	 * The node every database attached to this project lives on, or null with no attachments.
	 * WorkloadService pins the project's placement to it at deploy time (D56).
	 */
	requiredNode(projectId: string): string | null {
		const rows = this.liveAttachmentRows(projectId);
		const nodeIds = [...new Set(rows.map(({ db }) => db.nodeId))];
		if (nodeIds.length > 1)
			throw new ValidationError('Attached databases live on different nodes; detach one so they share a node.');
		return nodeIds[0] ?? null;
	}

	/** Whether the project has an attached database on a node other than this one. */
	attachedElsewhere(projectId: string, nodeId: string): boolean {
		return this.liveAttachmentRows(projectId).some(({ db }) => db.nodeId !== nodeId);
	}

	/** Problem message when a project's explicit placement can't reach a database on `nodeId`. */
	placementConflict(project: ProjectRow, nodeId: string): string | null {
		if (this.crossNodeAllowed(project)) return null;
		if (project.placement === 'auto' || project.placement === nodeId) return null;
		if (project.placement === 'edge' && this.ctx.workloads.edgeNode() === nodeId) return null;
		const node = this.ctx.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, nodeId)).get();
		return `"${project.slug}" is placed on "${project.placement}" but the database runs on "${node?.name ?? nodeId}". Set the project's placement to "auto" or that node; databases are reachable on their own node only (D56).`;
	}

	/**
	 * Env vars one consumer workload receives, resolved for its node and runtime. Without the
	 * endpoint gateway a database on another node is skipped (the next deploy moves the app next to
	 * it); with it, every attachment has a stable endpoint, so host and port never change on a
	 * promotion (G10) and a remote pooler is reachable (G11).
	 */
	consumerEnv(projectId: string, nodeId: string | null, runtime: WorkloadRuntime): Record<string, string> {
		const env: Record<string, string> = {};
		for (const item of this.resolveForConsumer(projectId, nodeId, runtime)) {
			const pass = this.ctx.secrets.open(item.row.orgId, item.secretSealed);
			const tls = this.tlsState(item.row);
			const info = databaseEngineRegistry[item.row.engine];
			const direct = databaseConnectionUrl({
				scheme: item.scheme,
				user: item.user,
				pass,
				host: item.host,
				port: item.port,
				database: item.databaseName,
				sslmode: tls.mode,
				query: info.urlQuery,
			});
			env[`${item.prefix}_URL`] = direct;
			if (item.row.engine === 'mongodb') env[`${item.prefix}_URI`] = direct;
			env[`${item.prefix}_HOST`] = item.host;
			env[`${item.prefix}_PORT`] = String(item.port);
			env[`${item.prefix}_USER`] = item.user;
			env[`${item.prefix}_PASSWORD`] = pass;
			env[`${item.prefix}_NAME`] = item.databaseName;
			// `sslmode` is a Postgres setting; other engines would only get a misleading value.
			if (info.capabilities.tls) env[`${item.prefix}_SSL_MODE`] = tls.mode;
			// Container env files cannot carry a multi-line PEM; those apps use sslmode=require or
			// fetch the public CA from the credentials endpoint. Process env files escape newlines.
			if (tls.enabled && tls.caPem && runtime === 'process') env[`${item.prefix}_CA_CERT`] = tls.caPem;
			if (item.poolerPort !== null && item.poolHost !== null) {
				env[`${item.prefix}_POOL_URL`] = databaseConnectionUrl({
					scheme: item.scheme,
					user: item.user,
					pass,
					host: item.poolHost,
					port: item.poolerPort,
					database: item.databaseName,
					sslmode: tls.mode,
				});
				env[`${item.prefix}_POOL_HOST`] = item.poolHost;
				env[`${item.prefix}_POOL_PORT`] = String(item.poolerPort);
			}
			// Read replicas (C7): same-node replicas directly, or with the gateway a stable read port
			// that follows the replicas without changing the app's environment (H24).
			if (item.gateway) {
				// Only an attachment whose own deploy asked for it: the row is shared by every app on
				// the node attached to this database.
				const read = item.readEndpoint ? this.endpointRow(nodeId!, item.row.id, 'read') : null;
				if (read) {
					const host = runtime === 'container' ? databaseAlias(item.row.id) : '127.0.0.1';
					const url = databaseConnectionUrl({
						scheme: item.scheme,
						user: item.user,
						pass,
						host,
						port: read.localPort,
						database: item.databaseName,
						sslmode: tls.mode,
						query: info.urlQuery,
					});
					env[`${item.prefix}_READ_URL`] = url;
					// One stable port fans out over every readable replica, so there is one URL.
					env[`${item.prefix}_READ_URLS`] = url;
					env[`${item.prefix}_READ_HOST`] = host;
					env[`${item.prefix}_READ_PORT`] = String(read.localPort);
				}
			} else {
				const reads = this.ctx.databaseReplicas.readTargets(item.row, nodeId!, runtime);
				if (reads.length > 0) {
					const urls = reads.map((target) =>
						databaseConnectionUrl({
							scheme: item.scheme,
							user: item.user,
							pass,
							host: target.host,
							port: target.port,
							database: item.databaseName,
							sslmode: tls.mode,
							query: info.urlQuery,
						}),
					);
					env[`${item.prefix}_READ_URL`] = urls[0]!;
					env[`${item.prefix}_READ_URLS`] = urls.join(',');
					env[`${item.prefix}_READ_HOST`] = reads[0]!.host;
					env[`${item.prefix}_READ_PORT`] = String(reads[0]!.port);
				}
			}
		}
		return env;
	}

	/**
	 * Stable fingerprint of a consumer's attachments (no secret values), folded into its activation
	 * version so attach/detach re-activates the app. Empty string when nothing applies.
	 *
	 * The password the app connects with is part of it as a hash of its sealed value (D86): once a
	 * rotation is confirmed and the live secret swaps, the version changes and the node restarts the
	 * app with the new password. An owner attachment adds it only after its first owner rotation,
	 * so upgrading Yoal never restarts apps whose password has not changed.
	 */
	consumerVersion(projectId: string, nodeId: string | null, runtime: WorkloadRuntime): string {
		const tls = this.tlsEnabled();
		const items = this.resolveForConsumer(projectId, nodeId, runtime).map((item) => ({
			id: item.databaseId,
			prefix: item.prefix,
			host: item.host,
			port: item.port,
			poolerPort: item.poolerPort,
			tls,
			// A replica starting or stopping to serve reads changes `<P>_READ_*` (C7). Under the
			// endpoint gateway the read URL is a stable local port, so a promotion, a replica coming
			// or going, or a failover changes nothing here and restarts no app (G10).
			...(!item.gateway
				? (() => {
						const reads = this.ctx.databaseReplicas.readTargets(item.row, nodeId!, runtime);
						return reads.length > 0 ? { reads: reads.map((target) => `${target.replicaId}@${target.host}:${target.port}`) } : {};
					})()
				: item.readEndpoint && this.endpointRow(nodeId!, item.row.id, 'read')
					? { reads: true }
					: {}),
			...(item.credential
				? { credential: item.credential.id, secret: sha256Hex(item.secretSealed) }
				: this.ownerRotated(item.databaseId)
					? { secret: sha256Hex(item.secretSealed) }
					: {}),
		}));
		return items.length === 0 ? '' : sha256Hex(JSON.stringify(items));
	}

	/** True once an owner rotation has been confirmed for this database. */
	private ownerRotated(databaseId: string): boolean {
		return (
			this.ctx.db
				.select({ id: databaseRotations.id })
				.from(databaseRotations)
				.where(
					and(
						eq(databaseRotations.databaseId, databaseId),
						eq(databaseRotations.role, 'owner'),
						eq(databaseRotations.status, 'ok'),
					),
				)
				.get() !== undefined
		);
	}

	// ---------------------------------------------------------------- node protocol

	/** Live databases placed on a node, as container workloads with the database profile. */
	desiredForNode(nodeId: string): WorkloadDesired[] {
		// A primary fenced for a replica promotion must stop on its node (docs/CLUSTERING.md §9.3).
		const fenced = this.ctx.databaseReplicas.fencedDatabaseIds();
		return this.ctx.db
			.select()
			.from(databases)
			.where(and(eq(databases.nodeId, nodeId), isNull(databases.deletedAt)))
			.all()
			.filter((row) => !fenced.has(row.id))
			.map((row) => {
				const capabilities = databaseCapabilities(row.engine);
				const env = databaseContainerEnv(row);
				const pitr = this.activePitr(row);
				const repoShare = this.pitrRepoShare(pitr, nodeId);
				const rewind = this.pitrRewindForNode(nodeId);
				// HA-PLAN W10: a new database must have data checksums so pg_rewind can adopt it.
				// Only new clusters run initdb, so an existing database keeps its files.
				if (rewind && row.engine === 'postgres') env.POSTGRES_INITDB_ARGS = '--data-checksums';
				const tls = capabilities.tls && this.tlsEnabled();
				const isolated = featureEnabled(this.ctx.config, 'ORG_NETWORKS');
				return {
					id: row.id,
					projectId: row.id,
					projectSlug: row.name,
					deploymentId: row.id,
					...(isolated ? { orgId: row.orgId, networkName: orgNetworkName(row.orgId) } : {}),
					runtime: 'container' as const,
					// Desired, not observed: a database on this list must run. Echoing a reported
					// `stopped` back would make the agent remove the unit and never start it again.
					status: 'running' as const,
					release: null,
					// WAL archiving needs pgBackRest inside the Postgres container (docs/PITR.md).
					image: pitr ? postgresPitrImage(row.version) : databaseImage(row.engine, row.version, row.variant),
					upstream: `127.0.0.1:${row.hostPort}`,
					memoryMb: row.memoryMb,
					cpus: row.cpus,
					port: row.hostPort,
					healthPath: '/',
					socketActivation: false,
					activationVersion: databaseActivationVersion(row, env, pitr?.stanza ?? null, tls, rewind && row.engine === 'postgres', repoShare),
					env,
					secrets: [],
					dataSizeMb: null,
					...(row.diskId ? { volumeId: row.diskId } : {}),
					database: {
						engine: row.engine,
						version: row.version,
						// Only non-standard variants are sent, so older helpers keep every other database.
						...(row.variant !== 'standard' ? { variant: row.variant } : {}),
						...(pitr
							? {
									pitr: {
										stanza: pitr.stanza,
										archiveTimeoutSeconds: PITR_ARCHIVE_TIMEOUT_SECONDS,
										...(repoShare ? { repoShare } : {}),
									},
								}
							: {}),
						...(rewind && row.engine === 'postgres' ? { pgRewind: true } : {}),
						...(tls ? { tls: true } : {}),
					},
					...(capabilities.pooler && row.poolerEnabled && row.poolerPort ? { pooler: { port: row.poolerPort } } : {}),
				};
			});
	}

	/** Trashed databases whose purge is due on this node (D59). */
	purgesForNode(nodeId: string): string[] {
		return this.ctx.db
			.select({ id: databases.id })
			.from(databases)
			.where(and(eq(databases.nodeId, nodeId), isNotNull(databases.deletedAt), isNotNull(databases.purgeRequestedAt)))
			.all()
			.map((row) => row.id);
	}

	isDatabaseId(id: string): boolean {
		return id.startsWith('db_');
	}

	activation(nodeId: string, id: string): WorkloadActivation {
		const row = this.ctx.db.select().from(databases).where(eq(databases.id, id)).get();
		if (!row || row.deletedAt) throw new NotFoundError('Database');
		if (row.nodeId !== nodeId) throw new CoreError('forbidden', 'This database is placed on another node.', 403);
		const user = databaseIdentifier(row.name);
		const ownerPassword = this.ctx.secrets.open(row.orgId, row.ownerSecret);
		const info = databaseEngineRegistry[row.engine];
		const env = databaseContainerEnv(row);
		const pitr = this.activePitr(row);
		// Exactly as `workloadsForNode` renders it, or the agent refuses the activation as stale:
		// PITR_REWIND adds the checksum initdb flag and `pgRewind` to the desired version.
		const rewind = this.pitrRewindForNode(nodeId) && row.engine === 'postgres';
		if (rewind) env.POSTGRES_INITDB_ARGS = '--data-checksums';
		return {
			workloadId: row.id,
			activationVersion: databaseActivationVersion(
				row,
				env,
				pitr?.stanza ?? null,
				info.capabilities.tls && this.tlsEnabled(),
				rewind,
				this.pitrRepoShare(pitr, nodeId),
			),
			// Valkey/Redis also get the studio principal's password for their generated ACL (track G).
			env: { [info.containerEnv.password]: ownerPassword, ...this.ctx.databaseStudio.principals.workloadEnv(row) },
			files: {},
			// The monitor role and extensions are Postgres-only (D57, D84). Other engines get no
			// `monitor`: the agent samples them with the owner credentials above (D524), and an older
			// agent would try to bootstrap a Postgres role and report the database down.
			...(info.capabilities.monitorRole
				? {
						databaseSetup: { extensions: parseJson<string[]>(row.extensionsJson, []) },
						monitor: {
							databaseName: user,
							ownerUser: user,
							ownerPassword,
							monitorUser: DATABASE_MONITOR_USER,
							monitorPassword: this.ctx.secrets.open(row.orgId, row.monitorSecret),
							port: row.hostPort,
						},
					}
				: {}),
		};
	}

	applyHeartbeat(nodeId: string, reports: Array<{ id: string; status: WorkloadStatus; restarts: number }>): void {
		for (const report of reports) {
			if (!this.isDatabaseId(report.id)) continue;
			const row = this.rowById(report.id);
			if (!row || row.nodeId !== nodeId || row.deletedAt) continue;
			const status: DatabaseStatus = report.status === 'running' && report.restarts >= 5 ? 'failed' : report.status;
			if (status === row.status) {
				if (status === 'running' && row.message === 'Restart requested.')
					this.ctx.db
						.update(databases)
						.set({ message: null, updatedAt: this.ctx.now() })
						.where(eq(databases.id, row.id))
						.run();
				continue;
			}
			// A PITR restore target runs as an empty database until the restore replaces its data:
			// its status belongs to the restore result, not to this heartbeat (docs/PITR.md).
			if (this.pitrRestoreHolds(row.id)) continue;
			this.ctx.db
				.update(databases)
				.set({
					status,
					message: report.restarts >= 5 ? `Restart loop (${report.restarts} restarts)` : null,
					updatedAt: this.ctx.now(),
				})
				.where(eq(databases.id, row.id))
				.run();
		}
	}

	/**
	 * True while the newest PITR restore into this database is unfinished, or after it failed (the
	 * node may have started an empty cluster in its place). A successful restore releases it.
	 */
	private pitrRestoreHolds(databaseId: string): boolean {
		const latest = this.ctx.db
			.select({ status: databasePitrTasks.status })
			.from(databasePitrTasks)
			.where(and(eq(databasePitrTasks.targetDatabaseId, databaseId), eq(databasePitrTasks.action, 'restore')))
			.orderBy(desc(databasePitrTasks.createdAt))
			.limit(1)
			.get();
		return latest !== undefined && latest.status !== 'ok';
	}

	/** The node deleted these data dirs; drop the rows (D59). */
	applyPurged(nodeId: string, ids: string[]): void {
		for (const id of ids) {
			const row = this.rowById(id);
			if (!row || row.nodeId !== nodeId || !row.deletedAt || !row.purgeRequestedAt) continue;
			const backups = this.ctx.db.select().from(databaseBackups).where(eq(databaseBackups.databaseId, id)).all();
			for (const backup of backups) {
				const recorded = this.ctx.backupTargets.openRecorded(backup);
				if (recorded.available && !recorded.writeOnly)
					void recorded.store.delete(backup.objectKey).catch(() => undefined);
			}
			this.ctx.sqlite.transaction(() => {
				this.ctx.db.delete(databaseAttachments).where(eq(databaseAttachments.databaseId, id)).run();
				this.ctx.db.delete(databaseRotations).where(eq(databaseRotations.databaseId, id)).run();
				this.ctx.db.delete(databaseBackups).where(eq(databaseBackups.databaseId, id)).run();
				this.ctx.db.delete(studioSavedQueries).where(eq(studioSavedQueries.databaseId, id)).run();
				this.ctx.db.delete(databases).where(eq(databases.id, id)).run();
			})();
			// Its replicas have nothing left to follow; their nodes purge them next (C7).
			this.ctx.databaseReplicas.onDatabasePurged(id);
			this.ctx.audit.record({
				orgId: row.orgId,
				action: 'database.purged',
				resource: 'database',
				resourceId: id,
				args: { name: row.name, nodeId },
				result: 'ok',
			});
		}
		if (ids.length > 0) this.ctx.projects.bump();
	}

	/**
	 * Telemetry from a node (D57). Samples for databases not placed on that node are dropped, the
	 * latest size and table snapshot go to SQLite, and the time series goes to ClickHouse.
	 */
	async ingestTelemetry(
		nodeId: string,
		buckets: DatabaseMetricBucket[],
		snapshots: DatabaseSnapshot[],
	): Promise<{ stored: number }> {
		const owned = new Set(
			this.ctx.db
				.select({ id: databases.id })
				.from(databases)
				.where(eq(databases.nodeId, nodeId))
				.all()
				.map((row) => row.id),
		);
		const accepted = buckets.filter((bucket) => owned.has(bucket.databaseId));
		const latest = new Map<string, DatabaseMetricBucket>();
		for (const bucket of accepted) {
			const previous = latest.get(bucket.databaseId);
			if (!previous || previous.bucket < bucket.bucket) latest.set(bucket.databaseId, bucket);
		}
		for (const [id, bucket] of latest) {
			if (!bucket.up) continue;
			this.ctx.db.update(databases).set({ sizeBytes: bucket.sizeBytes }).where(eq(databases.id, id)).run();
		}
		for (const snapshot of snapshots) {
			if (!owned.has(snapshot.databaseId)) continue;
			const at = Date.parse(snapshot.at);
			const statsAt = Number.isFinite(at) ? at : this.ctx.now();
			this.ctx.db
				.update(databases)
				.set({
					statsJson: JSON.stringify(snapshot.tables),
					statsAt,
					...(snapshot.slowQueries
						? { slowQueriesJson: JSON.stringify(snapshot.slowQueries), slowQueriesAt: statsAt }
						: {}),
				})
				.where(eq(databases.id, snapshot.databaseId))
				.run();
		}
		if (accepted.length === 0 || !this.ctx.telemetry) return { stored: 0 };
		const result = await this.ctx.telemetry.ingestDatabaseMetrics(accepted);
		return { stored: result.inserted };
	}

	async metrics(
		principal: Principal,
		name: string,
		input: { from: string | number | Date; to: string | number | Date; interval?: '1m' | '1h' },
	): Promise<DatabaseMetricPoint[]> {
		const row = this.requireRow(principal, name, { includeDeleted: true });
		this.requireDatabasePermission(principal, 'database:read', row);
		if (!this.ctx.telemetry) return [];
		return this.ctx.telemetry.queryDatabaseMetrics({
			databaseId: row.id,
			from: input.from,
			to: input.to,
			interval: input.interval ?? '1m',
		});
	}

	/** Databases near their limits, for the maintenance alert pass. */
	alertCandidates(threshold = 0.85): Array<{ row: DatabaseRow; kind: 'storage'; ratio: number }> {
		return this.ctx.db
			.select()
			.from(databases)
			.where(and(isNull(databases.deletedAt), isNotNull(databases.sizeBytes)))
			.all()
			.flatMap((row) => {
				const ratio = (row.sizeBytes ?? 0) / (row.storageMb * 1024 * 1024);
				return ratio >= threshold ? [{ row, kind: 'storage' as const, ratio }] : [];
			});
	}

	/** Memory reserved by live databases per node (D42 admission). */
	reservedByNode(): Map<string, number> {
		const rows = this.ctx.sqlite
			.query<{ nodeId: string; total: number | null }, [string, string, string]>(
				`SELECT node_id AS nodeId, SUM(memory_mb) AS total FROM databases
				 WHERE deleted_at IS NULL AND status IN (?, ?, ?) GROUP BY node_id`,
			)
			.all(...(ACTIVE as [string, string, string]));
		const reserved = new Map(rows.map((row) => [row.nodeId, row.total ?? 0]));
		// A read replica reserves its database's memory on its own node (C7).
		for (const [nodeId, total] of this.ctx.databaseReplicas.reservedByNode())
			reserved.set(nodeId, (reserved.get(nodeId) ?? 0) + total);
		return reserved;
	}

	countByNode(): Map<string, number> {
		const rows = this.ctx.sqlite
			.query<{ nodeId: string; n: number }, []>(
				'SELECT node_id AS nodeId, COUNT(*) AS n FROM databases WHERE deleted_at IS NULL GROUP BY node_id',
			)
			.all();
		return new Map(rows.map((row) => [row.nodeId, row.n]));
	}

	// ---------------------------------------------------------------- internals

	private rowById(id: string): DatabaseRow | undefined {
		return this.ctx.db.select().from(databases).where(eq(databases.id, id)).get();
	}

	/**
	 * The MCP half of `requireCredentialReveal` (D58): agents never get a root secret, even with the
	 * permission. The permission itself is checked against the database resource by the caller.
	 */
	private assertCredentialRevealAllowed(principal: Principal): void {
		if (principal.kind !== 'mcp') return;
		throw new CoreError(
			'forbidden',
			'Credentials are never returned over MCP. Read them in the dashboard or with the CLI (`yoal … credentials`).',
			403,
		);
	}

	/** Refuse a feature the database's engine does not support (docs/DATABASES.md §17). */
	private requireCapability(row: DatabaseRow, capability: keyof DatabaseEngineCapabilities, feature: string): void {
		if (databaseCapabilities(row.engine)[capability]) return;
		const label = databaseEngineRegistry[row.engine]?.label ?? row.engine;
		throw new ValidationError(`${feature} is not available for ${label} databases.`);
	}

	/** TLS is a control-plane feature flag; the node only renders it when desired state asks. */
	private tlsEnabled(): boolean {
		return featureEnabled(this.ctx.config, 'DB_TLS');
	}

	private tlsState(row: DatabaseRow): {
		enabled: boolean;
		mode: DatabaseSslMode;
		caPem: string | null;
		error: string | null;
	} {
		if (!this.tlsEnabled() || !databaseCapabilities(row.engine).tls)
			return { enabled: false, mode: 'disable', caPem: null, error: null };
		const report = this.tlsReports.get(row.id);
		// A generation failure means the node started Postgres without TLS; report that honestly
		// rather than handing out an sslmode=require URL that cannot work.
		if (report?.error)
			return { enabled: false, mode: 'disable', caPem: null, error: report.error };
		return {
			enabled: true,
			mode: 'require',
			caPem: report?.caPem ?? null,
			error: null,
		};
	}

	/**
	 * Record the node's certificate state from a heartbeat. The private key never leaves the
	 * node; only the public CA PEM is kept in memory for the credentials response.
	 */
	applyTlsReport(
		nodeId: string,
		reports: Array<{ id: string; enabled: boolean; caPem?: string | null; error?: string | null }>,
	): void {
		let changed = false;
		for (const report of reports) {
			const row = this.rowById(report.id);
			if (!row || row.nodeId !== nodeId || row.deletedAt) continue;
			const previous = this.tlsReports.get(report.id);
			if (report.enabled) {
				const caPem = report.caPem ?? null;
				if (previous?.caPem !== caPem || previous?.error !== null) {
					this.tlsReports.set(report.id, { caPem, error: null });
					changed = true;
				}
			} else if (report.error) {
				if (previous?.error !== report.error || previous?.caPem !== null) {
					this.tlsReports.set(report.id, { caPem: null, error: report.error });
					changed = true;
				}
			} else if (this.tlsReports.delete(report.id)) {
				changed = true;
			}
		}
		if (changed) this.ctx.projects.bump();
	}

	/** Admission for a database growing to (or coming back with) `memoryMb` on its node. */
	private admit(row: DatabaseRow, memoryMb: number): void {
		const capacity = this.ctx.workloads.capacityInternal().find((item) => item.nodeId === row.nodeId);
		if (!capacity) throw new ValidationError('The database node is no longer registered.');
		const counted = !row.deletedAt && ACTIVE.includes(row.status) ? row.memoryMb : 0;
		const free = capacity.freeMemoryMb + counted;
		if (free < memoryMb)
			throw new ValidationError(
				`Node "${capacity.name}" only has ${free} MB of workload budget free, but this database needs ${memoryMb} MB.`,
			);
	}

	/** Free host port on a node; ports a database move may roll back to stay reserved (D97). */
	allocatePort(nodeId: string): number {
		const used = new Set([
			...this.ctx.db
				.select({ port: databases.hostPort })
				.from(databases)
				.where(eq(databases.nodeId, nodeId))
				.all()
				.map((row) => row.port),
			...this.ctx.moves.reservedPorts(nodeId).host,
			// Read replicas publish from the same range on their node (C7).
			...this.ctx.databaseReplicas.hostPortsOnNode(nodeId),
		]);
		for (let port = DATABASE_PORT_MIN; port <= DATABASE_PORT_MAX; port++) if (!used.has(port)) return port;
		throw new ValidationError('This node has no free database ports left.');
	}

	allocatePoolerPort(nodeId: string): number {
		const used = new Set([
			...this.ctx.db
				.select({ port: databases.poolerPort })
				.from(databases)
				.where(and(eq(databases.nodeId, nodeId), isNotNull(databases.poolerPort)))
				.all()
				.flatMap((row) => (row.port === null ? [] : [row.port])),
			...this.ctx.moves.reservedPorts(nodeId).pooler,
		]);
		for (let port = DATABASE_POOLER_PORT_MIN; port <= DATABASE_POOLER_PORT_MAX; port++)
			if (!used.has(port)) return port;
		throw new ValidationError('This node has no free database pooler ports left.');
	}

	private insertAttachment(
		principal: Principal,
		databaseId: string,
		project: ProjectRow,
		envPrefix: string,
		credentialId?: string,
	): void {
		const credential = credentialId ? { id: credentialId } : this.ensureBuiltInCredential(databaseId, 'owner');
		this.ctx.db
			.insert(databaseAttachments)
			.values({
				id: newId('dba_'),
				orgId: project.orgId,
				databaseId,
				projectId: project.id,
				envPrefix,
				credentialId: credential?.id ?? null,
				createdBy: principal.userId,
				createdAt: this.ctx.now(),
			})
			.run();
	}

	private insertBuiltInCredentials(
		principal: Principal,
		databaseId: string,
		name: string,
		ownerSecret: string,
		monitorSecret: string,
		withMonitor: boolean,
	): void {
		const now = this.ctx.now();
		const username = databaseIdentifier(name);
		const rows = [
				{
					id: newId('dbc_'),
					orgId: principal.orgId,
					databaseId,
					role: 'owner',
					username,
					secretSealed: ownerSecret,
					purpose: 'Database owner (built in)',
					status: 'ready',
					createdBy: principal.userId,
					createdAt: now,
					updatedAt: now,
				},
				{
					id: newId('dbc_'),
					orgId: principal.orgId,
					databaseId,
					role: 'monitor',
					username: DATABASE_MONITOR_USER,
					secretSealed: monitorSecret,
					purpose: 'Stats sampler (built in)',
					status: 'ready',
					createdBy: principal.userId,
					createdAt: now,
					updatedAt: now,
				},
			] as const;
		// Only Postgres has a monitor role (D57); other engines are sampled as the owner (D524).
		this.ctx.db
			.insert(databaseCredentials)
			.values(withMonitor ? [...rows] : [rows[0]])
			.run();
	}

	/** Old databases predate credential rows; materialise the built-in row on first use. */
	private ensureBuiltInCredential(
		databaseId: string,
		role: 'owner' | 'monitor',
	): typeof databaseCredentials.$inferSelect | undefined {
		const existing = this.ctx.db
			.select()
			.from(databaseCredentials)
			.where(and(eq(databaseCredentials.databaseId, databaseId), eq(databaseCredentials.role, role)))
			.get();
		if (existing) return existing;
		const db = this.ctx.db.select().from(databases).where(eq(databases.id, databaseId)).get();
		if (!db) return undefined;
		const row = {
			id: newId('dbc_'),
			orgId: db.orgId,
			databaseId,
			role,
			username: role === 'owner' ? databaseIdentifier(db.name) : DATABASE_MONITOR_USER,
			secretSealed: role === 'owner' ? db.ownerSecret : db.monitorSecret,
			pendingSecretSealed: null,
			purpose: role === 'owner' ? 'Database owner (built in)' : 'Stats sampler (built in)',
			status: 'ready' as const,
			lastUsedAt: null,
			expiresAt: null,
			revokedAt: null,
			createdBy: db.createdBy,
			createdAt: db.createdAt,
			updatedAt: this.ctx.now(),
		};
		this.ctx.db.insert(databaseCredentials).values(row).run();
		return row;
	}

	private attachmentsOf(databaseId: string): DatabaseAttachmentView[] {
		return this.attachmentViews(eq(databaseAttachments.databaseId, databaseId));
	}

	private attachmentsForProject(projectId: string): DatabaseAttachmentView[] {
		return this.attachmentViews(eq(databaseAttachments.projectId, projectId));
	}

	private attachmentViews(filter: ReturnType<typeof eq>): DatabaseAttachmentView[] {
		return this.ctx.db
			.select({ attachment: databaseAttachments, db: databases, project: projects, credential: databaseCredentials })
			.from(databaseAttachments)
			.innerJoin(databases, eq(databases.id, databaseAttachments.databaseId))
			.innerJoin(projects, eq(projects.id, databaseAttachments.projectId))
			.leftJoin(databaseCredentials, eq(databaseCredentials.id, databaseAttachments.credentialId))
			.where(and(filter, isNull(projects.deletedAt)))
			.all()
			.map(({ attachment, db, project, credential }) => {
				const named = namedCredential(credential);
				return {
					databaseId: db.id,
					databaseName: db.name,
					projectId: project.id,
					projectSlug: project.slug,
					envPrefix: attachment.envPrefix,
					envNames: databaseEnvNames(attachment.envPrefix, {
						// PgBouncer's userlist carries only the owner, so a named credential gets no pool URL.
						pooler: !named && db.poolerEnabled && db.poolerPort !== null,
						tls: this.tlsEnabled() && databaseCapabilities(db.engine).tls,
						engine: db.engine,
						replicas: this.ctx.databaseReplicas.hasReplicas(db.id),
					}),
					credentialId: named?.id ?? null,
					credentialRole: named?.role ?? null,
					createdAt: new Date(attachment.createdAt).toISOString(),
				};
			})
			.sort((a, b) => a.projectSlug.localeCompare(b.projectSlug) || a.databaseName.localeCompare(b.databaseName));
	}

	private liveAttachmentRows(
		projectId: string,
	): Array<{ db: DatabaseRow; prefix: string; credential: CredentialRow | null; readEndpoint: boolean }> {
		return this.ctx.db
			.select({ attachment: databaseAttachments, db: databases, credential: databaseCredentials })
			.from(databaseAttachments)
			.innerJoin(databases, eq(databases.id, databaseAttachments.databaseId))
			.leftJoin(databaseCredentials, eq(databaseCredentials.id, databaseAttachments.credentialId))
			.where(and(eq(databaseAttachments.projectId, projectId), isNull(databases.deletedAt)))
			.all()
			.map(({ attachment, db, credential }) => ({
				db,
				prefix: attachment.envPrefix,
				credential: namedCredential(credential),
				readEndpoint: attachment.readEndpoint,
			}))
			.sort((a, b) => a.prefix.localeCompare(b.prefix));
	}

	/**
	 * Connection values for a Kubernetes attachment Secret (docs/KUBERNETES.md K12). Pods reach the
	 * database through the machine's org network alias, like a container app on the same node.
	 */
	connectionValuesForCluster(databaseId: string): Record<string, string> | null {
		const db = this.ctx.db.select().from(databases).where(eq(databases.id, databaseId)).get();
		if (!db || db.deletedAt) return null;
		const info = databaseEngineRegistry[db.engine];
		const pass = this.ctx.secrets.open(db.orgId, db.ownerSecret);
		const user = databaseIdentifier(db.name);
		const host = databaseAlias(db.id);
		const name = databaseUrlDatabase(db.engine, databaseIdentifier(db.name));
		const tls = this.tlsState(db);
		const url = databaseConnectionUrl({
			scheme: info.scheme,
			user,
			pass,
			host,
			port: info.containerPort,
			database: name,
			sslmode: tls.mode,
			query: info.urlQuery,
		});
		return {
			URL: url,
			HOST: host,
			PORT: String(info.containerPort),
			USER: user,
			PASSWORD: pass,
			NAME: name,
			...(info.capabilities.tls ? { SSL_MODE: tls.mode } : {}),
			...(tls.enabled && tls.caPem ? { CA_CERT: tls.caPem } : {}),
		};
	}

	private resolveForConsumer(projectId: string, nodeId: string | null, runtime: WorkloadRuntime): ResolvedAttachment[] {
		if (!nodeId) return [];
		// Per project: only an app whose own deploy, attach or migration chose the gateway uses it,
		// so the flag or a neighbour never moves it (HA-PLAN §9).
		const container = runtime === 'container';
		const containerGateway = container ? this.ctx.endpoints.containerGateway(projectId, nodeId) : null;
		const processGateway = !container && this.ctx.endpoints.projectGateway(projectId, nodeId);
		return this.liveAttachmentRows(projectId).flatMap(({ db, prefix, credential, readEndpoint }): ResolvedAttachment[] => {
			const info = databaseEngineRegistry[db.engine];
			// A named credential keeps its last confirmed secret while a rotation is in flight; one
			// that never got a secret (or was revoked underneath) yields no env rather than a bad URL.
			if (credential && (!credential.secretSealed || credential.status === 'revoked')) return [];
			const user = credential ? credential.username : databaseIdentifier(db.name);
			const sameNode = db.nodeId === nodeId;
			const gateway = containerGateway ? gatewayRoute(containerGateway, sameNode) : processGateway;
			const primary = this.endpointRow(nodeId, db.id, 'primary');
			// With the gateway every attachment goes through its endpoint, on its own node too, so a
			// promotion re-points the upstream and leaves host, port and activation untouched (G10).
			if (gateway && primary) {
				const host = container ? databaseAlias(db.id) : '127.0.0.1';
				const pool = !credential && db.poolerEnabled && info.capabilities.pooler ? this.endpointRow(nodeId, db.id, 'pool') : null;
				return [
					{
						databaseId: db.id,
						prefix,
						host,
						port: primary.localPort,
						user,
						databaseName: databaseUrlDatabase(db.engine, databaseIdentifier(db.name)),
						scheme: info.scheme,
						row: db,
						poolerPort: pool?.localPort ?? null,
						poolHost: pool ? host : null,
						gateway: true,
						readEndpoint,
						secretSealed: credential ? credential.secretSealed! : db.ownerSecret,
						credential: credential ? { id: credential.id, role: credential.role } : null,
					},
				];
			}
			// Without the gateway this is C2 exactly: a remote process app uses its endpoint, everything
			// else must share the database's node. A container left on another node (the flag was
			// turned off) must get no URL at all: `127.0.0.1` would point at the container itself.
			if (container && !sameNode) return [];
			if (!sameNode && !primary) return [];
			const pooler = sameNode && !credential && db.poolerEnabled && db.poolerPort !== null && info.capabilities.pooler;
			return [
				{
					databaseId: db.id,
					prefix,
					host: sameNode ? (container ? databaseAlias(db.id) : '127.0.0.1') : '127.0.0.1',
					port: sameNode ? (container ? info.containerPort : db.hostPort) : primary!.localPort,
					user,
					// The database itself is always named after the owner, whoever connects to it.
					databaseName: databaseUrlDatabase(db.engine, databaseIdentifier(db.name)),
					scheme: info.scheme,
					row: db,
					// PgBouncer's userlist carries only the owner, so a named credential connects directly.
					poolerPort: pooler ? (container ? 6_432 : db.poolerPort) : null,
					poolHost: pooler ? (container ? `${databaseAlias(db.id)}-pool` : '127.0.0.1') : null,
					gateway: false,
					readEndpoint: false,
					secretSealed: credential ? credential.secretSealed! : db.ownerSecret,
					credential: credential ? { id: credential.id, role: credential.role } : null,
				},
			];
		});
	}

	/** One of a consumer's endpoint rows for a database and role. */
	private endpointRow(consumerNodeId: string, databaseId: string, role: 'primary' | 'pool' | 'read') {
		return (
			this.ctx.db
				.select({ localPort: serviceEndpoints.localPort, version: serviceEndpoints.version })
				.from(serviceEndpoints)
				.where(
					and(
						eq(serviceEndpoints.consumerNodeId, consumerNodeId),
						eq(serviceEndpoints.serviceKind, 'database'),
						eq(serviceEndpoints.serviceId, databaseId),
						eq(serviceEndpoints.role, role),
					),
				)
				.get() ?? null
		);
	}

	/**
	 * The `db-<id>` names a container app on this node resolves to the endpoint gateway (H24): one per
	 * attached database it reaches that way. The node fills in the address, the gateway of the
	 * container's own network (D522). While every container shares one network the fixed address is
	 * sent beside it, for an agent that does not look addresses up and as the fallback for one that does.
	 */
	containerGatewayHosts(projectId: string, nodeId: string): { gatewayHosts?: string[]; addHosts?: ContainerAddHost[] } {
		const state = this.ctx.endpoints.containerGateway(projectId, nodeId);
		if (state === 'none') return {};
		const attached = new Set(
			this.ctx.db
				.select({ id: databases.id, nodeId: databases.nodeId })
				.from(databaseAttachments)
				.innerJoin(databases, eq(databases.id, databaseAttachments.databaseId))
				.where(and(eq(databaseAttachments.projectId, projectId), isNull(databases.deletedAt)))
				.all()
				.filter((row) => gatewayRoute(state, row.nodeId === nodeId))
				.map((row) => row.id),
		);
		const hosts = new Set<string>();
		for (const row of this.ctx.db
			.select({ serviceId: serviceEndpoints.serviceId })
			.from(serviceEndpoints)
			.where(and(eq(serviceEndpoints.consumerNodeId, nodeId), eq(serviceEndpoints.serviceKind, 'database')))
			.all())
			if (attached.has(row.serviceId)) hosts.add(databaseAlias(row.serviceId));
		if (hosts.size === 0) return {};
		const gatewayHosts = [...hosts].sort().slice(0, 64);
		return {
			gatewayHosts,
			...(featureEnabled(this.ctx.config, 'ORG_NETWORKS')
				? {}
				: { addHosts: gatewayHosts.map((host) => ({ host, address: CONTAINER_GATEWAY_ADDRESS })) }),
		};
	}

	/** A container may reach a database on another node only when the endpoint gateway is on (H24). */
	private crossNodeAllowed(project: ProjectRow): boolean {
		return (
			featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS') &&
			(project.runtime !== 'container' || featureEnabled(this.ctx.config, 'ENDPOINTS_GATEWAY'))
		);
	}

	private publicUrlView(row: DatabaseRow): DatabasePublicUrlView {
		return {
			configured: row.publicUrlSealed !== null,
			updatedAt: row.publicUrlUpdatedAt ? new Date(row.publicUrlUpdatedAt).toISOString() : null,
			updatedBy: row.publicUrlUpdatedBy,
		};
	}

	/** `replicaCount` and the at-a-glance replication health (D256). */
	private replicaSummary(
		databaseId: string,
		replicas?: ReadonlyArray<{ removingAt: number | null; status: DatabaseReplicaStatus; lagSeconds: number | null; lagBytes: number | null }>,
	): Pick<DatabaseView, 'replicaCount' | 'replication'> {
		const live = (replicas ?? this.ctx.databaseReplicas.rowsFor(databaseId)).filter((replica) => !replica.removingAt);
		const readable = live.filter((replica) => databaseReplicaReadable(replica.status));
		const worst = (values: Array<number | null>): number | null => {
			const known = values.filter((value): value is number => value !== null);
			return known.length ? Math.max(...known) : null;
		};
		return {
			replicaCount: live.length,
			replication: {
				readable: readable.length,
				down: live.filter((replica) => replica.status === 'lost' || replica.status === 'failed' || replica.status === 'stopped').length,
				maxLagSeconds: worst(readable.map((replica) => replica.lagSeconds)),
				maxLagBytes: worst(readable.map((replica) => replica.lagBytes)),
			},
		};
	}

	private loadViewBatch(orgId: string, rows: readonly DatabaseRow[]) {
		const dbIds = rows.map((row) => row.id);
		const nodeIds = [...new Set(rows.map((row) => row.nodeId))];
		const nodeNames = new Map<string, string>();
		for (let i = 0; i < nodeIds.length; i += 400) {
			for (const node of this.ctx.db
				.select({ id: nodes.id, name: nodes.name })
				.from(nodes)
				.where(inArray(nodes.id, nodeIds.slice(i, i + 400)))
				.all()) {
				nodeNames.set(node.id, node.name);
			}
		}
		const disksById = this.ctx.disks.summaries(rows.map((row) => row.diskId));
		const replicasByDb = this.ctx.databaseReplicas.rowsForDatabases(dbIds);
		const tlsOn = this.tlsEnabled();
		const attachmentsByDb = new Map<string, DatabaseAttachmentView[]>();
		for (let i = 0; i < dbIds.length; i += 400) {
			for (const { attachment, db, project, credential } of this.ctx.db
				.select({ attachment: databaseAttachments, db: databases, project: projects, credential: databaseCredentials })
				.from(databaseAttachments)
				.innerJoin(databases, eq(databases.id, databaseAttachments.databaseId))
				.innerJoin(projects, eq(projects.id, databaseAttachments.projectId))
				.leftJoin(databaseCredentials, eq(databaseCredentials.id, databaseAttachments.credentialId))
				.where(and(inArray(databaseAttachments.databaseId, dbIds.slice(i, i + 400)), isNull(projects.deletedAt)))
				.all()) {
				const named = namedCredential(credential);
				const hasReplicas = (replicasByDb.get(db.id) ?? []).some((replica) => !replica.removingAt);
				const list = attachmentsByDb.get(db.id) ?? [];
				list.push({
					databaseId: db.id,
					databaseName: db.name,
					projectId: project.id,
					projectSlug: project.slug,
					envPrefix: attachment.envPrefix,
					envNames: databaseEnvNames(attachment.envPrefix, {
						pooler: !named && db.poolerEnabled && db.poolerPort !== null,
						tls: tlsOn && databaseCapabilities(db.engine).tls,
						engine: db.engine,
						replicas: hasReplicas,
					}),
					credentialId: named?.id ?? null,
					credentialRole: named?.role ?? null,
					createdAt: new Date(attachment.createdAt).toISOString(),
				});
				attachmentsByDb.set(db.id, list);
			}
		}
		for (const list of attachmentsByDb.values()) {
			list.sort((a, b) => a.projectSlug.localeCompare(b.projectSlug) || a.databaseName.localeCompare(b.databaseName));
		}
		const backupChoice = this.ctx.backupTargets.choiceResolver(
			orgId,
			'databases',
			rows.map((row) => row.backupTargetId),
		);
		const publicAccessByDb = this.ctx.databasePublicAccess.summaries(rows);
		return { nodeNames, disksById, replicasByDb, attachmentsByDb, backupChoice, publicAccessByDb };
	}

	private toView(
		row: DatabaseRow,
		batch?: {
			nodeNames: Map<string, string>;
			disksById: Map<string, DiskSummary>;
			replicasByDb: Map<string, Array<{ removingAt: number | null; status: DatabaseReplicaStatus; lagSeconds: number | null; lagBytes: number | null }>>;
			attachmentsByDb: Map<string, DatabaseAttachmentView[]>;
			backupChoice: (resourceTargetId: string | null) => BackupTargetChoiceView;
			publicAccessByDb: Map<string, DatabasePublicAccessSummary>;
		},
	): DatabaseView {
		const info = databaseEngineRegistry[row.engine];
		const nodeName = batch
			? (batch.nodeNames.get(row.nodeId) ?? null)
			: (this.ctx.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, row.nodeId)).get()?.name ?? null);
		const user = databaseIdentifier(row.name);
		const tls = this.tlsState(row);
		return {
			id: row.id,
			name: row.name,
			engine: row.engine,
			engineLabel: info.label,
			capabilities: info.capabilities,
			version: row.version,
			variant: row.variant,
			status: row.status,
			message: row.message,
			nodeId: row.nodeId,
			nodeName,
			primaryGeneration: row.primaryGeneration,
			...this.replicaSummary(row.id, batch ? (batch.replicasByDb.get(row.id) ?? []) : undefined),
			standbyRegion: row.standbyRegion ?? null,
			durability: {
				configured: row.durability,
				effective: row.durabilityEffective,
				syncState: row.syncState,
				syncReplicaNodeId: row.syncReplicaNodeId,
				syncTimeoutSeconds: row.syncTimeoutSeconds,
				onSyncLoss: row.onSyncLoss,
				syncSetAt: row.syncSetAt ? new Date(row.syncSetAt).toISOString() : null,
			},
			memoryMb: row.memoryMb,
			cpus: row.cpus,
			storageMb: row.storageMb,
			sizeBytes: row.sizeBytes,
			databaseName: databaseUrlDatabase(row.engine, user),
			username: user,
			internalHost: {
				process: `127.0.0.1:${row.hostPort}`,
				container: `${databaseAlias(row.id)}:${info.containerPort}`,
			},
			pooler: {
				enabled: row.poolerEnabled && row.poolerPort !== null,
				host: {
					process: row.poolerPort ? `127.0.0.1:${row.poolerPort}` : '',
					container: row.poolerPort ? `${databaseAlias(row.id)}-pool:6432` : '',
				},
				port: row.poolerPort,
				mode: 'transaction',
				urlTemplate:
					row.poolerEnabled && row.poolerPort !== null
						? `postgres://{user}:{pass}@{host}:{port}/{database}${tls.enabled ? '?sslmode=require' : ''}`
						: null,
			},
			tls,
			disk: batch ? (row.diskId ? (batch.disksById.get(row.diskId) ?? null) : null) : this.ctx.disks.summary(row.diskId),
			attachments: batch ? (batch.attachmentsByDb.get(row.id) ?? []) : this.attachmentsOf(row.id),
			tables: parseJson<DatabaseTableStat[]>(row.statsJson, []),
			statsAt: row.statsAt ? new Date(row.statsAt).toISOString() : null,
			extensions: parseJson(row.extensionsJson, []),
			slowQueries: parseJson(row.slowQueriesJson, []),
			slowQueriesAt: row.slowQueriesAt ? new Date(row.slowQueriesAt).toISOString() : null,
			backup: this.backupSummary(row, batch ? batch.backupChoice(row.backupTargetId) : undefined),
			publicUrl: this.publicUrlView(row),
			publicAccess: batch?.publicAccessByDb.get(row.id) ?? this.ctx.databasePublicAccess.summary(row),
			createdAt: new Date(row.createdAt).toISOString(),
			updatedAt: new Date(row.updatedAt).toISOString(),
			deletedAt: row.deletedAt ? new Date(row.deletedAt).toISOString() : null,
			purgeAt: row.purgeAt ? new Date(row.purgeAt).toISOString() : null,
		};
	}
}

/**
 * Non-secret container env for a database. Postgres keeps its original shape exactly, so existing
 * databases keep their activation version and are not restarted by an upgrade. Other engines use
 * the registry's env names; the helper adds each engine's fixed settings (D61).
 */
function databaseContainerEnv(row: DatabaseRow): Record<string, string> {
	const user = databaseIdentifier(row.name);
	if (row.engine === 'postgres') return { POSTGRES_USER: user, POSTGRES_DB: user, PGDATA: '/data/pgdata' };
	const keys = databaseEngineRegistry[row.engine].containerEnv;
	return { [keys.user]: user, ...(keys.database ? { [keys.database]: user } : {}) };
}

function password(): string {
	return Buffer.from(randomBytes(24)).toString('base64url');
}

function connectionUrl(scheme: string, user: string, pass: string, host: string, port: number, db: string): string {
	return `${scheme}://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}/${encodeURIComponent(db)}`;
}

/** The credential row when it is a named (app/readonly/backup) one; null for owner, monitor or none. */
function namedCredential(row: CredentialRow | null | undefined): CredentialRow | null {
	if (!row || row.role === 'owner' || row.role === 'monitor') return null;
	return row;
}

function toCredentialView(row: typeof databaseCredentials.$inferSelect): DatabaseCredentialView {
	return {
		id: row.id,
		databaseId: row.databaseId,
		role: row.role,
		username: row.username,
		purpose: row.purpose,
		status: row.status,
		lastUsedAt: row.lastUsedAt ? new Date(row.lastUsedAt).toISOString() : null,
		expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
		createdAt: new Date(row.createdAt).toISOString(),
		revokedAt: row.revokedAt ? new Date(row.revokedAt).toISOString() : null,
	};
}

function toRotationView(row: typeof databaseRotations.$inferSelect): DatabaseRotationView {
	return {
		id: row.id,
		databaseId: row.databaseId,
		role: row.role,
		status: row.status,
		error: row.error,
		createdAt: new Date(row.createdAt).toISOString(),
		finishedAt: row.finishedAt ? new Date(row.finishedAt).toISOString() : null,
	};
}

export function backupObjectKey(orgId: string, databaseId: string, backupId: string): string {
	return `${BACKUP_OBJECT_PREFIX}/${orgId}/${databaseId}/${backupId}.dump`;
}

function databaseActivationVersion(
	row: DatabaseRow,
	env: Record<string, string>,
	pitrStanza: string | null = null,
	tls = false,
	pgRewind = false,
	pitrShare: { name: string; protocol: string; pathPrefix: string } | null = null,
): string {
	return sha256Hex(
		JSON.stringify({
			id: row.id,
			// Bump when the fixed helper profile changes and existing units must be re-rendered.
			profile: 4,
			engine: row.engine,
			version: row.version,
			// Omitted for `standard` so adding the column restarts no existing database (D126).
			...(row.variant !== 'standard' ? { variant: row.variant } : {}),
			port: row.hostPort,
			poolerPort: row.poolerPort,
			restartGeneration: row.restartGeneration,
			// Omitted when off so enabling the flag is the only change that restarts databases.
			...(tls ? { tls: true } : {}),
			...(pgRewind ? { pgRewind: true } : {}),
			env,
			extensions: row.extensionsJson,
			pitrStanza,
			// D292: omitted unless the repository is a mounted share, so no other database restarts.
			...(pitrShare ? { pitrShare } : {}),
			// A rotated secret must re-activate consumers even though the public spec is unchanged.
			secret: sha256Hex(`${row.ownerSecret}:${row.monitorSecret}`),
		}),
	);
}
