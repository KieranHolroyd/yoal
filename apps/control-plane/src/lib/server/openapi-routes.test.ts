import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { apiRoutes } from '@yoal/contracts';

/**
 * Every operation in the OpenAPI route registry (D342) has a handler: a SvelteKit route file whose
 * directories match the path and that exports the method, or a branch of the `[...path]` catch-all.
 */
const v1 = join(import.meta.dir, '../../routes/api/v1');
const catchAll = readFileSync(join(v1, '[...path]/+server.ts'), 'utf8');

function routeFile(path: string): string {
	const dirs = path
		.split('/')
		.filter(Boolean)
		.map((segment) => segment.replace(/^\{(.+)\}$/, '[$1]'));
	return join(v1, ...dirs, '+server.ts');
}

describe('OpenAPI registry ↔ routes', () => {
	for (const route of apiRoutes)
		test(`${route.method.toUpperCase()} ${route.path}`, () => {
			const file = routeFile(route.path);
			if (existsSync(file)) {
				const source = readFileSync(file, 'utf8');
				const method = route.method.toUpperCase();
				expect(new RegExp(`export const ${method}\\b|export const \\w+ = .*\\b${method}\\b|${method} = handler|event\\.request\\.method === '${method}'`).test(source) || source.includes(`export const ${method} =`)).toBe(true);
				return;
			}
			// Served by the catch-all: its first segment must have a branch there.
			const first = route.path.split('/')[1]!;
			expect(catchAll).toContain(`segments[0] === '${first}'`);
		});

	test('the OpenAPI document route exists', () => {
		expect(existsSync(join(v1, '../openapi.json/+server.ts'))).toBe(true);
	});
});
