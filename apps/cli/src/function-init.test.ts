import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { functionBindingTypes } from '../../../packages/contracts/src/function.ts';
import { buildFunctionBundle, type ManifestBinding } from './function-bundle.ts';
import {
	ENV_FILE,
	ENV_TYPE_BY_BINDING,
	INIT_BINDINGS,
	envDeclarations,
	jsonValueType,
	parseInitBindings,
	renderEnvFile,
	scaffoldFunction,
} from './function-init.ts';

const repoRoot = join(import.meta.dir, '../../..');
let dir = '';

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-function-init-'));
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

async function cli(args: string[], cwd: string) {
	const child = Bun.spawn([process.execPath, join(import.meta.dir, 'main.ts'), ...args], {
		cwd,
		env: { ...process.env, YOAL_CONFIG_DIR: join(dir, 'config'), YOAL_URL: '', YOAL_TOKEN: '', YOAL_PROFILE: '' },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const code = await child.exited;
	return { code, stdout: await new Response(child.stdout).text(), stderr: await new Response(child.stderr).text() };
}

function typecheck(project: string): { exitCode: number; output: string } {
	const result = Bun.spawnSync([join(repoRoot, 'node_modules/.bin/tsc'), '-p', project], { cwd: project });
	return { exitCode: result.exitCode, output: `${result.stdout.toString()}${result.stderr.toString()}` };
}

describe('env types (D334)', () => {
	test('every contract binding kind has an env type, and nothing else', () => {
		expect(Object.keys(ENV_TYPE_BY_BINDING).sort()).toEqual([...functionBindingTypes].sort());
	});

	test('every Yoal.* type the CLI names is declared in the bindings package', () => {
		const declarations = envDeclarations();
		for (const type of Object.values(ENV_TYPE_BY_BINDING)) {
			if (!type?.startsWith('Yoal.')) continue;
			const name = type.slice('Yoal.'.length);
			expect(declarations).toMatch(new RegExp(`(interface|type) ${name}\\b`));
		}
	});

	test('JSON vars get a structural type', () => {
		expect(jsonValueType({ limits: { max: 5 }, tags: ['a', 'b'], on: true, none: null })).toBe(
			'{ limits: { max: number }; tags: string[]; on: boolean; none: null }',
		);
		expect(jsonValueType([1, 'x'])).toBe('Array<number | string>');
		expect(jsonValueType({ 'not-an-identifier': 1 })).toBe('{ "not-an-identifier": number }');
	});

	test('renderEnvFile leaves cache out of Env and turns on caches.default', () => {
		const text = renderEnvFile([
			{ name: 'KV', type: 'kv' },
			{ name: 'EDGE', type: 'cache' },
		] satisfies ManifestBinding[]);
		expect(text).toContain('\tKV: Yoal.KVNamespace;');
		expect(text).not.toMatch(/\tEDGE: /);
		expect(text).toContain('readonly default: Cache;');
	});
});

describe('yoal function init (D335)', () => {
	test('parses binding kinds, aliases and custom names', () => {
		expect(parseInitBindings(['kv,d1', 'secret:STRIPE_KEY', 'do'])).toEqual([
			{ kind: 'kv', name: 'KV' },
			{ kind: 'd1', name: 'DB' },
			{ kind: 'secret', name: 'STRIPE_KEY' },
			{ kind: 'durable-object', name: 'COUNTER' },
		]);
		expect(() => parseInitBindings(['vectorize'])).toThrow('Unknown binding kind');
		expect(() => parseInitBindings(['kv:my-kv'])).toThrow('identifiers');
	});

	test('a scaffold with every binding type-checks against its own env file', async () => {
		const project = join(dir, 'all');
		const result = await cli(['function', 'init', 'all-bindings', '--dir', project, '--binding', Object.keys(INIT_BINDINGS).join(',')], dir);
		expect(result.stderr).toBe('');
		expect(result.code).toBe(0);
		expect(result.stdout).toContain('yoal deploy');
		const check = typecheck(project);
		expect(check.output).toBe('');
		expect(check.exitCode).toBe(0);
	}, 60_000);

	test('the default scaffold type-checks, bundles and maps like a deploy', async () => {
		const project = join(dir, 'plain');
		const result = await cli(['function', 'init', 'plain-fn', '--dir', project], dir);
		expect(result.code).toBe(0);
		expect(typecheck(project).exitCode).toBe(0);

		const built = await buildFunctionBundle({ config: { path: join(project, 'wrangler.jsonc'), format: 'jsonc' } });
		try {
			expect(built.manifest.main).toBe('index.js');
			expect(built.manifest.bindings).toEqual([{ name: 'GREETING', type: 'text', value: 'Hello from plain-fn' }]);
		} finally {
			await built.cleanup();
		}
	}, 60_000);

	test('every scaffolded wrangler.jsonc is accepted by the deploy bundler', async () => {
		const scaffold = scaffoldFunction({ name: 'bundled', bindings: parseInitBindings([Object.keys(INIT_BINDINGS).join(',')]) });
		const project = join(dir, 'bundled');
		for (const [path, content] of Object.entries(scaffold.files)) await Bun.write(join(project, path), content);
		const built = await buildFunctionBundle({ config: { path: join(project, 'wrangler.jsonc'), format: 'jsonc' } });
		try {
			const types = built.manifest.bindings.map((binding) => binding.type).sort();
			expect(types).toEqual(
				['ai', 'analytics_engine', 'assets', 'auth', 'cache', 'd1', 'durable_object', 'hyperdrive', 'kv', 'queue', 'r2', 'text'].sort(),
			);
			expect(built.manifest.triggers.queues).toEqual([{ queue: 'bundled-jobs' }]);
		} finally {
			await built.cleanup();
		}
	}, 60_000);

	test('init refuses to overwrite, and --force overwrites', async () => {
		const project = join(dir, 'again');
		expect((await cli(['function', 'init', 'again-fn', '--dir', project], dir)).code).toBe(0);
		const second = await cli(['function', 'init', 'again-fn', '--dir', project], dir);
		expect(second.code).toBe(1);
		expect(second.stderr).toContain('--force');
		expect((await cli(['function', 'init', 'again-fn', '--dir', project, '--force'], dir)).code).toBe(0);
	});

	test('init rejects a name that is not a project slug', async () => {
		const result = await cli(['function', 'init', 'Bad_Name'], dir);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('not a valid project slug');
	});

	test('yoal function types regenerates the env file from wrangler.jsonc', async () => {
		const project = join(dir, 'types');
		expect((await cli(['function', 'init', 'types-fn', '--dir', project], dir)).code).toBe(0);
		const configPath = join(project, 'wrangler.jsonc');
		const config = (await readFile(configPath, 'utf8'))
			.replace('"compatibility_date"', '"kv_namespaces": [{ "binding": "SESSIONS" }],\n\t"compatibility_date"')
			.replace('"GREETING": "Hello from types-fn"', '"GREETING": "Hello from types-fn",\n\t\t"LIMITS": { "max": 3 }');
		await Bun.write(configPath, config);
		const result = await cli(['function', 'types'], project);
		expect(result.code).toBe(0);
		const env = await readFile(join(project, ENV_FILE), 'utf8');
		expect(env.includes('\tLIMITS: { max: number };')).toBe(true);
		expect(env).toContain('\tSESSIONS: Yoal.KVNamespace;');
		expect(env).toContain('from wrangler.jsonc');
	});
});
