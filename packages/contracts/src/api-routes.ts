import * as z from 'zod';
import { deployFilesSchema, projectCreateSchema, projectUpdateSchema, promoteSchema, setAccessSchema } from './api.ts';
import {
	buildViewSchema,
	databaseViewSchema,
	deploymentViewSchema,
	domainViewSchema,
	environmentViewSchema,
	okResponseSchema,
	projectLogsResponseSchema,
	projectViewSchema,
	secretViewSchema,
	storageViewSchema,
} from './api-views.ts';
import { buildCreateSchema } from './build.ts';
import { cronRunStatuses, cronRunViewSchema, cronScheduleCreateSchema, cronScheduleUpdateSchema, cronScheduleViewSchema } from './cron-schedule.ts';
import { databaseCreateSchema, databaseUpdateSchema } from './database.ts';
import { domainCreateSchema } from './domain.ts';
import { environmentCreateSchema, environmentUpdateSchema } from './environment.ts';
import { haTimelineViewSchema } from './ha-observability.ts';
import { jobRunViewSchema } from './job.ts';
import { logLevels, logSources } from './log.ts';
import { storageCreateSchema, storageUpdateSchema } from './object-storage.ts';
import { pageInfoSchema } from './pagination.ts';

/**
 * The REST route registry (docs/API.md §OpenAPI, D342): one entry per documented operation, with
 * its method, path, permission, request and response schemas and the error codes it answers.
 * `generateOpenApiDocument` turns it into the OpenAPI 3.1 document served at
 * `GET /api/openapi.json`; a snapshot test fails when the two drift, and a control-plane test
 * checks that every path here has a route behind it.
 *
 * Paths are relative to `/api/v1` and use `{param}` with the same names as the SvelteKit route
 * directories (`[slug]` → `{slug}`).
 */

export const apiMethods = ['get', 'post', 'put', 'patch', 'delete'] as const;
export type ApiMethod = (typeof apiMethods)[number];

export interface ApiRoute {
	/** Unique, stable, camelCase. Clients generate method names from it. */
	operationId: string;
	method: ApiMethod;
	path: `/${string}`;
	tag: string;
	summary: string;
	description?: string;
	/**
	 * Permission the caller needs (`resource:action`), `platform-admin` for platform-admin routes,
	 * or null when any signed-in principal may call it.
	 */
	permission: string | null;
	/** Path parameters; every `{name}` in `path` must have a key here. */
	params?: z.ZodObject;
	query?: z.ZodObject;
	body?: z.ZodType;
	/** JSON answer on success. */
	response: z.ZodType;
	/** Success status (default 200). */
	status?: 200 | 201 | 202;
	/** Adds `?limit=&cursor=` and the 400 `invalid_cursor` answer (docs/API.md §Pagination). */
	paginated?: boolean;
	/** Error codes beyond the ones every route can answer (401, 403, 500). */
	errors?: readonly string[];
}

/** HTTP status for each error code the registry names. */
export const apiErrorStatus: Record<string, number> = {
	bad_request: 400,
	invalid_json: 400,
	invalid_cursor: 400,
	unauthorized: 401,
	forbidden: 403,
	step_up_required: 403,
	not_found: 404,
	method_not_allowed: 405,
	conflict: 409,
	gone: 410,
	precondition_failed: 412,
	payload_too_large: 413,
	validation: 422,
	quota_exceeded: 422,
	rate_limited: 429,
	internal: 500,
	not_implemented: 501,
	unavailable: 503,
};

// ------------------------------------------------------------------ shared pieces

const slugParam = z.object({ slug: z.string().describe('Project slug') });
const truthy = z.enum(['1', 'true']);
const listOf = <K extends string, T extends z.ZodType>(key: K, item: T) => z.object({ [key]: z.array(item) } as { [P in K]: z.ZodArray<T> });
const pageOf = <K extends string, T extends z.ZodType>(key: K, item: T) =>
	z.object({ [key]: z.array(item), nextCursor: pageInfoSchema.shape.nextCursor } as { [P in K]: z.ZodArray<T> } & { nextCursor: typeof pageInfoSchema.shape.nextCursor });
