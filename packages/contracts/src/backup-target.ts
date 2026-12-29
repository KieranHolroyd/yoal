import * as z from 'zod';
import { bucketNameSchema } from './object-storage.ts';
import { SLUG_PATTERN } from './slugs.ts';
import { azureAccountSchema, azureContainerSchema, gcsBucketSchema, objectStoreTargetSchema } from './object-store-target.ts';

/**
 * Backup targets (plan 05, docs/BACKUPS.md).
 *
 * A target is where platform and managed-data backups are written: a local directory or any
 * S3-compatible bucket (R2, RustFS, MinIO, Garage, Backblaze, Wasabi). The platform stores one
 * default plus optional per-org overrides; resolution is resource → org → platform → local.
 *
 * Secrets live in the target row, sealed with the org key. They are write-only to every surface:
 * `BackupTargetView` has no secret field, and only create/update accept credentials. A one-time
 * `BackupTargetCredentials` reveal is a separate, audited action — it is not a view.
 */

export const BACKUP_TARGET_ID_PREFIX = 'bt_';

/**
 * `azure` and `gcs` (HA-PLAN W3) are API kinds only. In the database they are rows with
 * `kind = 's3'` (an object store; the 0019 CHECK allows only `local`/`s3`) and `store_kind` set
 * (0120), so no table rebuild was needed. Each is refused while its `OBJECT_STORE_*` flag is off.
 *
 * `share` (D291) is a folder on a network share (System → Disks & shares → Network shares). It is a `local` row
 * with `share_id` set (0150): the control plane writes it through the share's mount at
 * `/mnt/yoal-shares/<share>`, and a pre-0150 control plane sees an ordinary local directory.
 */
export const backupTargetKinds = ['local', 'share', 's3', 'azure', 'gcs'] as const;
export type BackupTargetKind = (typeof backupTargetKinds)[number];

export const backupTargetStatuses = ['pending', 'ok', 'failed'] as const;
export type BackupTargetStatus = (typeof backupTargetStatuses)[number];

export const backupTargetNameSchema = z
	.string()
	.trim()
	.min(3)
	.max(40)
	.regex(SLUG_PATTERN, 'Use lowercase letters, digits and single hyphens; start and end with a letter or digit.')
	.refine((name) => !name.includes('--'), 'Double hyphens are not allowed.');

/** A local target must be an absolute, normalized path the `yoal` user can own. */
export const backupTargetLocalPathSchema = z
	.string()
	.trim()
	.min(2)
	.max(300)
	.refine((value) => value.startsWith('/'), 'Use an absolute path, such as /var/lib/yoal/backups.')
	.refine((value) => value !== '/' && !value.endsWith('/'), 'Use a directory below "/", without a trailing slash.')
	.refine((value) => /^[A-Za-z0-9._/-]+$/.test(value), 'Use only letters, digits, ".", "_", "-" and "/".')
	.refine(
		(value) => !value.split('/').some((part, index) => (index > 0 && part === '') || part === '.' || part === '..'),
		'Use a normalized path, without "//", "." or "..".',
	);

/** `https://…` or `http://…` only; credentials never belong in the URL. */
export const backupTargetEndpointSchema = z
	.string()
	.trim()
	.max(300)
	.url()
	.refine((value) => {
		try {
			const url = new URL(value);
			return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
		} catch {
			return false;
		}
	}, 'Use an http(s) endpoint without a username or password.');

/**
 * Prefix under which backups are written. Relative to the bucket/root, normalized, and without
 * a leading slash so a target can never escape it or collide with the bucket root.
 */
export const backupTargetPathPrefixSchema = z
	.string()
	.trim()
	.max(300)
	.refine((value) => !value.startsWith('/'), 'The path prefix is relative to the bucket/root.')
	.refine((value) => !value.endsWith('/'), 'Drop the trailing slash from the path prefix.')
	.refine((value) => /^[A-Za-z0-9._/-]*$/.test(value), 'Use only letters, digits, ".", "_", "-" and "/".')
	.refine(
		(value) => value === '' || !value.split('/').some((part) => part === '' || part === '.' || part === '..'),
		'The path prefix cannot contain empty, "." or ".." segments.',
	);

