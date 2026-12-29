import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { appVolumes, appVolumeSnapshots, backupTargetDefaults, backupTargets, databaseBackups, databasePitr, databases, k8sBackups, k8sClusters, shareGrants, shareMounts, shares } from '@yoal/db';
import {
	backupTargetCreateSchema,
	backupTargetUpdateSchema,
	objectStoreCredentialsSchema,
	objectStoreKindIssue,
	objectStoreTargetSchema,
	backupDefaultServices,
	backupServiceLabels,
	backupServices,
	backupTargetDefaultSetSchema,
	type BackupDefaultService,
	type BackupLocationsView,
	type BackupService,
	type BackupTargetChoiceView,
	type BackupTargetCredentials,
	type BackupTargetDefaultView,
	type BackupTargetResolution,
	type DatabasePitrRepository,
	type BackupTargetTestResult,
	type BackupTargetView,
	type DatabaseBackupLocation,
	type ObjectStoreCredentials,
	type Principal,
	shareMountPath,
} from '@yoal/contracts';
import { join } from 'node:path';
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, NotFoundError, ValidationError } from './errors.ts';
import { createObjectStore } from './object-store-factory.ts';
import { LocalObjectStore, S3ObjectStore, type ObjectStore } from './object-store.ts';
import { shareGrantCovers } from './shares.ts';
import { newId, parseJson } from './util.ts';

/**
 * Backup targets (plan 05, docs/BACKUPS.md). A target is a local directory or an object store that
 * backups are written to. Where the next backup of a service goes (D255) resolves as: the target a
 * call names → the resource's own choice (database, volume, cluster) → the org's default for the
 * service → the org's default for every service → the org's oldest target → the same three at
 * platform level → the platform object store. PITR skips both "oldest" steps (it used the yoal.env
 * repository before D255) and every target it cannot use (local, write-only, immutable).
 * Credentials are sealed with the org key and only returned once, on create or rotation.
 *
 * Resolution only decides where the NEXT backup goes. Each backup row records the target it was
 * written to and a snapshot of its location (`placementFor`), and restore, retention and purge open
 * that record (`openRecorded`), so adding a target or switching the default never moves an existing
 * backup. A target that still holds retained backups cannot be deleted or re-pointed without force.
 */

type BackupTargetRow = typeof backupTargets.$inferSelect;

/** Org id used to seal a platform target, which has no org of its own. */
const PLATFORM_KEY_ORG = 'platform';
const LOCAL_DEFAULT_ID = 'local-default';

export interface BackupTargetCreateOptions {
	/** Create/replace the platform default (org_id NULL) instead of an org target. */
	platform?: boolean;
}

export interface BackupTargetMutationResult {
	target: BackupTargetView;
	/** Present once, when credentials were supplied (create or rotation); never stored in a view. */
	credentials: BackupTargetCredentials | null;
}

export interface ResolvedStore {
	store: ObjectStore;
	target: BackupTargetView;
	source: BackupTargetResolution['source'];
}

export interface BackupTargetDeleteOptions {
	/**
	 * Delete even though retained backups were written to this target. Those backups stay listed
	 * but become unavailable until a target with the same location is added again. Defaults and
	 * resource choices that name the target are cleared, so those follow the defaults again.
	 */
	force?: boolean;
}

/** What `resolveTarget` should resolve for, beyond an explicitly named target. */
export interface BackupResolveOptions {
	/** The service the backup belongs to; omitted means the pre-D255 rule (no service defaults). */
	service?: BackupService;
	/** The resource's own choice (`backup_target_id`); null or omitted follows the defaults. */
	resourceTargetId?: string | null;
}

/** Everything that names a target and would change if it went away. */
interface TargetReferences {
	defaults: Array<{ orgId: string | null; service: string }>;
	databases: string[];
	volumes: string[];
	clusters: string[];
	pitr: string[];
}

/** Location snapshot stored in `database_backups.location_json`. Never holds credentials. */
export interface BackupLocationSnapshot {
	kind: 'platform' | 'local' | 'share' | 's3' | 'azure' | 'gcs';
	orgId?: string | null;
	path?: string | null;
	endpoint?: string | null;
	/** S3 or GCS bucket; for Azure, the container. */
	bucket?: string | null;
	/** Azure storage account (the location URI names it). */
	account?: string | null;
	region?: string | null;
	pathPrefix?: string | null;
}

/** Columns a new `database_backups` row records about where it is written. */
export interface BackupPlacement {
	targetId: string | null;
	targetName: string;
	locationJson: string;
}

/** The recorded columns of a backup row, as `openRecorded`/`describeRecorded` read them. */
export interface RecordedBackup {
	orgId: string;
	objectKey: string;
	targetId: string | null;
	targetName: string | null;
	locationJson: string | null;
}

export type RecordedStore =
	| {
			available: true;
			store: ObjectStore;
			/** The live target row; null for the platform object store. */
			target: BackupTargetView | null;
			writeOnly: boolean;
			location: DatabaseBackupLocation;
	  }
	| { available: false; reason: string; location: DatabaseBackupLocation };

/** A network share a backup target could live on (Settings → Backup locations, D291). */
export interface BackupShareChoice {
	name: string;
	protocol: 'nfs' | 'smb';
	encrypt: boolean;
	/** The principal may put a platform target on it. */
	platform: boolean;
	/** Folders an org target may use (its read-write grants; '' is the whole share). */
	orgFolders: string[];
}

/** Backup statuses whose object Yoal may still need to read or delete. */
const RETAINED_BACKUP_STATUSES = ['pending', 'running', 'ok'] as const;
const PLATFORM_STORE_NAME = 'platform object store';
const PITR_ENV_REPO_NAME = 'yoal.env PITR repository';

export class BackupTargetService {
	constructor(private readonly ctx: CoreContext) {}

	// ---------------------------------------------------------------- reads

	list(principal: Principal): BackupTargetView[] {
		this.ctx.iam.require(principal, 'database:read', { type: 'org' });
		return this.ctx.db
			.select()
			.from(backupTargets)
			.where(or(eq(backupTargets.orgId, principal.orgId), isNull(backupTargets.orgId)))
			.orderBy(asc(backupTargets.createdAt))
			.all()
			.map((row) => this.toView(row));
	}

	get(principal: Principal, id: string): BackupTargetView {
		const row = this.findVisible(principal, id);
		if (!row) throw new NotFoundError('Backup target');
		this.ctx.iam.require(principal, 'database:read', { type: 'org' });
		return this.toView(row);
	}

