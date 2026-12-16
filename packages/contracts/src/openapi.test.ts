import { describe, expect, test } from 'bun:test';
import * as z from 'zod';
import { apiRoutes } from './api-routes.ts';
import {
	buildViewSchema,
	databaseViewSchema,
	domainViewSchema,
	environmentViewSchema,
	logEventViewSchema,
	storageViewSchema,
} from './api-views.ts';
import type { BuildView } from './build.ts';
import type { DatabaseView } from './database.ts';
import type { DomainView } from './domain.ts';
import type { EnvironmentView } from './environment.ts';
import type { LogEventView } from './log.ts';
import type { StorageView } from './object-storage.ts';
import { generateOpenApiDocument, validateApiRoutes } from './openapi.ts';

/**
 * Every field a view schema documents must exist on the service's view with the same type, so the
 * OpenAPI document cannot drift from what the API returns (D342). `tsc` fails on a mismatch.
 */
type Documents<View, Schema extends z.ZodType> = View extends z.output<Schema> ? true : false;
const viewChecks: [
	Documents<BuildView, typeof buildViewSchema>,
	Documents<EnvironmentView, typeof environmentViewSchema>,
	Documents<DomainView, typeof domainViewSchema>,
	Documents<DatabaseView, typeof databaseViewSchema>,
	Documents<StorageView, typeof storageViewSchema>,
	Documents<LogEventView, typeof logEventViewSchema>,
] = [true, true, true, true, true, true];

const snapshotFile = new URL('../../../docs/openapi.json', import.meta.url);

describe('OpenAPI document (D342)', () => {
	test('view schemas match the service views', () => {
		expect(viewChecks.every(Boolean)).toBe(true);
	});

	test('the route registry is consistent', () => {
		expect(validateApiRoutes()).toEqual([]);
	});

	test('the committed snapshot matches the registry (run `bun run openapi:snapshot` after an intended change)', async () => {
		const committed = await Bun.file(snapshotFile).json();
		expect(JSON.parse(JSON.stringify(generateOpenApiDocument()))).toEqual(committed);
	});

	test('every $ref resolves and every operation answers the error envelope', () => {
		const document = generateOpenApiDocument();
		const text = JSON.stringify(document);
		for (const [, ref] of text.matchAll(/"\$ref":"([^"]+)"/g)) {
			const [, section, name] = /^#\/components\/(schemas|headers)\/(.+)$/.exec(ref!) ?? [];
			expect(section && name && (document.components as Record<string, Record<string, unknown>>)[section]![name]).toBeTruthy();
		}
		for (const [path, item] of Object.entries(document.paths))
			for (const [method, operation] of Object.entries(item as Record<string, { responses: Record<string, { content: unknown }> }>)) {
				expect(Object.keys(operation.responses)).toContain('401');
				expect(JSON.stringify(operation.responses['500'])).toContain('#/components/schemas/ApiError');
				expect(`${method} ${path}`).toBeTruthy();
			}
	});

	test('covers the main v1 resources', () => {
		const tags = new Set(apiRoutes.map((route) => route.tag));
		for (const tag of ['Projects', 'Deployments', 'Builds', 'Environments', 'Domains', 'Secrets', 'Databases', 'Storage', 'Cron', 'Logs'])
			expect(tags.has(tag)).toBe(true);
		const document = generateOpenApiDocument();
		expect(document.openapi).toBe('3.1.0');
		const list = document.paths['/projects/{slug}/deployments']!.get as { parameters: Array<{ name: string }> };
		expect(list.parameters.map((parameter) => parameter.name)).toEqual(['slug', 'limit', 'cursor']);
	});

	test('the registry refuses a path parameter without a schema', () => {
		const broken = [{ ...apiRoutes[0]!, path: '/projects/{slug}' as const }];
		expect(validateApiRoutes(broken)).toEqual(['whoami: {slug} has no params entry']);
		expect(() => generateOpenApiDocument(broken)).toThrow(/invalid route registry/);
	});
});
