import * as z from 'zod';
import { apiErrorSchema } from './api-error.ts';
import { apiErrorStatus, apiRoutes, type ApiRoute } from './api-routes.ts';
import {
	buildViewSchema,
	databaseViewSchema,
	deploymentViewSchema,
	domainViewSchema,
	environmentViewSchema,
	logEventViewSchema,
	okResponseSchema,
	projectViewSchema,
	secretViewSchema,
	storageViewSchema,
} from './api-views.ts';
import { cronRunViewSchema, cronScheduleViewSchema } from './cron-schedule.ts';
import { jobRunViewSchema } from './job.ts';
import { pageQuerySchema } from './pagination.ts';

/**
 * OpenAPI 3.1 from the route registry (docs/API.md §OpenAPI, D342), with Zod 4's own JSON Schema
 * output (OpenAPI 3.1 schemas are JSON Schema 2020-12). The document is deterministic: the
 * committed snapshot (`docs/openapi.json`) must equal `generateOpenApiDocument()`, and
 * `bun run openapi:snapshot` rewrites it after an intended change.
 */

type JsonSchema = Record<string, unknown>;

export interface OpenApiDocument {
	openapi: '3.1.0';
	info: { title: string; version: string; description: string };
	servers: Array<{ url: string; description?: string }>;
	security: Array<Record<string, string[]>>;
	tags: Array<{ name: string }>;
	paths: Record<string, Record<string, unknown>>;
	components: {
		schemas: Record<string, JsonSchema>;
		securitySchemes: Record<string, unknown>;
		headers: Record<string, unknown>;
	};
}

/** The REST API's own version, not the platform release: it changes only with the contract. */
export const OPENAPI_API_VERSION = '1.0.0';

/** Named response schemas, so views appear once under `components.schemas`. */
const NAMED_VIEWS: ReadonlyArray<[string, z.ZodType]> = [
	['ApiError', apiErrorSchema],
	['Project', projectViewSchema],
	['Deployment', deploymentViewSchema],
	['Build', buildViewSchema],
	['Environment', environmentViewSchema],
	['Domain', domainViewSchema],
	['Secret', secretViewSchema],
	['Database', databaseViewSchema],
	['Storage', storageViewSchema],
	['CronSchedule', cronScheduleViewSchema],
	['CronRun', cronRunViewSchema],
	['JobRun', jobRunViewSchema],
	['LogEvent', logEventViewSchema],
	['Ok', okResponseSchema],
];

const pascal = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);

/** Drop `$schema`/`$id`, the closed-object marker (views may grow), and hoist local `$defs`. */
function tidy(id: string, schema: JsonSchema, into: Record<string, JsonSchema>): JsonSchema {
	const { $schema: _schema, $id: _id, $defs, ...rest } = schema;
	let text = JSON.stringify(rest);
	if ($defs && typeof $defs === 'object') {
		for (const [name, def] of Object.entries($defs as Record<string, JsonSchema>)) {
			const hoisted = `${id}_${name}`;
			into[hoisted] = def;
			text = text.split(`"#/$defs/${name}"`).join(`"#/components/schemas/${hoisted}"`);
		}
	}
	return JSON.parse(text) as JsonSchema;
}

function convert(entries: ReadonlyArray<[string, z.ZodType]>, io: 'input' | 'output'): Record<string, JsonSchema> {
	const registry = z.registry<{ id: string }>();
	for (const [id, schema] of entries) registry.add(schema, { id });
	const { schemas } = z.toJSONSchema(registry, {
		io,
		uri: (id) => `#/components/schemas/${id}`,
		unrepresentable: 'any',
		override: (ctx) => {
			// Response views are documented open: a client must ignore fields it does not know.
			if (io === 'output' && ctx.jsonSchema.additionalProperties === false) delete ctx.jsonSchema.additionalProperties;
		},
	});
	const out: Record<string, JsonSchema> = {};
	for (const [id] of entries) out[id] = tidy(id, schemas[id] as JsonSchema, out);
	return out;
}

/** Path/query parameters from a Zod object, one per property. */
function parameters(schema: z.ZodObject | undefined, where: 'path' | 'query'): unknown[] {
	if (!schema) return [];
	const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as {
		properties?: Record<string, JsonSchema>;
		required?: string[];
	};
	return Object.entries(json.properties ?? {}).map(([name, property]) => {
		const { description, ...rest } = property;
		return {
			name,
			in: where,
			required: where === 'path' || (json.required ?? []).includes(name),
			...(typeof description === 'string' ? { description } : {}),
			schema: rest,
		};
	});
}

/** Every code a route can answer, grouped by status: the route's own plus the common ones. */
function errorCodes(route: ApiRoute): Map<number, string[]> {
	const codes = new Set<string>(['unauthorized', 'internal']);
	if (route.permission) codes.add('forbidden');
	if (route.body) codes.add('invalid_json').add('validation');
	if (route.paginated) codes.add('invalid_cursor');
	for (const code of route.errors ?? []) codes.add(code);
	const byStatus = new Map<number, string[]>();
	for (const code of codes) {
		const status = apiErrorStatus[code];
		if (!status) throw new Error(`openapi: ${route.operationId} names unknown error code "${code}"`);
		byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
	}
	return new Map([...byStatus.entries()].sort(([a], [b]) => a - b));
}