const wrap = <K extends string, T extends z.ZodType>(key: K, item: T) => z.object({ [key]: item } as { [P in K]: T });

/** A deployment's detail view: the list fields plus serving hosts, node, author and spec. */
const deploymentDetailSchema = deploymentViewSchema.extend({
	previewHost: z.string(),
	serving: z.array(
		z.object({ host: z.string(), url: z.string(), environmentSlug: z.string(), environmentName: z.string(), isProduction: z.boolean() }),
	),
	node: z.object({ id: z.string(), name: z.string() }).nullable(),
	createdBy: z.object({ id: z.string(), name: z.string().nullable(), email: z.string().nullable() }),
	promotedAt: z.string().nullable(),
});

const secretSetSchema = z.object({
	name: z.string().min(1).describe('Variable name'),
	value: z.string().describe('Write-only; never returned'),
	projectId: z.string().nullable().optional().describe('Project scope; omitted or null is org-wide'),
	type: z.enum(['secret', 'env']).optional().describe('`env` is a plain, readable variable'),
});

const auditEntrySchema = z.looseObject({
	id: z.string(),
	orgId: z.string(),
	action: z.string(),
	resource: z.string().nullable(),
	result: z.string(),
	createdAt: z.number().int().describe('Epoch milliseconds'),
});

const logSearchResponseSchema = z.looseObject({
	records: z.array(z.looseObject({})),
	cursor: z.object({ older: z.string().nullable(), newer: z.string().nullable() }),
	nextCursor: z.string().nullable(),
	engine: z.string(),
	warnings: z.array(z.object({ code: z.string(), message: z.string() })),
	elapsedMs: z.number(),
});

const whoamiSchema = z.object({
	user: z.object({ id: z.string(), role: z.string(), orgId: z.string(), kind: z.string() }),
	permissions: z.array(z.string()),
	platform: z.string(),
	contentDomain: z.string(),
});

// ------------------------------------------------------------------ the registry