	/**
	 * D291: the network shares this principal could keep a backup target on: every read-write share
	 * for a platform admin (platform targets), and the shares with a read-write grant for the org,
	 * with the folders that grant covers. Mount state is not known here; testing the target checks it.
	 */
	shareChoices(principal: Principal): BackupShareChoice[] {
		this.ctx.iam.require(principal, 'database:read', { type: 'org' });
		const rows = this.ctx.db.select().from(shares).where(eq(shares.readOnly, false)).all();
		const grants = this.ctx.db
			.select()
			.from(shareGrants)
			.where(and(eq(shareGrants.orgId, principal.orgId), eq(shareGrants.mode, 'rw')))
			.all();
		const platform = this.ctx.platformIam.canAdminister(principal);
		return rows
			.map((share) => ({
				name: share.name,
				protocol: share.protocol,
				encrypt: share.encrypt,
				platform,
				orgFolders: grants.filter((grant) => grant.shareId === share.id).map((grant) => grant.pathPrefix),
			}))
			.filter((choice) => choice.platform || choice.orgFolders.length > 0)
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	/** Internal lookup used by signed local-object URLs; no principal is involved. */
	getById(id: string): BackupTargetView | null {
		const row = this.ctx.db.select().from(backupTargets).where(eq(backupTargets.id, id)).get();
		return row ? this.toView(row) : null;
	}

	// ------------------------------------------------------------- mutations

	create(principal: Principal, raw: unknown, options: BackupTargetCreateOptions = {}): BackupTargetMutationResult {
		this.requireMutationsEnabled();
		const parsed = backupTargetCreateSchema.parse(raw);
		// HA-PLAN W3: Azure and GCS are opt-in; a target is refused while its flag is off.
		if (parsed.kind === 'azure' || parsed.kind === 'gcs') {
			const refused = objectStoreKindIssue(parsed.kind, {
				OBJECT_STORE_AZURE: featureEnabled(this.ctx.config, 'OBJECT_STORE_AZURE'),
				OBJECT_STORE_GCS: featureEnabled(this.ctx.config, 'OBJECT_STORE_GCS'),
			});
			if (refused) throw new ValidationError(refused);
		}
		const input = parsed;
		const platform = options.platform === true;
		if (platform) this.requirePlatformAdmin(principal);
		else this.ctx.iam.require(principal, 'database:update', { type: 'org' });
		const orgId = platform ? null : principal.orgId;
		const duplicate = this.ctx.db
			.select({ id: backupTargets.id })
			.from(backupTargets)
			.where(and(orgId === null ? isNull(backupTargets.orgId) : eq(backupTargets.orgId, orgId), eq(backupTargets.name, input.name)))
			.get();
		if (duplicate) throw new ConflictError(`A backup target named "${input.name}" already exists.`);
		const now = this.ctx.now();
		const id = newId('bt_');
		const share = input.kind === 'share' ? this.requireShareFor(orgId, input.share, input.pathPrefix) : null;
		const values =
			input.kind === 'share'
				? {
						id,
						orgId,
						name: input.name,
						// 0150 (D291): a share target is a local row on the share's mount point.
						kind: 'local' as const,
						shareId: share!.id,
						path: shareMountPath(share!.name),
						endpoint: null,
						bucket: null,
						region: null,
						pathPrefix: input.pathPrefix,
						forcePathStyle: true,
						accessKeySealed: null,
						secretSealed: null,
						writeOnly: input.writeOnly,
						objectLock: false,
						status: 'pending' as const,
						createdAt: now,
						updatedAt: now,
					}
				: input.kind === 'local'
				? {
						id,
						orgId,
						name: input.name,
						kind: 'local' as const,
						path: input.path,
						endpoint: null,
						bucket: null,
						region: null,
						pathPrefix: '',
						forcePathStyle: true,
						accessKeySealed: null,
						secretSealed: null,
						writeOnly: input.writeOnly,
						objectLock: false,
						status: 'pending' as const,
						createdAt: now,
						updatedAt: now,
					}
				: input.kind === 'azure' || input.kind === 'gcs'
					? {
							id,
							orgId,
							name: input.name,
							// 0120 (HA-PLAN W3): kind stays 's3' ("an object store"); store_kind says which.
							kind: 's3' as const,
							storeKind: input.kind,
							path: null,
							// Null so a control plane from before 0120 fails closed instead of signing S3 requests.
							endpoint: null,
							bucket: null,
							region: null,
							pathPrefix: input.pathPrefix,
							forcePathStyle: true,
							accessKeySealed: null,
							secretSealed: this.seal(
								orgId,
								JSON.stringify(
									input.kind === 'azure'
										? { kind: 'azure', ...(input.accountKey ? { accountKey: input.accountKey } : { sasToken: input.sasToken }) }
										: { kind: 'gcs', serviceAccountJson: input.serviceAccountJson },
								),
							),
							storeOptionsJson: JSON.stringify(
								input.kind === 'azure'
									? { account: input.account, container: input.container, endpoint: input.endpoint ?? null }
									: { bucket: input.bucket, endpoint: input.endpoint ?? null },
							),
							writeOnly: input.writeOnly,
							objectLock: input.immutable,
							status: 'pending' as const,
							createdAt: now,
							updatedAt: now,
						}
					: {
							id,
							orgId,
							name: input.name,
							kind: 's3' as const,
							// 0120 (HA-PLAN W3): which object store; existing rows were backfilled the same way.
							storeKind: 's3' as const,
							path: null,
							endpoint: input.endpoint ?? null,
							bucket: input.bucket,
							region: input.region,
							pathPrefix: input.pathPrefix,
							forcePathStyle: input.forcePathStyle,
							accessKeySealed: this.seal(orgId, input.accessKeyId),
							secretSealed: this.seal(orgId, input.secretAccessKey),
							writeOnly: input.writeOnly,
							objectLock: input.objectLock,
							status: 'pending' as const,
							createdAt: now,
							updatedAt: now,
						};
		this.ctx.db.insert(backupTargets).values(values).run();
		const view = this.toView(this.requireRow(id));
		const reconnected = this.reconnectOrphans(view);
		this.ctx.audit.record({
			principal,
			action: 'backup-target.create',
			resource: 'backupTarget',
			resourceId: id,
			args: {
				name: input.name,
				kind: input.kind,
				platform,
				endpoint: input.kind === 'local' || input.kind === 'share' ? null : (input.endpoint ?? null),
				share: share?.name ?? null,
				bucket: input.kind === 's3' ? input.bucket : input.kind === 'gcs' ? input.bucket : input.kind === 'azure' ? input.container : null,
				writeOnly: input.writeOnly,
				objectLock: input.kind === 's3' ? input.objectLock : input.kind === 'local' || input.kind === 'share' ? false : input.immutable,
				reconnectedBackups: reconnected,
			},
			result: 'ok',
		});
		return {
			target: view,
			credentials: input.kind === 's3' ? this.credentials(view, input.accessKeyId, input.secretAccessKey, 'created') : null,
		};
	}

	update(principal: Principal, id: string, raw: unknown): BackupTargetMutationResult {
		this.requireMutationsEnabled();
		const input = backupTargetUpdateSchema.parse(raw);
		const row = this.requireMutableRow(principal, id);
		if (row.kind === 'local' && row.shareId) {
			if (
				input.path !== undefined ||
				input.endpoint !== undefined ||
				input.bucket !== undefined ||
				input.region !== undefined ||
				input.forcePathStyle !== undefined ||
				input.objectLock !== undefined ||
				input.accessKeyId !== undefined ||
				input.secretAccessKey !== undefined
			)
				throw new ValidationError('A network share target only has a name, folder (path prefix) and write-only setting.');
			if (input.pathPrefix !== undefined && row.orgId !== null) {
				const share = this.ctx.db.select().from(shares).where(eq(shares.id, row.shareId)).get();
				if (share) this.requireShareFor(row.orgId, share.id, input.pathPrefix);
			}
		} else if (row.kind === 'local') {
			if (
				input.endpoint !== undefined ||
				input.bucket !== undefined ||
				input.region !== undefined ||
				input.pathPrefix !== undefined ||
				input.forcePathStyle !== undefined ||
				input.objectLock !== undefined ||
				input.accessKeyId !== undefined ||
				input.secretAccessKey !== undefined
			)
				throw new ValidationError('A local target only has a name, path and write-only setting.');
		} else if (row.storeKind === 'azure' || row.storeKind === 'gcs') {
			if (
				input.path !== undefined ||
				input.endpoint !== undefined ||
				input.bucket !== undefined ||
				input.region !== undefined ||
				input.pathPrefix !== undefined ||
				input.forcePathStyle !== undefined ||
				input.objectLock !== undefined ||
				input.accessKeyId !== undefined ||
				input.secretAccessKey !== undefined
			)
				throw new ValidationError(
					`A ${row.storeKind} target only has a name and write-only setting. Create a new target to change its location or credentials.`,
				);
		} else if (input.path !== undefined) {
			throw new ValidationError('An S3 target has no local path.');
		}
		if (row.storeKind !== 'azure' && row.storeKind !== 'gcs' && (input.accessKeyId === undefined) !== (input.secretAccessKey === undefined))
			throw new ValidationError('Supply both accessKeyId and secretAccessKey to rotate credentials.');
		const moved = (['path', 'endpoint', 'bucket', 'pathPrefix'] as const).filter(
			(field) => input[field] !== undefined && (input[field] ?? null) !== (row[field] ?? null),
		);
		if (moved.length > 0) {
			const held = this.retainedBackups(id);
			if (held.total > 0)
				throw new ConflictError(
					`Backup target "${row.name}" holds ${held.label} at its current location, so its ${moved.join(', ')} cannot change. ` +
						'Add a new target for the new location instead; existing backups stay where they were written.',
				);
		}
		if (input.name !== undefined && input.name !== row.name) {
			const duplicate = this.ctx.db
				.select({ id: backupTargets.id })
				.from(backupTargets)
				.where(
					and(
						row.orgId === null ? isNull(backupTargets.orgId) : eq(backupTargets.orgId, row.orgId),
						eq(backupTargets.name, input.name),
					),
				)
				.get();
			if (duplicate) throw new ConflictError(`A backup target named "${input.name}" already exists.`);
		}
		const patch: Partial<typeof backupTargets.$inferInsert> = { updatedAt: this.ctx.now() };
		if (input.name !== undefined) patch.name = input.name;
		if (input.path !== undefined) patch.path = input.path;
		if (input.endpoint !== undefined) patch.endpoint = input.endpoint;
		if (input.bucket !== undefined) patch.bucket = input.bucket;
		if (input.region !== undefined) patch.region = input.region;
		if (input.pathPrefix !== undefined) patch.pathPrefix = input.pathPrefix;
		if (input.forcePathStyle !== undefined) patch.forcePathStyle = input.forcePathStyle;
		if (input.writeOnly !== undefined) patch.writeOnly = input.writeOnly;
		if (input.objectLock !== undefined) patch.objectLock = input.objectLock;
		if (input.accessKeyId !== undefined) patch.accessKeySealed = this.seal(row.orgId, input.accessKeyId);
		if (input.secretAccessKey !== undefined) patch.secretSealed = this.seal(row.orgId, input.secretAccessKey);
		this.ctx.db.update(backupTargets).set(patch).where(eq(backupTargets.id, id)).run();
		// Backups name their target in messages after it is gone; keep that name current.
		if (input.name !== undefined && input.name !== row.name) {
			this.ctx.db.update(databaseBackups).set({ targetName: input.name }).where(eq(databaseBackups.targetId, id)).run();
			this.ctx.db.update(appVolumeSnapshots).set({ targetName: input.name }).where(eq(appVolumeSnapshots.targetId, id)).run();
			this.ctx.db.update(k8sBackups).set({ targetName: input.name }).where(eq(k8sBackups.targetId, id)).run();
			this.ctx.db.update(databasePitr).set({ targetName: input.name }).where(eq(databasePitr.targetId, id)).run();
		}
		const view = this.toView(this.requireRow(id));
		this.ctx.audit.record({
			principal,
			action: 'backup-target.update',
			resource: 'backupTarget',
			resourceId: id,
			args: { name: view.name, fields: Object.keys(input) },
			result: 'ok',
		});
		return {
			target: view,
			credentials:
				input.accessKeyId !== undefined && input.secretAccessKey !== undefined
					? this.credentials(view, input.accessKeyId, input.secretAccessKey, 'rotated')
					: null,
		};
	}

	/**
	 * Delete a target. Refused while database backups that are still retained (ok, pending or
	 * running) were written to it: the sealed credentials are the only way Yoal can restore or
	 * prune those objects, so deleting them by accident would be unrecoverable. `force` deletes it
	 * anyway once nothing is in flight, and the backups are listed as unavailable until a target
	 * with the same location is added again. Objects are never deleted here.
	 */
	delete(principal: Principal, id: string, options: BackupTargetDeleteOptions = {}): { unavailableBackups: number } {
		this.requireMutationsEnabled();
		const row = this.requireMutableRow(principal, id);
		const refs = this.references(id);
		if (refs.pitr.length > 0)
			throw new ConflictError(
				`Point-in-time recovery for ${listNames(refs.pitr)} keeps its repository on "${row.name}". Turn it off for ${refs.pitr.length === 1 ? 'that database' : 'those databases'} before deleting the target.`,
			);
		const held = this.retainedBackups(id);
		if (held.total > 0) {
			if (!options.force)
				throw new ConflictError(
					`Backup target "${row.name}" still holds ${held.label} that Yoal restores and prunes from it. ` +
						'Deleting it would discard the only credentials for those objects. Delete the backups first (yoal db backup-delete, yoal volume snapshot-delete), ' +
						`wait for retention to remove them, or force the delete (yoal backup-target remove ${row.id} --force) to keep them listed as unavailable.`,
				);
			if (held.inFlight > 0)
				throw new ConflictError(
					`Backup target "${row.name}" has ${countLabel(held.inFlight, 'backup')} in progress. Wait for ${held.inFlight === 1 ? 'it' : 'them'} to finish before deleting the target.`,
				);
			if (held.restoring > 0)
				throw new ConflictError(
					`A database is being restored from a backup on "${row.name}". Wait for the restore to finish before deleting the target.`,
				);
		}
		const uses = describeReferences(refs);
		if (uses && !options.force)
			throw new ConflictError(
				`Backup target "${row.name}" is ${uses}. Choose another target there first, or force the delete (yoal backup-target remove ${row.id} --force) to clear those choices so they follow the defaults again.`,
			);
		this.ctx.sqlite.transaction(() => {
			this.clearReferences(id);
			this.ctx.db.delete(backupTargets).where(eq(backupTargets.id, id)).run();
		})();
		this.ctx.audit.record({
			principal,
			action: 'backup-target.delete',
			resource: 'backupTarget',
			resourceId: id,
			args: {
				name: row.name,
				kind: row.kind,
				force: options.force === true,
				unavailableBackups: held.total,
				clearedDefaults: refs.defaults.length,
				clearedChoices: refs.databases.length + refs.volumes.length + refs.clusters.length,
			},
			result: 'ok',
		});
		return { unavailableBackups: held.total };
	}

	/** Probe the target, record the result and return it. Never includes credentials. */
	async testConnection(principal: Principal, id: string): Promise<BackupTargetTestResult> {
		this.requireMutationsEnabled();
		const row = this.requireMutableRow(principal, id);
		const target = this.toView(row);
		const result = await this.probe(target);
		this.ctx.db
			.update(backupTargets)
			.set({
				status: result.ok ? 'ok' : 'failed',
				lastCheckedAt: Date.parse(result.checkedAt),
				lastError: result.ok ? null : result.message,
				lastTestJson: JSON.stringify(result),
				updatedAt: this.ctx.now(),
			})
			.where(eq(backupTargets.id, id))
			.run();
		this.ctx.audit.record({
			principal,
			action: result.ok ? 'backup-target.test-ok' : 'backup-target.test-failed',
			resource: 'backupTarget',
			resourceId: id,
			args: { name: row.name, kind: row.kind, latencyMs: result.latencyMs },
			result: result.ok ? 'ok' : 'error',
			...(result.ok ? {} : { error: result.message.slice(0, 2_000) }),
		});
		return result;
	}

	// -------------------------------------------------------------- resolution

	/**
	 * Where the next backup goes (D255). A named target (`targetId`) wins and may be the platform
	 * default; otherwise the resource's own choice, then the org's service default, the org's
	 * every-service default and the org's oldest target, then the same at platform level, then the
	 * local default (the platform object store, or for PITR the yoal.env repository).
	 */
	resolveTarget(orgId: string, targetId?: string, options: BackupResolveOptions = {}): BackupTargetResolution {
		if (targetId !== undefined) {
			const row = this.ctx.db.select().from(backupTargets).where(eq(backupTargets.id, targetId)).get();
			if (!row || (row.orgId !== null && row.orgId !== orgId)) throw new NotFoundError('Backup target');
			return { target: this.toView(row), source: 'request' };
		}
		const service = options.service;
		const usable = (row: BackupTargetRow | undefined): row is BackupTargetRow =>
			row !== undefined && (row.orgId === null || row.orgId === orgId) && (service !== 'pitr' || serviceProblem('pitr', this.toView(row)) === null);
		if (options.resourceTargetId) {
			const row = this.ctx.db.select().from(backupTargets).where(eq(backupTargets.id, options.resourceTargetId)).get();
			if (usable(row)) return { target: this.toView(row), source: 'resource' };
		}
		const defaults = this.defaultRows(orgId);
		for (const scope of ['org', 'platform'] as const) {
			const scoped = defaults.filter((entry) => (scope === 'org' ? entry.orgId === orgId : entry.orgId === null));
			for (const key of service ? [service, 'all'] : ['all']) {
				const entry = scoped.find((candidate) => candidate.service === key);
				if (!entry) continue;
				const row = this.ctx.db.select().from(backupTargets).where(eq(backupTargets.id, entry.targetId)).get();
				if (usable(row)) return { target: this.toView(row), source: `${scope}-${key === 'all' ? 'default' : 'service'}` };
			}
			// PITR never falls back to "oldest": it used the yoal.env repository before D255.
			if (service === 'pitr') continue;
			const oldest = this.ctx.db
				.select()
				.from(backupTargets)
				.where(scope === 'org' ? eq(backupTargets.orgId, orgId) : isNull(backupTargets.orgId))
				.orderBy(asc(backupTargets.createdAt))
				.get();
			if (oldest) return { target: this.toView(oldest), source: scope };
		}
		return { target: this.localDefault(), source: 'local' };
	}

	/** Where the next backup of a service (and optionally one resource) goes, as views show it. */
	choiceFor(orgId: string, service: BackupService, resourceTargetId?: string | null): BackupTargetChoiceView {
		const resolved = this.resolveTarget(orgId, undefined, { service, resourceTargetId });
		if (resolved.source === 'local')
			return {
				targetId: null,
				targetName: service === 'pitr' ? PITR_ENV_REPO_NAME : PLATFORM_STORE_NAME,
				kind: 'platform',
				source: 'local',
			};
		return { targetId: resolved.target.id, targetName: resolved.target.name, kind: resolved.target.kind, source: resolved.source };
	}

	/**
	 * Batch resolver for `choiceFor(orgId, service, resourceTargetId)` across many resources in one
	 * org: resolves the org/platform default once and loads any explicit resource target ids in one
	 * query.
	 */
	choiceResolver(
		orgId: string,
		service: BackupService,
		resourceTargetIds: readonly (string | null | undefined)[],
	): (resourceTargetId: string | null) => BackupTargetChoiceView {
		const fallback = this.choiceFor(orgId, service, null);
		const ids = [...new Set(resourceTargetIds.filter((id): id is string => Boolean(id)))];
		if (ids.length === 0) return () => fallback;
		const byId = new Map<string, BackupTargetRow>();
		for (let i = 0; i < ids.length; i += 400) {
			for (const row of this.ctx.db
				.select()
				.from(backupTargets)
				.where(inArray(backupTargets.id, ids.slice(i, i + 400)))
				.all()) {
				byId.set(row.id, row);
			}
		}
		return (resourceTargetId: string | null) => {
			if (!resourceTargetId) return fallback;
			const row = byId.get(resourceTargetId);
			if (!row || (row.orgId !== null && row.orgId !== orgId)) return fallback;
			const view = this.toView(row);
			if (service === 'pitr' && serviceProblem('pitr', view) !== null) return fallback;
			return { targetId: view.id, targetName: view.name, kind: view.kind, source: 'resource' };
		};
	}

	/** Defaults visible to the org (its own and the platform's) and where each service goes now. */
	locations(principal: Principal): BackupLocationsView {
		this.ctx.iam.require(principal, 'database:read', { type: 'org' });
		const order = (service: string) => backupDefaultServices.indexOf(service as BackupDefaultService);
		const visibleDefaults = this.defaultRows(principal.orgId).filter((row) => (backupDefaultServices as readonly string[]).includes(row.service));
		// Names are needed only for the targets the defaults point at, not every target on the install.
		const defaultTargetIds = [...new Set(visibleDefaults.map((row) => row.targetId))];
		const names = new Map<string, string>();
		for (let i = 0; i < defaultTargetIds.length; i += 400) {
			for (const row of this.ctx.db
				.select({ id: backupTargets.id, name: backupTargets.name })
				.from(backupTargets)
				.where(inArray(backupTargets.id, defaultTargetIds.slice(i, i + 400)))
				.all()) {
				names.set(row.id, row.name);
			}
		}
		const defaults: BackupTargetDefaultView[] = visibleDefaults
			.sort((a, b) => (a.orgId === null ? 1 : 0) - (b.orgId === null ? 1 : 0) || order(a.service) - order(b.service))
			.map((row) => ({
				service: row.service as BackupDefaultService,
				scope: row.orgId === null ? 'platform' : 'org',
				targetId: row.targetId,
				targetName: names.get(row.targetId) ?? null,
				updatedAt: new Date(row.updatedAt).toISOString(),
			}));
		return {
			defaults,
			effective: backupServices.map((service) => ({ service, ...this.choiceFor(principal.orgId, service) })),
		};
	}

	/**
	 * Set or clear one default. An org default needs `database:update` and may name the org's own
	 * targets or a platform target; a platform default needs a platform admin and a platform target.
	 */
	setDefault(principal: Principal, raw: unknown): BackupLocationsView {
		this.requireMutationsEnabled();
		const input = backupTargetDefaultSetSchema.parse(raw);
		if (input.platform) this.requirePlatformAdmin(principal);
		else this.ctx.iam.require(principal, 'database:update', { type: 'org' });
		const orgId = input.platform ? null : principal.orgId;
		const scopeWhere = and(orgId === null ? isNull(backupTargetDefaults.orgId) : eq(backupTargetDefaults.orgId, orgId), eq(backupTargetDefaults.service, input.service));
		let target: BackupTargetView | null = null;
		if (input.target !== null) {
			target = this.toView(this.requireRef(principal.orgId, input.target));
			if (orgId === null && target.orgId !== null)
				throw new ValidationError(`"${target.name}" belongs to an organisation; a platform default must be a platform target.`);
			const problem = input.service === 'all' ? null : serviceProblem(input.service, target);
			if (problem) throw new ValidationError(problem);
		}
		const now = this.ctx.now();
		this.ctx.sqlite.transaction(() => {
			this.ctx.db.delete(backupTargetDefaults).where(scopeWhere).run();
			if (target)
				this.ctx.db
					.insert(backupTargetDefaults)
					.values({ orgId, service: input.service, targetId: target.id, updatedBy: principal.userId, updatedAt: now })
					.run();
		})();
		this.ctx.audit.record({
			principal,
			action: target ? 'backup-target.default-set' : 'backup-target.default-clear',
			resource: 'backupTarget',
			resourceId: target?.id ?? input.service,
			args: { service: input.service, platform: input.platform, target: target?.name ?? null },
			result: 'ok',
		});
		return this.locations(principal);
	}

	/**
	 * Check a resource's own choice and return the target id to store (null clears it). The target
	 * must be the org's or the platform's, and usable by the service.
	 */
	resolveChoice(orgId: string, service: BackupService, ref: string | null): { id: string; name: string } | null {
		if (ref === null) return null;
		const target = this.toView(this.requireRef(orgId, ref));
		const problem = serviceProblem(service, target);
		if (problem) throw new ValidationError(problem);
		return { id: target.id, name: target.name };
	}

	/**
	 * A pgBackRest repository on a target, with its credentials (D255). Used only by the node
	 * activation endpoint; never stored. The repository sits under `<prefix>/pitr` in the target so
	 * it never mixes with dumps and snapshots.
	 */
	pitrRepository(targetId: string): DatabasePitrRepository {
		const row = this.ctx.db.select().from(backupTargets).where(eq(backupTargets.id, targetId)).get();
		if (!row)
			throw new ConflictError(
				`The backup target that holds this database's point-in-time recovery repository (${targetId}) has been deleted. Turn PITR off and on again to start a new repository.`,
			);
		const target = this.toView(row);
		const problem = serviceProblem('pitr', target);
		if (problem) throw new ConflictError(problem);
		const pathPrefix = target.pathPrefix ? `${target.pathPrefix.replace(/\/+$/, '')}/pitr` : 'pitr';
		if (target.kind === 'share') {
			// D292: no credentials; the share is mounted on the database's node (pitr-store-gate.ts).
			const share = row.shareId ? this.ctx.db.select().from(shares).where(eq(shares.id, row.shareId)).get() : undefined;
			if (!share) throw new ConflictError(`The network share behind backup target "${target.name}" no longer exists.`);
			return { share: { name: share.name, protocol: share.protocol, pathPrefix } };
		}
		if (target.kind === 'azure' || target.kind === 'gcs') {
			if (!row.secretSealed || !target.store) throw new ConflictError(`Backup target "${target.name}" has no stored credentials.`);
			const credentials = parseStoredCredentials(this.open(row.orgId, row.secretSealed));
			return { store: { ...target.store, pathPrefix }, storeCredentials: credentials } as DatabasePitrRepository;
		}
		if (!row.accessKeySealed || !row.secretSealed || !target.bucket)
			throw new ConflictError(`Backup target "${target.name}" has no stored credentials or bucket.`);
		return {
			kind: 's3',
			endpoint: target.endpoint,
			bucket: target.bucket,
			region: target.region ?? 'us-east-1',
			pathPrefix,
			forcePathStyle: target.forcePathStyle,
			accessKeyId: this.open(row.orgId, row.accessKeySealed),
			secretAccessKey: this.open(row.orgId, row.secretSealed),
		};
	}

	/**
	 * D292: whether a network share is mounted on a node, as its last heartbeat reported. A PITR
	 * repository on a share reaches a database's desired state only while it is.
	 */
	shareMountedOn(shareName: string, nodeId: string): boolean {
		const row = this.ctx.db
			.select({ status: shareMounts.status })
			.from(shareMounts)
			.innerJoin(shares, eq(shares.id, shareMounts.shareId))
			.where(and(eq(shares.name, shareName), eq(shareMounts.nodeId, nodeId)))
			.get();
		return row?.status === 'mounted';
	}

	private defaultRows(orgId: string): Array<typeof backupTargetDefaults.$inferSelect> {
		return this.ctx.db
			.select()
			.from(backupTargetDefaults)
			.where(or(eq(backupTargetDefaults.orgId, orgId), isNull(backupTargetDefaults.orgId)))
			.all();
	}

	/** A target by id or name, visible to the org; the org's own name wins over a platform one. */
	private requireRef(orgId: string, ref: string): BackupTargetRow {
		const byId = this.ctx.db.select().from(backupTargets).where(eq(backupTargets.id, ref)).get();
		if (byId && (byId.orgId === null || byId.orgId === orgId)) return byId;
		const rows = this.ctx.db
			.select()
			.from(backupTargets)
			.where(and(eq(backupTargets.name, ref), or(eq(backupTargets.orgId, orgId), isNull(backupTargets.orgId))))
			.all();
		const row = rows.find((item) => item.orgId === orgId) ?? rows[0];
		if (!row) throw new NotFoundError(`Backup target "${ref}"`);
		return row;
	}

	private references(targetId: string): TargetReferences {
		return {
			defaults: this.ctx.db
				.select({ orgId: backupTargetDefaults.orgId, service: backupTargetDefaults.service })
				.from(backupTargetDefaults)
				.where(eq(backupTargetDefaults.targetId, targetId))
				.all(),
			databases: this.ctx.db
				.select({ name: databases.name })
				.from(databases)
				.where(and(eq(databases.backupTargetId, targetId), isNull(databases.deletedAt)))
				.all()
				.map((row) => row.name),
			volumes: this.ctx.db
				.select({ name: appVolumes.name })
				.from(appVolumes)
				.where(and(eq(appVolumes.backupTargetId, targetId), isNull(appVolumes.deletedAt)))
				.all()
				.map((row) => row.name),
			clusters: this.ctx.db
				.select({ name: k8sClusters.name })
				.from(k8sClusters)
				.where(eq(k8sClusters.backupTargetId, targetId))
				.all()
				.map((row) => row.name),
			pitr: this.ctx.db
				.select({ name: databases.name })
				.from(databasePitr)
				.innerJoin(databases, eq(databases.id, databasePitr.databaseId))
				.where(and(eq(databasePitr.targetId, targetId), eq(databasePitr.enabled, true), isNull(databases.deletedAt)))
				.all()
				.map((row) => row.name),
		};
	}

	private clearReferences(targetId: string): void {
		this.ctx.db.delete(backupTargetDefaults).where(eq(backupTargetDefaults.targetId, targetId)).run();
		this.ctx.db.update(databases).set({ backupTargetId: null }).where(eq(databases.backupTargetId, targetId)).run();
		this.ctx.db.update(appVolumes).set({ backupTargetId: null }).where(eq(appVolumes.backupTargetId, targetId)).run();
		this.ctx.db.update(k8sClusters).set({ backupTargetId: null }).where(eq(k8sClusters.backupTargetId, targetId)).run();
	}

	/**
	 * Store for a resource. `source: 'local'` means no target is configured yet: return the
	 * platform object store unchanged, so existing installs keep their current backup location.
	 */
	storeFor(orgId: string, targetId?: string, options: BackupResolveOptions = {}): ResolvedStore {
		const resolved = this.resolveTarget(orgId, targetId, options);
		return {
			...resolved,
			store: resolved.source === 'local' ? this.ctx.objectStore : this.objectStore(resolved.target),
		};
	}

	/** ObjectStore for a target row (or the synthetic local default). */
	objectStore(target: BackupTargetView): ObjectStore {
		if (target.kind === 'local' || target.kind === 'share') {
			if (!target.path) throw new ValidationError('A local backup target needs a path.');
			const store = new LocalObjectStore(
				target.pathPrefix ? join(target.path, target.pathPrefix) : target.path,
				this.ctx.config.platformOrigin,
				this.ctx.config.objectStoreSecret,
				`/api/backup-targets/${encodeURIComponent(target.id)}/objects/`,
				// D291: never write into the empty mount point of a share that is not mounted here.
				target.kind === 'share'
					? { mountPoint: target.path, notMounted: shareNotMountedMessage(target) }
					: {},
			);
			store.uploadOrigin = () => this.ctx.directUploads.uploadOrigin();
			return store;
		}
		const row = this.ctx.db.select().from(backupTargets).where(eq(backupTargets.id, target.id)).get();
		if (target.kind === 'azure' || target.kind === 'gcs') {
			if (!row?.secretSealed) throw new ValidationError(`This ${target.kind} backup target has no stored credentials.`);
			if (!target.store) throw new ValidationError(`This ${target.kind} backup target has no stored location.`);
			const credentials = parseStoredCredentials(this.open(row.orgId, row.secretSealed));
			if (credentials.kind !== target.kind)
				throw new ValidationError(`This ${target.kind} backup target has credentials for ${credentials.kind}.`);
			return createObjectStore(target.store, credentials, { fetch: this.ctx.config.storageFetch });
		}
		if (!row?.accessKeySealed || !row.secretSealed)
			throw new ValidationError('This S3 backup target has no stored credentials.');
		if (!target.bucket) throw new ValidationError('An S3 backup target needs a bucket.');
		const region = target.region ?? 'us-east-1';
		return new S3ObjectStore({
			endpoint: target.endpoint ?? `https://s3.${region}.amazonaws.com`,
			bucket: target.bucket,
			region,
			forcePathStyle: target.forcePathStyle,
			prefix: target.pathPrefix || undefined,
			accessKeyId: this.open(row.orgId, row.accessKeySealed),
			secretAccessKey: this.open(row.orgId, row.secretSealed),
			fetch: this.ctx.config.storageFetch,
		});
	}

	/** Local store + target for the signed `/api/backup-targets/:id/objects/` route. */
	localStore(id: string): { target: BackupTargetView; store: LocalObjectStore } | null {
		const target = this.getById(id);
		if (!target || (target.kind !== 'local' && target.kind !== 'share') || !target.path) return null;
		const store = this.objectStore(target);
		if (!(store instanceof LocalObjectStore)) return null;
		return { target, store };
	}

	// ------------------------------------------------------ recorded backup locations

	/**
	 * What a new backup records: the target that applies now (or the named one) and a snapshot of
	 * its location.
	 */
	placementFor(orgId: string, targetId?: string, options: BackupResolveOptions = {}): BackupPlacement {
		const resolved = this.resolveTarget(orgId, targetId, options);
		if (resolved.source === 'local')
			return { targetId: null, targetName: PLATFORM_STORE_NAME, locationJson: JSON.stringify({ kind: 'platform' }) };
		return {
			targetId: resolved.target.id,
			targetName: resolved.target.name,
			locationJson: JSON.stringify(snapshotOf(resolved.target)),
		};
	}

	/** Where a backup lives and whether Yoal can still reach it. Never opens credentials. */
	describeRecorded(backup: RecordedBackup): DatabaseBackupLocation {
		const recorded = this.recordedTarget(backup);
		return recorded.location;
	}

	/**
	 * Store for a backup as it was recorded, never the target that applies now. The location comes
	 * from the snapshot; credentials, region and write-only come from the live target row.
	 */
	openRecorded(backup: RecordedBackup): RecordedStore {
		const recorded = this.recordedTarget(backup);
		if (!recorded.available) return { available: false, reason: recorded.reason, location: recorded.location };
		if (recorded.row === null)
			return { available: true, store: this.ctx.objectStore, target: null, writeOnly: false, location: recorded.location };
		const live = this.toView(recorded.row);
		const snapshot = recorded.snapshot;
		const target: BackupTargetView = snapshot && snapshot.kind === live.kind ? targetWithSnapshot(live, snapshot) : live;
		return { available: true, store: this.objectStore(target), target: live, writeOnly: live.writeOnly, location: recorded.location };
	}

	/** Like `openRecorded`, but throws a clear conflict when the backup cannot be reached. */
	requireRecorded(backup: RecordedBackup): Extract<RecordedStore, { available: true }> {
		const opened = this.openRecorded(backup);
		if (!opened.available) throw new ConflictError(opened.reason);
		return opened;
	}

	private recordedTarget(
		backup: RecordedBackup,
	):
		| { available: true; row: BackupTargetRow | null; snapshot: BackupLocationSnapshot | null; location: DatabaseBackupLocation }
		| { available: false; reason: string; location: DatabaseBackupLocation } {
		let snapshot = parseJson<BackupLocationSnapshot | null>(backup.locationJson, null);
		let targetId = backup.targetId;
		let name = backup.targetName;
		if (!snapshot) {
			// Written by a release before 0053 (or a rolled-back one): today's resolution is all we know.
			const resolved = this.resolveTarget(backup.orgId);
			targetId = resolved.source === 'local' ? null : resolved.target.id;
			name = resolved.source === 'local' ? PLATFORM_STORE_NAME : resolved.target.name;
			snapshot = resolved.source === 'local' ? { kind: 'platform' } : snapshotOf(resolved.target);
		}
		const base = {
			id: targetId,
			name: name ?? (targetId ? targetId : PLATFORM_STORE_NAME),
			kind: snapshot.kind,
			location: locationUri(snapshot, backup.objectKey, this.ctx.objectStore.kind),
		};
		if (targetId === null)
			return { available: true, row: null, snapshot, location: { ...base, available: true, unavailableReason: null } };
		const row = this.ctx.db.select().from(backupTargets).where(eq(backupTargets.id, targetId)).get();
		if (!row || (row.orgId !== null && row.orgId !== backup.orgId)) {
			const reason =
				`Backup target "${base.name}" (${targetId}) that this backup was written to has been deleted, so Yoal has no credentials for ${base.location}. ` +
				'The object was not removed. Add a backup target with the same location to reconnect it.';
			return { available: false, reason, location: { ...base, available: false, unavailableReason: reason } };
		}
		return {
			available: true,
			row,
			snapshot,
			location: { ...base, name: row.name, available: true, unavailableReason: null },
		};
	}

	/**
	 * Backups recorded on a target that Yoal may still need to read or delete: database dumps, app
	 * volume snapshots and Kubernetes snapshots.
	 */
	private retainedBackups(targetId: string): { total: number; inFlight: number; restoring: number; label: string } {
		const statuses = [...RETAINED_BACKUP_STATUSES];
		const rows = this.ctx.db
			.select({ id: databaseBackups.id, status: databaseBackups.status })
			.from(databaseBackups)
			.where(and(eq(databaseBackups.targetId, targetId), inArray(databaseBackups.status, statuses)))
			.all();
		const snapshots = this.ctx.db
			.select({ status: appVolumeSnapshots.status })
			.from(appVolumeSnapshots)
			.where(and(eq(appVolumeSnapshots.targetId, targetId), inArray(appVolumeSnapshots.status, statuses)))
			.all();
		const clusters = this.ctx.db
			.select({ status: k8sBackups.status })
			.from(k8sBackups)
			.where(and(eq(k8sBackups.targetId, targetId), inArray(k8sBackups.status, statuses)))
			.all();
		const others = [...snapshots, ...clusters];
		const label = [
			rows.length > 0 ? countLabel(rows.length, 'database backup') : null,
			snapshots.length > 0 ? countLabel(snapshots.length, 'app volume snapshot') : null,
			clusters.length > 0 ? countLabel(clusters.length, 'Kubernetes snapshot') : null,
		]
			.filter((part): part is string => part !== null)
			.join(' and ');
		if (rows.length === 0 && others.length === 0) return { total: 0, inFlight: 0, restoring: 0, label: '' };
		const ids = rows.map((row) => row.id);
		const restoring =
			ids.length === 0
				? { count: 0 }
				: this.ctx.db
						.select({ count: sql<number>`count(*)` })
						.from(databases)
						.where(inArray(databases.pendingRestoreId, ids))
						.get();
		return {
			total: rows.length + others.length,
			inFlight: [...rows, ...others].filter((row) => row.status !== 'ok').length,
			restoring: Number(restoring?.count ?? 0),
			label,
		};
	}

	/**
	 * A new target whose location matches backups left behind by a deleted target takes them over,
	 * so a mistaken (forced) delete is undone by adding the target again. An org target only adopts
	 * its own org's backups; a platform target only adopts backups written to a platform target.
	 */
	private reconnectOrphans(target: BackupTargetView): number {
		const want = locationIdentity(snapshotOf(target));
		const matches = (row: { orgId: string; locationJson: string | null }) => {
			if (target.orgId !== null && row.orgId !== target.orgId) return false;
			const snapshot = parseJson<BackupLocationSnapshot | null>(row.locationJson, null);
			if (!snapshot || (snapshot.orgId ?? null) !== target.orgId) return false;
			return locationIdentity(snapshot) === want;
		};
		let total = 0;
		// Database dumps, app volume snapshots and Kubernetes snapshots record a target the same way.
		const dumps = this.ctx.db
			.select({ id: databaseBackups.id, orgId: databaseBackups.orgId, locationJson: databaseBackups.locationJson })
			.from(databaseBackups)
			.leftJoin(backupTargets, eq(backupTargets.id, databaseBackups.targetId))
			.where(and(sql`${databaseBackups.targetId} IS NOT NULL`, isNull(backupTargets.id)))
			.all()
			.filter(matches)
			.map((row) => row.id);
		if (dumps.length > 0)
			this.ctx.db.update(databaseBackups).set({ targetId: target.id, targetName: target.name }).where(inArray(databaseBackups.id, dumps)).run();
		total += dumps.length;
		const snapshots = this.ctx.db
			.select({ id: appVolumeSnapshots.id, orgId: appVolumeSnapshots.orgId, locationJson: appVolumeSnapshots.locationJson })
			.from(appVolumeSnapshots)
			.leftJoin(backupTargets, eq(backupTargets.id, appVolumeSnapshots.targetId))
			.where(and(sql`${appVolumeSnapshots.targetId} IS NOT NULL`, isNull(backupTargets.id)))
			.all()
			.filter(matches)
			.map((row) => row.id);
		if (snapshots.length > 0)
			this.ctx.db
				.update(appVolumeSnapshots)
				.set({ targetId: target.id, targetName: target.name })
				.where(inArray(appVolumeSnapshots.id, snapshots))
				.run();
		total += snapshots.length;
		const clusters = this.ctx.db
			.select({ id: k8sBackups.id, orgId: k8sBackups.orgId, locationJson: k8sBackups.locationJson })
			.from(k8sBackups)
			.leftJoin(backupTargets, eq(backupTargets.id, k8sBackups.targetId))
			.where(and(sql`${k8sBackups.targetId} IS NOT NULL`, isNull(backupTargets.id)))
			.all()
			.filter(matches)
			.map((row) => row.id);
		if (clusters.length > 0)
			this.ctx.db.update(k8sBackups).set({ targetId: target.id, targetName: target.name }).where(inArray(k8sBackups.id, clusters)).run();
		total += clusters.length;
		return total;
	}

	/** Write-only targets keep PutObject/ListBucket; a delete must use a privileged path. */
	assertDeleteAllowed(target: BackupTargetView): void {
		if (!target.writeOnly) return;
		throw new ConflictError(
			`Backup target "${target.name}" is write-only, so it cannot delete objects. Use a privileged target key for retention.`,
		);
	}

	// ---------------------------------------------------------------- helpers

	private async probe(target: BackupTargetView): Promise<BackupTargetTestResult> {
		const checkedAt = new Date(this.ctx.now()).toISOString();
		let raw;
		try {
			const store = this.objectStore(target);
			raw = store.testConnection ? await store.testConnection() : null;
		} catch (error) {
			return {
				ok: false,
				checkedAt,
				message: errorMessage(error).slice(0, 2_000),
				latencyMs: null,
				versioning: null,
				objectLock: null,
			};
		}
		if (!raw)
			return {
				ok: false,
				checkedAt,
				message: 'This store does not support connection checks.',
				latencyMs: null,
				versioning: null,
				objectLock: null,
			};
		const checks = raw.checks;
		const writeOnlyOk = checks.head && checks.put && checks.list;
		const ok = target.writeOnly ? writeOnlyOk : raw.ok;
		let message = ok
			? `Connected in ${raw.latencyMs} ms (` +
				`${checks.head ? 'bucket' : 'no bucket'}, ${checks.put ? 'put' : 'no put'}, ` +
				`${checks.list ? 'list' : 'no list'}, ${checks.delete ? 'delete' : 'delete denied'}).`
			: raw.error ?? 'The target did not pass the connection check.';
		if (target.writeOnly && ok && checks.delete)
			message += ' Warning: the key can delete objects, so it is not actually write-only.';
		if (target.writeOnly && ok && (target.kind === 'local' || target.kind === 'share'))
			message += ' Warning: a local directory cannot enforce write-only; use filesystem permissions.';
		if (target.objectLock && raw.objectLock === false)
			message += ' Warning: object lock is recorded on the target but the bucket does not report it.';
		return {
			ok,
			checkedAt,
			message,
			latencyMs: raw.latencyMs,
			versioning: raw.versioning ?? null,
			objectLock: raw.objectLock ?? target.objectLock,
		};
	}

	private toView(row: BackupTargetRow): BackupTargetView {
		if (row.kind === 'local' && row.shareId) {
			const share = this.ctx.db.select().from(shares).where(eq(shares.id, row.shareId)).get();
			return {
				...this.baseView(row),
				kind: 'share',
				share: share ? { id: share.id, name: share.name, protocol: share.protocol, encrypt: share.encrypt } : null,
			};
		}
		// 0120 (HA-PLAN W3): an Azure or GCS target is an `s3`-kind row with `store_kind` set. Its
		// credential is one sealed JSON in `secret_sealed`; `bucket`/`endpoint`/`region` and
		// `access_key_sealed` stay NULL so a pre-0120 control plane refuses it.
		const storeKind = row.kind === 's3' && (row.storeKind === 'azure' || row.storeKind === 'gcs') ? row.storeKind : null;
		if (storeKind)
			return {
				...this.baseView(row),
				kind: storeKind,
				hasCredentials: Boolean(row.secretSealed),
				store: objectStoreTargetSchema.parse({
					...parseJson<Record<string, unknown>>(row.storeOptionsJson, {}),
					kind: storeKind,
					pathPrefix: row.pathPrefix,
					immutability: row.objectLock ? { retentionDays: row.immutableRetentionDays ?? null } : null,
				}),
			};
		return this.baseView(row);
	}

	private baseView(row: BackupTargetRow): BackupTargetView {
		return {
			id: row.id,
			orgId: row.orgId,
			name: row.name,
			kind: row.kind,
			path: row.path,
			endpoint: row.endpoint,
			bucket: row.bucket,
			region: row.region,
			pathPrefix: row.pathPrefix,
			forcePathStyle: row.forcePathStyle,
			writeOnly: row.writeOnly,
			objectLock: row.objectLock,
			hasCredentials: Boolean(row.accessKeySealed && row.secretSealed),
			status: row.status,
			lastCheckedAt: row.lastCheckedAt ? new Date(row.lastCheckedAt).toISOString() : null,
			lastError: row.lastError,
			lastTest: parseJson<BackupTargetTestResult | null>(row.lastTestJson, null),
			createdAt: new Date(row.createdAt).toISOString(),
			updatedAt: new Date(row.updatedAt).toISOString(),
		};
	}

	private localDefault(): BackupTargetView {
		const now = new Date(this.ctx.now()).toISOString();
		return {
			id: LOCAL_DEFAULT_ID,
			orgId: null,
			name: 'local-default',
			kind: 'local',
			path: join(this.ctx.config.dataDir, 'backups'),
			endpoint: null,
			bucket: null,
			region: null,
			pathPrefix: '',
			forcePathStyle: true,
			writeOnly: false,
			objectLock: false,
			hasCredentials: false,
			status: 'ok',
			lastCheckedAt: null,
			lastError: null,
			lastTest: null,
			createdAt: now,
			updatedAt: now,
		};
	}

	/**
	 * The share a new (or re-pointed) share target may use (D291): read-write, and for an org target
	 * covered by one of the org's read-write grants. Mounting on the control plane's node is checked
	 * when the target is tested and on every write, since only the node knows.
	 */
	private requireShareFor(orgId: string | null, ref: string, folder: string): typeof shares.$inferSelect {
		const share =
			this.ctx.db.select().from(shares).where(eq(shares.id, ref)).get() ??
			this.ctx.db.select().from(shares).where(eq(shares.name, ref)).get();
		if (!share) throw new NotFoundError(`Network share "${ref}"`);
		if (share.readOnly)
			throw new ValidationError(`Network share "${share.name}" is read-only. Make it read-write in System → Disks & shares → Network shares first.`);
		if (orgId !== null) {
			const grants = this.ctx.db
				.select()
				.from(shareGrants)
				.where(and(eq(shareGrants.shareId, share.id), eq(shareGrants.orgId, orgId)))
				.all();
			if (grants.length === 0) throw new NotFoundError(`Network share "${ref}"`);
			if (!grants.some((grant) => grant.mode === 'rw' && shareGrantCovers(grant.pathPrefix, folder))) {
				const prefixes = grants.filter((grant) => grant.mode === 'rw').map((grant) => grant.pathPrefix || '(the whole share)');
				throw new ValidationError(
					prefixes.length === 0
						? `Your organisation can only read network share "${share.name}". Ask a platform admin for a read-write grant.`
						: `Your organisation may write to network share "${share.name}" only under ${prefixes.join(', ')}. Choose a folder there.`,
				);
			}
		}
		return share;
	}

	private credentials(
		target: BackupTargetView,
		accessKeyId: string,
		secretAccessKey: string,
		reason: 'created' | 'rotated',
	): BackupTargetCredentials {
		return {
			targetId: target.id,
			name: target.name,
			kind: target.kind,
			accessKeyId,
			secretAccessKey,
			endpoint: target.endpoint,
			bucket: target.bucket,
			region: target.region,
			note: `Copy these now. They are ${reason} and cannot be shown again.`,
		};
	}

	private seal(orgId: string | null, value: string): string {
		return this.ctx.secrets.seal(orgId ?? PLATFORM_KEY_ORG, value);
	}

	private open(orgId: string | null, sealed: string): string {
		return this.ctx.secrets.open(orgId ?? PLATFORM_KEY_ORG, sealed);
	}

	private requireRow(id: string): BackupTargetRow {
		const row = this.ctx.db.select().from(backupTargets).where(eq(backupTargets.id, id)).get();
		if (!row) throw new NotFoundError('Backup target');
		return row;
	}

	private findVisible(principal: Principal, id: string): BackupTargetRow | null {
		const row = this.ctx.db.select().from(backupTargets).where(eq(backupTargets.id, id)).get();
		if (!row) return null;
		return row.orgId === null || row.orgId === principal.orgId ? row : null;
	}

	private requireMutableRow(principal: Principal, id: string): BackupTargetRow {
		const row = this.findVisible(principal, id);
		if (!row) throw new NotFoundError('Backup target');
		if (row.orgId === null) this.requirePlatformAdmin(principal);
		else this.ctx.iam.require(principal, 'database:update', { type: 'org' });
		return row;
	}

	private requirePlatformAdmin(principal: Principal): void {
		if (!this.ctx.platformIam.canAdminister(principal))
			throw new CoreError('forbidden', 'Only a platform admin role dashboard session can change the platform backup target.', 403);
	}

	private requireMutationsEnabled(): void {
		if (!featureEnabled(this.ctx.config, 'BACKUPS_RESTORE'))
			throw new CoreError('feature_disabled', 'Backup management is disabled by YOAL_FEATURE_BACKUPS_RESTORE.', 403);
	}
}

function countLabel(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function listNames(names: string[]): string {
	const quoted = names.slice(0, 5).map((name) => `"${name}"`);
	return names.length > 5 ? `${quoted.join(', ')} and ${names.length - 5} more` : quoted.join(', ');
}

/** "the default for X and the choice of N databases", or null when nothing names the target. */
function describeReferences(refs: TargetReferences): string | null {
	const parts: string[] = [];
	if (refs.defaults.length > 0)
		parts.push(
			`the ${refs.defaults.some((entry) => entry.orgId === null) ? 'platform ' : ''}default for ${refs.defaults
				.map((entry) => backupServiceLabels[entry.service as BackupDefaultService]?.toLowerCase() ?? entry.service)
				.join(', ')}`,
		);
	if (refs.databases.length > 0) parts.push(`the backup target of ${countLabel(refs.databases.length, 'database')} (${listNames(refs.databases)})`);
	if (refs.volumes.length > 0) parts.push(`the snapshot target of ${countLabel(refs.volumes.length, 'app volume')} (${listNames(refs.volumes)})`);
	if (refs.clusters.length > 0) parts.push(`the snapshot target of ${countLabel(refs.clusters.length, 'Kubernetes cluster')} (${listNames(refs.clusters)})`);
	return parts.length === 0 ? null : parts.join(' and ');
}

/**
 * Why a target cannot hold a service's backups, or null. PITR runs pgBackRest on the database's
 * node: it needs an object store or a network share (a local target is a directory on the control
 * plane), a key that can delete (expiry removes old backups and WAL) and no write-once lock for the
 * same reason. A share must also be mounted on the database's node (`pitr-store-gate.ts`).
 */
export function serviceProblem(service: BackupService, target: BackupTargetView): string | null {
	if (service !== 'pitr') return null;
	if (target.kind === 'local')
		return `"${target.name}" is a local directory on the control plane; point-in-time recovery needs an object store (S3, Azure or GCS) or a network share that the database's node can reach.`;
	if (target.writeOnly)
		return `"${target.name}" is write-only; point-in-time recovery expires old backups and WAL, so its key must be able to delete.`;
	if (target.objectLock)
		return `"${target.name}" is immutable (object lock or a retention policy); point-in-time recovery must be able to expire old backups and WAL.`;
	return null;
}

function snapshotOf(target: BackupTargetView): BackupLocationSnapshot {
	const store = target.store;
	return {
		kind: target.kind,
		orgId: target.orgId,
		path: target.path,
		endpoint: target.kind === 'azure' || target.kind === 'gcs' ? (store?.endpoint ?? null) : target.endpoint,
		bucket: target.kind === 'azure' ? store?.kind === 'azure' ? store.container : null : target.kind === 'gcs' && store?.kind === 'gcs' ? store.bucket : target.bucket,
		account: store?.kind === 'azure' ? store.account : null,
		region: target.region,
		pathPrefix: target.kind === 'azure' || target.kind === 'gcs' ? (store?.pathPrefix ?? '') : target.pathPrefix,
	};
}

/**
 * The live view with the recorded location laid over it. Credentials and write-only stay live (the
 * row is the only place they exist); the Azure/GCS `store` follows the snapshot so a target whose
 * endpoint changed does not move a backup.
 */
function targetWithSnapshot(live: BackupTargetView, snapshot: BackupLocationSnapshot): BackupTargetView {
	const target: BackupTargetView = {
		...live,
		path: snapshot.path ?? live.path,
		endpoint: snapshot.endpoint !== undefined ? snapshot.endpoint : live.endpoint,
		bucket: snapshot.bucket ?? live.bucket,
		pathPrefix: snapshot.pathPrefix ?? live.pathPrefix,
	};
	if (live.store?.kind === 'azure' && snapshot.kind === 'azure')
		return {
			...target,
			store: {
				...live.store,
				account: snapshot.account ?? live.store.account,
				container: snapshot.bucket ?? live.store.container,
				endpoint: snapshot.endpoint !== undefined ? snapshot.endpoint : live.store.endpoint,
				pathPrefix: snapshot.pathPrefix ?? live.store.pathPrefix,
			},
		};
	if (live.store?.kind === 'gcs' && snapshot.kind === 'gcs')
		return {
			...target,
			store: {
				...live.store,
				bucket: snapshot.bucket ?? live.store.bucket,
				endpoint: snapshot.endpoint !== undefined ? snapshot.endpoint : live.store.endpoint,
				pathPrefix: snapshot.pathPrefix ?? live.store.pathPrefix,
			},
		};
	return target;
}

/** What makes two locations the same place: kind, directory or endpoint+bucket, and prefix. */
function locationIdentity(snapshot: BackupLocationSnapshot): string {
	const prefix = (snapshot.pathPrefix ?? '').replace(/^\/+|\/+$/g, '');
	// A share target is a local directory on the share's mount point (0150): the same place.
	if (snapshot.kind === 'local' || snapshot.kind === 'share') return `local|${(snapshot.path ?? '').replace(/\/+$/, '')}|${prefix}`;
	if (snapshot.kind === 'azure')
		return `azure|${snapshot.account ?? ''}|${snapshot.bucket ?? ''}|${(snapshot.endpoint ?? '').replace(/\/+$/, '')}|${prefix}`;
	if (snapshot.kind === 'gcs')
		return `gcs|${(snapshot.endpoint ?? 'https://storage.googleapis.com').replace(/\/+$/, '')}|${snapshot.bucket ?? ''}|${prefix}`;
	if (snapshot.kind === 's3')
		return `s3|${(snapshot.endpoint ?? `aws:${snapshot.region ?? 'us-east-1'}`).replace(/\/+$/, '')}|${snapshot.bucket ?? ''}|${prefix}`;
	return 'platform';
}

/** Human-readable exact object location for a recorded backup. */
export function locationUri(snapshot: BackupLocationSnapshot, key: string, platformKind: string): string {
	const prefix = (snapshot.pathPrefix ?? '').replace(/^\/+|\/+$/g, '');
	const keyed = prefix ? `${prefix}/${key}` : key;
	if (snapshot.kind === 'local' || snapshot.kind === 'share') return `file://${join(snapshot.path ?? '/', keyed)}`;
	if (snapshot.kind === 's3') {
		const where = snapshot.endpoint ?? `AWS ${snapshot.region ?? 'us-east-1'}`;
		return `s3://${snapshot.bucket ?? '?'}/${keyed} (${where})`;
	}
	if (snapshot.kind === 'azure') {
		const where = snapshot.endpoint ?? 'Azure Blob Storage';
		return `azure://${snapshot.account ?? '?'}/${snapshot.bucket ?? '?'}/${keyed} (${where})`;
	}
	if (snapshot.kind === 'gcs') {
		const where = snapshot.endpoint ?? 'Google Cloud Storage';
		return `gs://${snapshot.bucket ?? '?'}/${keyed} (${where})`;
	}
	return `${PLATFORM_STORE_NAME} (${platformKind}): ${key}`;
}

function shareNotMountedMessage(target: BackupTargetView): string {
	const name = target.share?.name ?? target.path ?? 'the share';
	return (
		`Network share "${name}" is not mounted on this control plane's node (${target.path}), so backup target "${target.name}" cannot be used. ` +
		'Mount it on that node in System → Disks & shares → Network shares.'
	);
}

function parseStoredCredentials(secret: string): ObjectStoreCredentials {
	let raw: unknown;
	try {
		raw = JSON.parse(secret);
	} catch {
		throw new ValidationError('This backup target has an unreadable stored credential.');
	}
	return objectStoreCredentialsSchema.parse(raw);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export const LOCAL_BACKUP_TARGET_ID = LOCAL_DEFAULT_ID;
