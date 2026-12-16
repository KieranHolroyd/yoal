import * as z from 'zod';
import { buildStatuses } from './build.ts';
import { placementSpecSchema } from './cluster.ts';
import { databaseEngines, databaseStatuses, databaseVariants } from './database.ts';
import { domainKinds, domainStatuses } from './domain.ts';
import { logLevels, logSources, logStreams } from './log.ts';
import { accessModes, deployLevels } from './model.ts';
import { storageEngines, storageStatuses } from './object-storage.ts';

/**
 * Response shapes of the main REST resources, for the OpenAPI document (docs/API.md §OpenAPI,
 * D342). The services return TypeScript views; these schemas describe them for clients. Each one
 * is checked against its view type (`api-routes.test.ts`, core's `api-views.test.ts`), so a field
 * renamed in a view fails the type check instead of drifting silently. A schema may list fewer
 * fields than its view (database and storage views are large); every field it lists must match.
 */

const iso = z.string().describe('ISO 8601 timestamp');

export const projectViewSchema = z.object({
	id: z.string(),
	slug: z.string(),
	name: z.string(),
	runtime: z.string(),
	level: z.literal(deployLevels).describe('Deploy level: 1 static, 2 process/function, 3 container, 4 compose'),
	placement: z.string(),
	placementSpec: placementSpecSchema.nullable(),
	productionDeploymentId: z.string().nullable(),
	productionUrl: z.string(),
	previewPattern: z.string(),
	productionAccess: z.string(),
	previewAccess: z.string(),
	productionAccessPolicyId: z.string().nullable(),
	previewAccessPolicyId: z.string().nullable(),
	productionPasswordSet: z.boolean(),
	previewPasswordSet: z.boolean(),
	createdAt: iso,
	deletedAt: iso.nullable(),
	purgeAt: iso.nullable(),
});

export const deploymentViewSchema = z.object({
	id: z.string(),
	shortId: z.string(),
	projectId: z.string(),
	projectSlug: z.string(),
	status: z.string(),
	runtime: z.string(),
	release: z.object({ sha256: z.string(), sizeBytes: z.number(), fileCount: z.number(), precompressed: z.boolean() }),
	environmentId: z.string().nullable(),
	environmentSlug: z.string(),
	environmentName: z.string(),
	host: z.string(),
	previewUrl: z.string(),
	productionUrl: z.string(),
	isProduction: z.boolean(),
	pinned: z.boolean(),
	message: z.string().nullable(),
	createdAt: iso,
	activatedAt: iso.nullable(),
});

export const buildViewSchema = z.object({
	id: z.string(),
	projectId: z.string(),
	projectSlug: z.string(),
	status: z.enum(buildStatuses),
	ref: z.string(),
	commitSha: z.string().nullable(),
	commitMessage: z.string().nullable(),
	releaseSha256: z.string().nullable(),
	deploymentId: z.string().nullable(),
	error: z.string().nullable(),
	logTail: z.string().nullable().describe('Tail of the build log; `?log=full` or GET /builds/:id for all of it'),
	createdAt: iso,
	startedAt: iso.nullable(),
	finishedAt: iso.nullable(),
});

export const environmentViewSchema = z.object({
	id: z.string(),
	projectId: z.string(),
	projectSlug: z.string(),
	name: z.string(),
	slug: z.string(),
	isProduction: z.boolean(),
	access: z.enum(accessModes),
	accessPolicyId: z.string().nullable(),
	passwordSet: z.boolean(),
	host: z.string(),
	deploymentId: z.string().nullable(),
	createdAt: iso,
});

export const domainViewSchema = z.object({
	id: z.string(),
	projectId: z.string(),
	projectSlug: z.string(),
	hostname: z.string(),
	kind: z.enum(domainKinds),
	status: z.enum(domainStatuses),
	verification: z.object({ recordName: z.string(), recordValue: z.string() }).nullable(),
	redirectWww: z.boolean(),
	wwwHostname: z.string().nullable(),
	lastCheckedAt: iso.nullable(),
	lastError: z.string().nullable(),
	createdAt: iso,
	verifiedAt: iso.nullable(),
});

/** Secret metadata. Values are write-only and never appear in any response (D18). */
export const secretViewSchema = z.object({
	id: z.string(),
	name: z.string(),
	type: z.enum(['secret', 'env']),
	version: z.number().int(),
	projectId: z.string().nullable(),
	createdAt: iso,
});

/** The main fields of a managed database; the full view also carries stats, backups and access. */
export const databaseViewSchema = z.object({
	id: z.string(),
	name: z.string(),
	engine: z.enum(databaseEngines),
	engineLabel: z.string(),
	version: z.string(),
	variant: z.enum(databaseVariants),
	status: z.enum(databaseStatuses),
	message: z.string().nullable(),
	nodeId: z.string(),
	nodeName: z.string().nullable(),
	primaryGeneration: z.number().int(),
	replicaCount: z.number().int(),
	standbyRegion: z.string().nullable(),
	memoryMb: z.number(),
	cpus: z.number(),
	storageMb: z.number(),
	sizeBytes: z.number().nullable(),
	databaseName: z.string(),
	username: z.string(),
	statsAt: iso.nullable(),
	createdAt: iso,
	updatedAt: iso,
	deletedAt: iso.nullable(),
	purgeAt: iso.nullable(),
});

/** The main fields of an object storage instance; the full view adds buckets, keys and STS. */
export const storageViewSchema = z.object({
	id: z.string(),
	name: z.string(),
	engine: z.enum(storageEngines),
	engineLabel: z.string(),
	version: z.string(),
	status: z.enum(storageStatuses),
	message: z.string().nullable(),
	nodeId: z.string(),
	nodeName: z.string().nullable(),
	memoryMb: z.number(),
	cpus: z.number(),
	storageMb: z.number(),
	usedBytes: z.number().nullable(),
	objects: z.number().nullable(),
	public: z.boolean(),
	publicUrl: z.string().nullable(),
	internalEndpoint: z.object({ process: z.string(), container: z.string() }),
	region: z.string(),
	statsAt: iso.nullable(),
	createdAt: iso,
	updatedAt: iso,
	deletedAt: iso.nullable(),
	purgeAt: iso.nullable(),
});

export const logEventViewSchema = z.object({
	seq: z.number().int().describe('Monotonic position; `after` reads forward from it'),
	ts: z.number().int().describe('Epoch milliseconds'),
	source: z.enum(logSources),
	stream: z.enum(logStreams),
	level: z.enum(logLevels),
	message: z.string(),
	projectId: z.string(),
	deploymentId: z.string().nullable(),
	buildId: z.string().nullable(),
});

/** `GET /projects/:slug/logs`: the legacy `lines`, the raw `events`, tail `cursor` and `nextCursor`. */
export const projectLogsResponseSchema = z.object({
	lines: z.array(
		z.object({
			timestamp: iso,
			level: z.enum(logLevels),
			stream: z.enum(logStreams),
			source: z.enum(logSources),
			message: z.string(),
		}),
	),
	events: z.array(logEventViewSchema),
	cursor: z.number().int().describe('`seq` of the last event; pass as `after` to tail'),
	hasMore: z.boolean(),
	nextCursor: z.string().nullable().describe('Opaque; continues in the direction this page read'),
	note: z.string().optional(),
});

/** `{ ok: true }` answers. */
export const okResponseSchema = z.object({ ok: z.literal(true) });