export const backupTargetRegionSchema = z
	.string()
	.trim()
	.min(1)
	.max(63)
	.regex(/^[a-z0-9-]+$/, 'Use a region like us-east-1.');

const accessKeyIdSchema = z
	.string()
	.trim()
	.min(3)
	.max(128)
	.refine((value) => !/\s/.test(value), 'Access key ids cannot contain whitespace.');

const secretAccessKeySchema = z
	.string()
	.min(8)
	.max(512)
	.refine((value) => !/[\r\n]/.test(value), 'Secret access keys cannot contain line breaks.');

const localTargetCreateSchema = z
	.strictObject({
		name: backupTargetNameSchema,
		kind: z.literal('local'),
		/** Directory the control plane/agent owns; files are written 0600. */
		path: backupTargetLocalPathSchema,
		/** Write-only targets keep PutObject/ListBucket and hold no delete permission. */
		writeOnly: z.boolean().default(false),
	})
	.describe('A directory on the control-plane host.');

/** A share name (System → Disks & shares → Network shares) or its `shr_` id. */
const backupTargetShareRefSchema = z.string().trim().min(1).max(100);

const shareTargetCreateSchema = z
	.strictObject({
		name: backupTargetNameSchema,
		kind: z.literal('share'),
		/** The network share, by name or id. It must be read-write and mounted on the control plane's node. */
		share: backupTargetShareRefSchema,
		/** Folder inside the share. An org target must sit inside its grant's path prefix. */
		pathPrefix: backupTargetPathPrefixSchema.default('yoal/backups'),
		writeOnly: z.boolean().default(false),
	})
	.describe('A folder on a network share (SMB or NFS) mounted on the control plane.');

const s3TargetCreateSchema = z
	.strictObject({
		name: backupTargetNameSchema,
		kind: z.literal('s3'),
		/** Omit for AWS S3; required for R2/RustFS/MinIO/Garage and other compatible endpoints. */
		endpoint: backupTargetEndpointSchema.optional(),
		bucket: bucketNameSchema,
		region: backupTargetRegionSchema.default('us-east-1'),
		pathPrefix: backupTargetPathPrefixSchema.default('yoal/backups'),
		/** RustFS, MinIO and most self-hosted endpoints need path-style addressing. */
		forcePathStyle: z.boolean().default(true),
		accessKeyId: accessKeyIdSchema,
		secretAccessKey: secretAccessKeySchema,
		/** No DeleteObject; retention GC uses a separate privileged path. */
		writeOnly: z.boolean().default(false),
		/** Bucket object lock keeps artifacts immutable for the retention period. */
		objectLock: z.boolean().default(false),
	})
	.describe('An S3-compatible bucket.');

const azureTargetCreateSchema = z
	.strictObject({
		name: backupTargetNameSchema,
		kind: z.literal('azure'),
		account: azureAccountSchema,
		container: azureContainerSchema,
		/** Omit for Azure; set for Azurite or a sovereign cloud. */
		endpoint: backupTargetEndpointSchema.optional(),
		pathPrefix: backupTargetPathPrefixSchema.default('yoal/backups'),
		/** The storage account's shared key, or a container-scoped SAS token (exactly one). */
		accountKey: z.string().min(16).max(512).optional(),
		sasToken: z.string().min(16).max(2048).optional(),
		writeOnly: z.boolean().default(false),
		/** A container immutability policy keeps artifacts immutable for the retention period. */
		immutable: z.boolean().default(false),
	})
	.refine((input) => (input.accountKey === undefined) !== (input.sasToken === undefined), {
		message: 'Give either an account key or a SAS token.',
		path: ['accountKey'],
	})
	.describe('An Azure Blob Storage container (YOAL_FEATURE_OBJECT_STORE_AZURE).');