/** Check the registry's own invariants; the generator refuses an inconsistent one. */
export function validateApiRoutes(routes: readonly ApiRoute[] = apiRoutes): string[] {
	const problems: string[] = [];
	const ids = new Set<string>();
	const keys = new Set<string>();
	for (const route of routes) {
		if (ids.has(route.operationId)) problems.push(`duplicate operationId ${route.operationId}`);
		ids.add(route.operationId);
		const key = `${route.method} ${route.path}`;
		if (keys.has(key)) problems.push(`duplicate route ${key}`);
		keys.add(key);
		const names = [...route.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!);
		const declared = Object.keys(route.params?.shape ?? {});
		for (const name of names) if (!declared.includes(name)) problems.push(`${route.operationId}: {${name}} has no params entry`);
		for (const name of declared) if (!names.includes(name)) problems.push(`${route.operationId}: param ${name} is not in the path`);
		if (route.body && route.method === 'get') problems.push(`${route.operationId}: GET with a body`);
	}
	return problems;
}

export function generateOpenApiDocument(routes: readonly ApiRoute[] = apiRoutes): OpenApiDocument {
	const problems = validateApiRoutes(routes);
	if (problems.length) throw new Error(`openapi: invalid route registry:\n${problems.join('\n')}`);

	const responseEntries: Array<[string, z.ZodType]> = [...NAMED_VIEWS];
	const requestEntries: Array<[string, z.ZodType]> = [];
	const responseIds = new Map<z.ZodType, string>(NAMED_VIEWS.map(([id, schema]) => [schema, id]));
	const requestIds = new Map<z.ZodType, string>();
	for (const route of routes) {
		if (!responseIds.has(route.response)) {
			const id = `${pascal(route.operationId)}Response`;
			responseIds.set(route.response, id);
			responseEntries.push([id, route.response]);
		}
		if (route.body && !requestIds.has(route.body)) {
			const id = `${pascal(route.operationId)}Request`;
			requestIds.set(route.body, id);
			requestEntries.push([id, route.body]);
		}
	}
	const schemas = { ...convert(responseEntries, 'output'), ...convert(requestEntries, 'input') };

	const paths: OpenApiDocument['paths'] = {};
	const tags: string[] = [];
	for (const route of routes) {
		if (!tags.includes(route.tag)) tags.push(route.tag);
		const status = route.status ?? 200;
		const responses: Record<string, unknown> = {
			[String(status)]: {
				description: route.summary,
				headers: { 'x-request-id': { $ref: '#/components/headers/RequestId' } },
				content: { 'application/json': { schema: { $ref: `#/components/schemas/${responseIds.get(route.response)}` } } },
			},
		};
		for (const [errorStatus, codes] of errorCodes(route))
			responses[String(errorStatus)] = {
				description: codes.map((code) => `\`${code}\``).join(', '),
				headers: { 'x-request-id': { $ref: '#/components/headers/RequestId' } },
				content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
			};
		const description = [
			route.description,
			route.permission === 'platform-admin'
				? 'Platform admins only.'
				: route.permission
					? `Needs \`${route.permission}\`.`
					: 'Any signed-in caller.',
		]
			.filter(Boolean)
			.join('\n\n');
		const operation: Record<string, unknown> = {
			operationId: route.operationId,
			tags: [route.tag],
			summary: route.summary,
			description,
			'x-yoal-permission': route.permission,
			parameters: [
				...parameters(route.params, 'path'),
				...parameters(route.query, 'query'),
				...(route.paginated ? parameters(pageQuerySchema, 'query') : []),
			],
			...(route.body
				? {
						requestBody: {
							required: true,
							content: { 'application/json': { schema: { $ref: `#/components/schemas/${requestIds.get(route.body)}` } } },
						},
					}
				: {}),
			responses,
		};
		if (!(operation.parameters as unknown[]).length) delete operation.parameters;
		paths[route.path] ??= {};
		paths[route.path]![route.method] = operation;
	}

	return {
		openapi: '3.1.0',
		info: {
			title: 'Yoal REST API',
			version: OPENAPI_API_VERSION,
			description:
				'The documented core of Yoal’s REST API v1 (docs/API.md lists every route). Errors share one envelope (`ApiError`); lists that page take `?limit=&cursor=` and answer `nextCursor`.',
		},
		servers: [{ url: '/api/v1', description: 'This control plane' }],
		security: [{ bearerAuth: [] }, { sessionCookie: [] }],
		tags: tags.map((name) => ({ name })),
		paths,
		components: {
			schemas,
			securitySchemes: {
				bearerAuth: { type: 'http', scheme: 'bearer', description: 'An API key: `Authorization: Bearer yoal_…`.' },
				sessionCookie: {
					type: 'apiKey',
					in: 'cookie',
					name: '__Host-yoal.session_token',
					description: 'The dashboard session (mutations also need `Origin`).',
				},
			},
			headers: {
				RequestId: { description: 'This request’s id; error bodies repeat it as `requestId`.', schema: { type: 'string' } },
			},
		},
	};
}