export const apiRoutes: readonly ApiRoute[] = [
	// --- session
	{
		operationId: 'whoami',
		method: 'get',
		path: '/whoami',
		tag: 'Session',
		summary: 'The caller, its org and effective permissions',
		permission: null,
		response: whoamiSchema,
	},

	// --- projects
	{
		operationId: 'listProjects',
		method: 'get',
		path: '/projects',
		tag: 'Projects',
		summary: 'List projects',
		permission: 'project:read',
		query: z.object({ trash: truthy.optional().describe('`1` lists the trash instead') }),
		response: listOf('projects', projectViewSchema),
	},
	{
		operationId: 'createProject',
		method: 'post',
		path: '/projects',
		tag: 'Projects',
		summary: 'Create a project',
		permission: 'project:create',
		body: projectCreateSchema,
		response: projectViewSchema,
		status: 201,
		errors: ['validation', 'conflict', 'quota_exceeded'],
	},
	{
		operationId: 'getProject',
		method: 'get',
		path: '/projects/{slug}',
		tag: 'Projects',
		summary: 'Get a project',
		permission: 'project:read',
		params: slugParam,
		response: projectViewSchema,
		errors: ['not_found'],
	},
	{
		operationId: 'updateProject',
		method: 'patch',
		path: '/projects/{slug}',
		tag: 'Projects',
		summary: 'Update or rename a project',
		description: 'A new `slug` renames the project; the old slug redirects for 30 days.',
		permission: 'project:update',
		params: slugParam,
		body: projectUpdateSchema.extend({ slug: projectCreateSchema.shape.slug }),
		response: projectViewSchema,
		errors: ['not_found', 'validation', 'conflict'],
	},
	{
		operationId: 'deleteProject',
		method: 'delete',
		path: '/projects/{slug}',
		tag: 'Projects',
		summary: 'Move a project to the trash (restorable for 7 days)',
		permission: 'project:delete',
		params: slugParam,
		response: z.object({ ok: z.literal(true), restorable: z.literal(true), purgeAfterDays: z.number().int() }),
		errors: ['not_found'],
	},
	{
		operationId: 'restoreProject',
		method: 'post',
		path: '/projects/{slug}/restore',
		tag: 'Projects',
		summary: 'Restore a trashed project',
		permission: 'project:update',
		params: slugParam,
		response: projectViewSchema,
		errors: ['not_found', 'conflict', 'quota_exceeded'],
	},
	{
		operationId: 'setProjectAccess',
		method: 'post',
		path: '/projects/{slug}/access',
		tag: 'Projects',
		summary: 'Set production or preview access',
		permission: 'project:update',
		params: slugParam,
		body: setAccessSchema,
		response: projectViewSchema,
		errors: ['not_found', 'validation'],
	},

	// --- deployments
	{
		operationId: 'deployFiles',
		method: 'post',
		path: '/projects/{slug}/deploy',
		tag: 'Deployments',
		summary: 'Deploy inline files',
		description: 'Up to 5 MB inline; larger sites use `POST /uploads`. `project` in the body is optional and must match the URL.',
		permission: 'deployment:create',
		params: slugParam,
		body: deployFilesSchema.partial({ project: true }),
		response: deploymentViewSchema,
		errors: ['not_found', 'validation', 'quota_exceeded', 'payload_too_large'],
	},
	{
		operationId: 'listDeployments',
		method: 'get',
		path: '/projects/{slug}/deployments',
		tag: 'Deployments',
		summary: 'List deployments, newest first',
		permission: 'deployment:read',
		params: slugParam,
		paginated: true,
		response: pageOf('deployments', deploymentViewSchema),
		errors: ['not_found'],
	},
	{
		operationId: 'getDeployment',
		method: 'get',
		path: '/projects/{slug}/deployments/{id}',
		tag: 'Deployments',
		summary: 'Get a deployment by id or short id',
		permission: 'deployment:read',
		params: slugParam.extend({ id: z.string().describe('Deployment id or short id') }),
		response: deploymentDetailSchema,
		errors: ['not_found'],
	},
	{
		operationId: 'deleteDeployment',
		method: 'delete',
		path: '/projects/{slug}/deployments/{id}',
		tag: 'Deployments',
		summary: 'Delete a deployment',
		permission: 'deployment:delete',
		params: slugParam.extend({ id: z.string() }),
		response: okResponseSchema,
		errors: ['not_found', 'conflict'],
	},
	{
		operationId: 'pinDeployment',
		method: 'post',
		path: '/projects/{slug}/deployments/{id}/pin',
		tag: 'Deployments',
		summary: 'Pin or unpin a deployment (pinned ones are never pruned)',
		permission: 'deployment:promote',
		params: slugParam.extend({ id: z.string() }),
		body: z.object({ pinned: z.boolean().default(true) }),
		response: deploymentViewSchema,
		errors: ['not_found'],
	},
	{
		operationId: 'promoteDeployment',
		method: 'post',
		path: '/projects/{slug}/promote',
		tag: 'Deployments',
		summary: 'Point production at a deployment',
		permission: 'deployment:promote',
		params: slugParam,
		body: promoteSchema,
		response: deploymentViewSchema,
		errors: ['not_found', 'validation', 'conflict'],
	},
	{
		operationId: 'rollbackDeployment',
		method: 'post',
		path: '/projects/{slug}/rollback',
		tag: 'Deployments',
		summary: 'Roll production back to the previous deployment',
		permission: 'deployment:rollback',
		params: slugParam,
		response: deploymentViewSchema,
		errors: ['not_found', 'conflict'],
	},

	// --- builds
	{
		operationId: 'listBuilds',
		method: 'get',
		path: '/projects/{slug}/builds',
		tag: 'Builds',
		summary: 'List builds, newest first',
		permission: 'build:read',
		params: slugParam,
		query: z.object({ log: z.literal('full').optional().describe('Include each build’s full log instead of its tail') }),
		paginated: true,
		response: pageOf('builds', buildViewSchema),
		errors: ['not_found'],
	},
	{
		operationId: 'createBuild',
		method: 'post',
		path: '/projects/{slug}/builds',
		tag: 'Builds',
		summary: 'Queue a git build',
		permission: 'build:create',
		params: slugParam,
		body: buildCreateSchema,
		response: buildViewSchema,
		status: 201,
		errors: ['not_found', 'validation', 'conflict'],
	},
	{
		operationId: 'getBuild',
		method: 'get',
		path: '/projects/{slug}/builds/{id}',
		tag: 'Builds',
		summary: 'Get a build with its full log',
		permission: 'build:read',
		params: slugParam.extend({ id: z.string() }),
		response: buildViewSchema,
		errors: ['not_found'],
	},
	{
		operationId: 'cancelBuild',
		method: 'post',
		path: '/projects/{slug}/builds/{id}/cancel',
		tag: 'Builds',
		summary: 'Cancel a queued or running build',
		permission: 'build:cancel',
		params: slugParam.extend({ id: z.string() }),
		response: buildViewSchema,
		errors: ['not_found', 'conflict'],
	},

	// --- environments
	{
		operationId: 'listEnvironments',
		method: 'get',
		path: '/projects/{slug}/environments',
		tag: 'Environments',
		summary: 'List a project’s environments (production is always present)',
		permission: 'project:read',
		params: slugParam,
		response: listOf('environments', environmentViewSchema),
		errors: ['not_found'],
	},
	{
		operationId: 'createEnvironment',
		method: 'post',
		path: '/projects/{slug}/environments',
		tag: 'Environments',
		summary: 'Create a named environment',
		permission: 'project:update',
		params: slugParam,
		body: environmentCreateSchema,
		response: environmentViewSchema,
		status: 201,
		errors: ['not_found', 'validation', 'conflict'],
	},
	{
		operationId: 'updateEnvironment',
		method: 'patch',
		path: '/projects/{slug}/environments/{env}',
		tag: 'Environments',
		summary: 'Rename an environment or change its access',
		permission: 'project:update',
		params: slugParam.extend({ env: z.string().describe('Environment slug') }),
		body: environmentUpdateSchema,
		response: environmentViewSchema,
		errors: ['not_found', 'validation'],
	},
	{
		operationId: 'deleteEnvironment',
		method: 'delete',
		path: '/projects/{slug}/environments/{env}',
		tag: 'Environments',
		summary: 'Delete an environment once its deployments are gone',
		permission: 'project:update',
		params: slugParam.extend({ env: z.string() }),
		response: okResponseSchema,
		errors: ['not_found', 'conflict'],
	},
	{
		operationId: 'promoteEnvironment',
		method: 'post',
		path: '/projects/{slug}/environments/{env}/promote',
		tag: 'Environments',
		summary: 'Point one environment at a deployment',
		permission: 'deployment:promote',
		params: slugParam.extend({ env: z.string() }),
		body: z.object({ deploymentId: z.string().min(1).max(64).describe('Deployment id or short id') }),
		response: z.looseObject({}),
		errors: ['not_found', 'validation', 'conflict'],
	},

	// --- domains
	{
		operationId: 'listDomains',
		method: 'get',
		path: '/domains',
		tag: 'Domains',
		summary: 'List custom domains',
		permission: 'domain:read',
		query: z.object({ project: z.string().optional().describe('Only this project’s domains') }),
		response: listOf('domains', domainViewSchema),
	},
	{
		operationId: 'createDomain',
		method: 'post',
		path: '/domains',
		tag: 'Domains',
		summary: 'Add a custom domain; the answer carries the TXT record to create',
		permission: 'domain:create',
		body: domainCreateSchema,
		response: domainViewSchema,
		status: 201,
		errors: ['not_found', 'validation', 'conflict'],
	},
	{
		operationId: 'getDomain',
		method: 'get',
		path: '/domains/{id}',
		tag: 'Domains',
		summary: 'Get a custom domain',
		permission: 'domain:read',
		params: z.object({ id: z.string() }),
		response: domainViewSchema,
		errors: ['not_found'],
	},
	{
		operationId: 'deleteDomain',
		method: 'delete',
		path: '/domains/{id}',
		tag: 'Domains',
		summary: 'Remove a custom domain (and its managed DNS records)',
		permission: 'domain:delete',
		params: z.object({ id: z.string() }),
		response: okResponseSchema,
		errors: ['not_found'],
	},
	{
		operationId: 'checkDomain',
		method: 'post',
		path: '/domains/{id}/check',
		tag: 'Domains',
		summary: 'Re-check a domain’s TXT and address records',
		permission: 'domain:read',
		params: z.object({ id: z.string() }),
		response: z.looseObject({}),
		errors: ['not_found'],
	},

	// --- secrets
	{
		operationId: 'listSecrets',
		method: 'get',
		path: '/secrets',
		tag: 'Secrets',
		summary: 'List secret and variable metadata (values are never returned)',
		permission: 'secret:read-metadata',
		response: listOf('secrets', secretViewSchema),
	},
	{
		operationId: 'setSecret',
		method: 'post',
		path: '/secrets',
		tag: 'Secrets',
		summary: 'Create a secret, or a new version of an existing one',
		description: 'Needs `secret:create` for a new name and `secret:update` for a new version of a live one.',
		permission: 'secret:create',
		body: secretSetSchema,
		response: secretViewSchema,
		status: 201,
		errors: ['validation'],
	},
	{
		operationId: 'deleteSecret',
		method: 'delete',
		path: '/secrets/{id}',
		tag: 'Secrets',
		summary: 'Delete a secret',
		permission: 'secret:delete',
		params: z.object({ id: z.string() }),
		response: okResponseSchema,
		errors: ['not_found'],
	},

	// --- databases
	{
		operationId: 'listDatabases',
		method: 'get',
		path: '/databases',
		tag: 'Databases',
		summary: 'List managed databases',
		permission: 'database:read',
		query: z.object({ includeDeleted: truthy.optional().describe('`1` adds the trash') }),
		response: listOf('databases', databaseViewSchema),
	},
	{
		operationId: 'createDatabase',
		method: 'post',
		path: '/databases',
		tag: 'Databases',
		summary: 'Create a managed database',
		permission: 'database:create',
		body: databaseCreateSchema,
		response: wrap('database', databaseViewSchema),
		status: 201,
		errors: ['validation', 'conflict', 'quota_exceeded'],
	},
	{
		operationId: 'getDatabase',
		method: 'get',
		path: '/databases/{name}',
		tag: 'Databases',
		summary: 'Get a managed database',
		permission: 'database:read',
		params: z.object({ name: z.string() }),
		query: z.object({ includeDeleted: truthy.optional() }),
		response: wrap('database', databaseViewSchema),
		errors: ['not_found'],
	},
	{
		operationId: 'updateDatabase',
		method: 'patch',
		path: '/databases/{name}',
		tag: 'Databases',
		summary: 'Resize, upgrade or tune a database',
		permission: 'database:update',
		params: z.object({ name: z.string() }),
		body: databaseUpdateSchema,
		response: wrap('database', databaseViewSchema),
		errors: ['not_found', 'validation', 'conflict'],
	},
	{
		operationId: 'deleteDatabase',
		method: 'delete',
		path: '/databases/{name}',
		tag: 'Databases',
		summary: 'Move a database to the trash, or purge a trashed one (`?purge=1`)',
		permission: 'database:delete',
		params: z.object({ name: z.string() }),
		query: z.object({ purge: truthy.optional() }),
		response: z.union([wrap('database', databaseViewSchema), okResponseSchema]),
		errors: ['not_found', 'conflict'],
	},

	// --- object storage
	{
		operationId: 'listStorage',
		method: 'get',
		path: '/storage',
		tag: 'Storage',
		summary: 'List object storage instances',
		permission: 'storage:read',
		query: z.object({ includeDeleted: truthy.optional() }),
		response: listOf('storage', storageViewSchema),
	},
	{
		operationId: 'createStorage',
		method: 'post',
		path: '/storage',
		tag: 'Storage',
		summary: 'Create an object storage instance',
		permission: 'storage:create',
		body: storageCreateSchema,
		response: wrap('storage', storageViewSchema),
		status: 201,
		errors: ['validation', 'conflict', 'quota_exceeded'],
	},
	{
		operationId: 'getStorage',
		method: 'get',
		path: '/storage/{name}',
		tag: 'Storage',
		summary: 'Get an object storage instance',
		permission: 'storage:read',
		params: z.object({ name: z.string() }),
		query: z.object({ includeDeleted: truthy.optional() }),
		response: wrap('storage', storageViewSchema),
		errors: ['not_found'],
	},
	{
		operationId: 'updateStorage',
		method: 'patch',
		path: '/storage/{name}',
		tag: 'Storage',
		summary: 'Resize or reconfigure object storage',
		permission: 'storage:update',
		params: z.object({ name: z.string() }),
		body: storageUpdateSchema,
		response: wrap('storage', storageViewSchema),
		errors: ['not_found', 'validation', 'conflict'],
	},
	{
		operationId: 'deleteStorage',
		method: 'delete',
		path: '/storage/{name}',
		tag: 'Storage',
		summary: 'Move object storage to the trash, or purge a trashed one (`?purge=1`)',
		permission: 'storage:delete',
		params: z.object({ name: z.string() }),
		query: z.object({ purge: truthy.optional() }),
		response: z.union([wrap('storage', storageViewSchema), okResponseSchema]),
		errors: ['not_found', 'conflict'],
	},

	// --- cron
	{
		operationId: 'listCronSchedules',
		method: 'get',
		path: '/cron',
		tag: 'Cron',
		summary: 'List cron schedules',
		permission: 'cron:read',
		response: listOf('schedules', cronScheduleViewSchema),
	},
	{
		operationId: 'createCronSchedule',
		method: 'post',
		path: '/cron',
		tag: 'Cron',
		summary: 'Create a cron schedule',
		description: 'A signing `http` schedule returns its `signingSecret` once.',
		permission: 'cron:create',
		body: cronScheduleCreateSchema,
		response: wrap('schedule', cronScheduleViewSchema),
		status: 201,
		errors: ['validation', 'conflict', 'quota_exceeded'],
	},
	{
		operationId: 'getCronSchedule',
		method: 'get',
		path: '/cron/{name}',
		tag: 'Cron',
		summary: 'Get a cron schedule',
		permission: 'cron:read',
		params: z.object({ name: z.string() }),
		response: wrap('schedule', cronScheduleViewSchema),
		errors: ['not_found'],
	},
	{
		operationId: 'updateCronSchedule',
		method: 'patch',
		path: '/cron/{name}',
		tag: 'Cron',
		summary: 'Change a cron schedule',
		permission: 'cron:update',
		params: z.object({ name: z.string() }),
		body: cronScheduleUpdateSchema,
		response: wrap('schedule', cronScheduleViewSchema),
		errors: ['not_found', 'validation'],
	},
	{
		operationId: 'deleteCronSchedule',
		method: 'delete',
		path: '/cron/{name}',
		tag: 'Cron',
		summary: 'Delete a schedule and its run history',
		permission: 'cron:delete',
		params: z.object({ name: z.string() }),
		response: z.object({ deleted: z.literal(true) }),
		errors: ['not_found'],
	},
	{
		operationId: 'runCronSchedule',
		method: 'post',
		path: '/cron/{name}/run',
		tag: 'Cron',
		summary: 'Run a schedule now',
		permission: 'cron:update',
		params: z.object({ name: z.string() }),
		response: wrap('run', cronRunViewSchema),
		status: 202,
		errors: ['not_found', 'conflict'],
	},
	{
		operationId: 'listCronRuns',
		method: 'get',
		path: '/cron/{name}/runs',
		tag: 'Cron',
		summary: 'List a schedule’s runs, newest first',
		permission: 'cron:read',
		params: z.object({ name: z.string() }),
		query: z.object({ status: z.enum(cronRunStatuses).optional() }),
		paginated: true,
		response: pageOf('runs', cronRunViewSchema),
		errors: ['not_found'],
	},
	{
		operationId: 'getCronRun',
		method: 'get',
		path: '/cron/runs/{id}',
		tag: 'Cron',
		summary: 'Get one cron run',
		permission: 'cron:read',
		params: z.object({ id: z.string() }),
		response: wrap('run', cronRunViewSchema),
		errors: ['not_found'],
	},

	// --- jobs
	{
		operationId: 'listJobRuns',
		method: 'get',
		path: '/projects/{slug}/jobs/{name}/runs',
		tag: 'Jobs',
		summary: 'List one job’s runs, newest first',
		permission: 'project:read',
		params: slugParam.extend({ name: z.string().describe('Job name') }),
		paginated: true,
		response: pageOf('runs', jobRunViewSchema),
		errors: ['not_found'],
	},
	{
		operationId: 'listProjectJobRuns',
		method: 'get',
		path: '/projects/{slug}/jobs/runs',
		tag: 'Jobs',
		summary: 'List every job run of a project, newest first',
		permission: 'project:read',
		params: slugParam,
		query: z.object({ oneOff: truthy.optional().describe('Only one-off commands') }),
		paginated: true,
		response: pageOf('runs', jobRunViewSchema),
		errors: ['not_found'],
	},

	// --- logs
	{
		operationId: 'getProjectLogs',
		method: 'get',
		path: '/projects/{slug}/logs',
		tag: 'Logs',
		summary: 'Read a project’s runtime and build logs',
		description:
			'Without `after` or `cursor`: the newest page. `after=<seq>` reads forward (tailing). `nextCursor` continues in the direction the page read: older from a newest page, newer from a forward read.',
		permission: 'logs:read',
		params: slugParam,
		query: z.object({
			after: z.coerce.number().int().min(0).optional().describe('`seq` to read forward from'),
			source: z.enum(logSources).optional(),
			level: z.enum(logLevels).optional().describe('Minimum level'),
			buildId: z.string().optional(),
			deploymentId: z.string().optional(),
			q: z.string().optional().describe('Case-insensitive substring'),
		}),
		paginated: true,
		response: projectLogsResponseSchema,
		errors: ['not_found'],
	},
	{
		operationId: 'searchLogs',
		method: 'get',
		path: '/logs/search',
		tag: 'Logs',
		summary: 'Search log records across readable scopes',
		description: 'docs/LOGS.md §6–§7. `order=desc` pages older with `nextCursor`; `order=asc` pages newer. POST takes the same fields as JSON.',
		permission: 'logs:read',
		query: z.object({
			q: z.string().optional().describe('Log query'),
			scope: z.string().optional().describe('`kind:id`; repeatable'),
			range: z.string().optional().describe('`15m`, `1h`, `24h`, …'),
			from: z.string().optional(),
			to: z.string().optional(),
			limit: z.coerce.number().int().min(1).max(1000).optional(),
			cursor: z.string().optional().describe('`nextCursor` from the previous page, with the same `order`'),
			order: z.enum(['desc', 'asc']).optional(),
		}),
		response: logSearchResponseSchema,
		errors: ['validation', 'invalid_cursor'],
	},
	{
		operationId: 'listAudit',
		method: 'get',
		path: '/audit',
		tag: 'Audit',
		summary: 'Org audit entries, newest first',
		permission: 'project:read',
		query: z.object({
			action: z.string().optional(),
			resource: z.string().optional(),
			from: z.string().optional().describe('Date, ISO time or epoch ms'),
			to: z.string().optional().describe('A date covers the whole UTC day'),
		}),
		paginated: true,
		response: pageOf('entries', auditEntrySchema),
		errors: ['validation'],
	},

	// --- platform
	{
		operationId: 'getHaTimeline',
		method: 'get',
		path: '/ha/timeline',
		tag: 'High availability',
		summary: 'Failovers, switchovers and drills, newest first',
		permission: 'platform-admin',
		paginated: true,
		response: haTimelineViewSchema,
	},
];