const gcsTargetCreateSchema = z
	.strictObject({
		name: backupTargetNameSchema,
		kind: z.literal('gcs'),
		bucket: gcsBucketSchema,
		/** Omit for Google Cloud; set for an emulator. */
		endpoint: backupTargetEndpointSchema.optional(),
		pathPrefix: backupTargetPathPrefixSchema.default('yoal/backups'),
		/** A service-account key file (JSON). */
		serviceAccountJson: z.string().min(20).max(16_384),
		writeOnly: z.boolean().default(false),
		/** A bucket retention policy keeps artifacts immutable for the retention period. */
		immutable: z.boolean().default(false),
	})
	.describe('A Google Cloud Storage bucket (YOAL_FEATURE_OBJECT_STORE_GCS).');

/** Create a target. Credentials are accepted here and sealed; they never reappear in a view. */
export const backupTargetCreateSchema = z.discriminatedUnion('kind', [
	localTargetCreateSchema,
	shareTargetCreateSchema,
	s3TargetCreateSchema,
	azureTargetCreateSchema,
	gcsTargetCreateSchema,
]);
export type BackupTargetCreate = z.input<typeof backupTargetCreateSchema>;

/**
 * Update a target in place. `kind` is immutable: create a new target and re-point schedules.
 * Omit a credential to keep the stored one; supply it to rotate.
 */
export const backupTargetUpdateSchema = z
	.strictObject({
		name: backupTargetNameSchema.optional(),
		path: backupTargetLocalPathSchema.optional(),
		endpoint: backupTargetEndpointSchema.nullable().optional(),
		bucket: bucketNameSchema.optional(),
		region: backupTargetRegionSchema.optional(),
		pathPrefix: backupTargetPathPrefixSchema.optional(),
		forcePathStyle: z.boolean().optional(),
		writeOnly: z.boolean().optional(),
		objectLock: z.boolean().optional(),
		accessKeyId: accessKeyIdSchema.optional(),
		secretAccessKey: secretAccessKeySchema.optional(),
	})
	.refine((input) => Object.keys(input).length > 0, 'Nothing to update.');
export type BackupTargetUpdate = z.infer<typeof backupTargetUpdateSchema>;

/** What `testConnection()` did and found. Null capability fields mean "not supported/unknown". */
export const backupTargetTestResultSchema = z
	.strictObject({
		ok: z.boolean(),
		checkedAt: z.string(),
		message: z.string().max(2000),
		/** Round-trip latency of the probe, when the target supports one. */
		latencyMs: z.number().int().nonnegative().nullable().default(null),
		versioning: z.boolean().nullable().default(null),
		objectLock: z.boolean().nullable().default(null),
	})
	.describe('Result of a target connection check; contains no credentials.');
export type BackupTargetTestResult = z.infer<typeof backupTargetTestResultSchema>;

/**
 * A target as every surface renders it. There is deliberately no `accessKeyId` or
 * `secretAccessKey` field: list/get/test responses never include credentials.
 */
export const backupTargetViewSchema = z
	.strictObject({
		id: z.string().min(1).max(100),
		/** Null means the platform default target. */
		orgId: z.string().nullable(),
		name: z.string(),
		kind: z.enum(backupTargetKinds),
		/** Local target directory (for a share, its mount point); null for object stores. */
		path: z.string().nullable(),
		/** S3 endpoint; null means the AWS default for `region`. */
		endpoint: z.string().nullable(),
		bucket: z.string().nullable(),
		region: z.string().nullable(),
		pathPrefix: z.string(),
		forcePathStyle: z.boolean(),
		writeOnly: z.boolean(),
		objectLock: z.boolean(),
		/** Whether a sealed credential exists. Never the credential itself. */
		hasCredentials: z.boolean(),
		/**
		 * HA-PLAN W3: the target as a credential-free object-store target; null for `local`. Optional
		 * so views built before W3 still parse.
		 */
		store: objectStoreTargetSchema.nullable().optional(),
		/** D291: the network share a `share` target lives on; null otherwise. Optional so older views parse. */
		share: z
			.strictObject({
				id: z.string(),
				name: z.string(),
				protocol: z.enum(['nfs', 'smb']),
				/** SMB 3 encryption on the wire. */
				encrypt: z.boolean(),
			})
			.nullable()
			.optional(),
		status: z.enum(backupTargetStatuses),
		lastCheckedAt: z.string().nullable(),
		lastError: z.string().max(2000).nullable(),
		lastTest: backupTargetTestResultSchema.nullable(),
		createdAt: z.string(),
		updatedAt: z.string(),
	})
	.describe('Backup target view; secrets are never included.');
export type BackupTargetView = z.infer<typeof backupTargetViewSchema>;

/**
 * One-time credential reveal after create or rotate. This is an audited action, not a view:
 * the secret is returned once and never stored in a list/get response.
 */
export interface BackupTargetCredentials {
	targetId: string;
	name: string;
	kind: BackupTargetKind;
	accessKeyId: string;
	secretAccessKey: string;
	endpoint: string | null;
	bucket: string | null;
	region: string | null;
	note: string;
}

/**
 * Why a target applies (D255). In resolution order: `request` (named by this call), `resource`
 * (the database, volume or cluster's own choice), `org-service` / `org-default` (the org's default
 * for this service / for every service), `org` (the org's oldest target, the rule before D255),
 * then the same three at platform level, and `local` (no target: the platform object store).
 */
export const backupTargetSources = [
	'request',
	'resource',
	'org-service',
	'org-default',
	'org',
	'platform-service',
	'platform-default',
	'platform',
	'local',
] as const;
export type BackupTargetSource = (typeof backupTargetSources)[number];

/**
 * The services whose backups go to a backup target (D255). `databases`: logical dumps (and the final
 * dump of a move). `pitr`: pgBackRest repositories, object stores and network shares (D291). `app-volumes`: volume
 * snapshots (and relocation copies). `kubernetes`: cluster datastore snapshots. The control plane's
 * own database is replicated by Litestream to the bucket in System → System backups, not to a target.
 */
export const backupServices = ['databases', 'pitr', 'app-volumes', 'kubernetes'] as const;
export type BackupService = (typeof backupServices)[number];

/** A default applies to one service, or to every service (`all`). */
export const backupDefaultServices = ['all', ...backupServices] as const;
export type BackupDefaultService = (typeof backupDefaultServices)[number];

export const backupServiceLabels: Record<BackupDefaultService, string> = {
	all: 'Every service',
	databases: 'Database backups',
	pitr: 'Point-in-time recovery',
	'app-volumes': 'App volume snapshots',
	kubernetes: 'Kubernetes snapshots',
};

/** A target named by id (`bt_…`) or name. */
export const backupTargetRefSchema = z.string().trim().min(1).max(100);

/** Set (`target`) or clear (`target: null`) one default. `platform` sets the platform default. */
export const backupTargetDefaultSetSchema = z.strictObject({
	service: z.enum(backupDefaultServices),
	target: backupTargetRefSchema.nullable(),
	platform: z.boolean().default(false),
});
export type BackupTargetDefaultSet = z.input<typeof backupTargetDefaultSetSchema>;

export interface BackupTargetDefaultView {
	service: BackupDefaultService;
	scope: 'org' | 'platform';
	targetId: string;
	/** Null when the target was deleted (a forced delete clears defaults, so only a race shows this). */
	targetName: string | null;
	updatedAt: string;
}

/**
 * Where the next backup of a service or resource goes. `targetId` null is the platform object store
 * (no target configured anywhere), or for PITR the yoal.env repository.
 */
export const backupTargetChoiceViewSchema = z.strictObject({
	targetId: z.string().nullable(),
	targetName: z.string(),
	kind: z.enum([...backupTargetKinds, 'platform']),
	source: z.enum(backupTargetSources),
});
export type BackupTargetChoiceView = z.infer<typeof backupTargetChoiceViewSchema>;

/** One service's effective location for this org. */
export interface BackupServiceLocationView extends BackupTargetChoiceView {
	service: BackupService;
}

/** `GET /api/v1/backup-targets/defaults`. */
export interface BackupLocationsView {
	defaults: BackupTargetDefaultView[];
	effective: BackupServiceLocationView[];
}

/**
 * A resource's own choice: a target id or name, or null to follow the defaults again. Used by the
 * database backup policy, the app-volume update and the cluster update.
 */
export const backupTargetChoiceSchema = backupTargetRefSchema.nullable();

export interface BackupTargetResolution {
	target: BackupTargetView;
	source: BackupTargetSource;
}
