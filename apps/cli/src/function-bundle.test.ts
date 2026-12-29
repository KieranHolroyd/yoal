import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	buildFunctionBundle,
	type BuiltFunctionBundle,
	type ManifestBinding,
	mapWranglerBindings,
} from './function-bundle.ts';

let dir = '';
const built: BuiltFunctionBundle[] = [];

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-cli-fn-'));
	await mkdir(join(dir, 'src'), { recursive: true });
	await mkdir(join(dir, 'public', 'nested'), { recursive: true });
	await writeFile(join(dir, 'public', 'index.html'), '<h1>Hello</h1>');
	await writeFile(join(dir, 'public', 'nested', 'app.js'), 'console.log("asset")');
	await writeFile(join(dir, 'public', '.DS_Store'), 'junk');
	await writeFile(join(dir, 'src', 'index.ts'), WORKER_SOURCE);
});

afterEach(async () => {
	for (const bundle of built.splice(0)) await bundle.cleanup();
	await rm(dir, { recursive: true, force: true });
});

const WORKER_SOURCE = 'export default { fetch(): Response { return new Response("ok"); } };\n';

async function writeSource(files: Record<string, string | Uint8Array>): Promise<void> {
	for (const [name, data] of Object.entries(files)) {
		const path = join(dir, ...name.split('/'));
		await mkdir(join(path, '..'), { recursive: true });
		await writeFile(path, data);
	}
}

async function build(
	config: unknown,
	options: {
		files?: Record<string, string | Uint8Array>;
		projectSecrets?: string[];
		raw?: string;
		buildCommands?: Array<{ command: string; cwd: string }>;
		buildExitCode?: number;
	} = {},
): Promise<{ bundle: BuiltFunctionBundle }> {
	const configPath = join(dir, 'wrangler.jsonc');
	await writeFile(configPath, options.raw ?? JSON.stringify(config, null, 2));
	if (options.files) await writeSource(options.files);
	const bundle = await buildFunctionBundle({
		config: { path: configPath, format: 'jsonc' },
		projectSecrets: options.projectSecrets,
		runBuildCommand: async (command, cwd) => {
			options.buildCommands?.push({ command, cwd });
			return options.buildExitCode ?? 0;
		},
	});
	built.push(bundle);
	return { bundle };
}

function byName(bindings: ManifestBinding[]): Map<string, ManifestBinding> {
	return new Map(bindings.map((binding) => [binding.name, binding]));
}

const baseConfig = {
	name: 'demo-fn',
	main: 'src/index.ts',
	compatibility_date: '2026-10-01',
};

describe('buildFunctionBundle', () => {
	test('bundles main with the pinned bundler, splits rule modules out and writes the manifest outside the source', async () => {
		const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
		const { bundle } = await build(
			{
				...baseConfig,
				compatibility_flags: ['nodejs_compat'],
				triggers: { crons: ['*/5 * * * *'] },
			},
			{
				files: {
					'src/index.ts': [
						'import { helper } from "./helper";',
						'import notes from "./notes.txt";',
						'import page from "./page.html";',
						'import blob from "./blob.bin";',
						'import mod from "./mod.wasm";',
						'import { Buffer } from "node:buffer";',
						'import { EventEmitter } from "events";',
						'import { DurableObject } from "cloudflare:workers";',
						'export class Room extends DurableObject {}',
						'export default { fetch(): Response { return new Response(helper() + notes + page + String(blob) + String(mod) + Buffer.from("x") + String(EventEmitter)); } };',
					].join('\n'),
					'src/helper.ts': 'export const helper = (): string => "hi";\n',
					'src/notes.txt': 'hello',
					'src/page.html': '<p>hi</p>',
					'src/blob.bin': new Uint8Array([1, 2, 3]),
					'src/mod.wasm': wasm,
				},
			},
		);

		expect(bundle.manifest.version).toBe(1);
		expect(bundle.manifest.main).toBe('index.js');
		expect(bundle.manifest.compatibilityDate).toBe('2026-10-01');
		expect(bundle.manifest.compatibilityFlags).toEqual(['nodejs_compat']);
		expect(bundle.manifest.triggers).toEqual({ crons: ['*/5 * * * *'], queues: [] });
		const sha1 = (data: string | Uint8Array): string => createHash('sha1').update(data).digest('hex');
		const types = new Map(bundle.manifest.modules.map((module) => [module.name, module.type]));
		expect(types).toEqual(
			new Map([
				['index.js', 'esm'],
				[`${sha1('hello')}-notes.txt`, 'text'],
				[`${sha1('<p>hi</p>')}-page.html`, 'text'],
				[`${sha1(new Uint8Array([1, 2, 3]))}-blob.bin`, 'data'],
				[`${sha1(wasm)}-mod.wasm`, 'wasm'],
			]),
		);

		const code = await readFile(join(bundle.dir, 'index.js'), 'utf8');
		expect(code).toContain('"hi"');
		expect(code).toContain(`from "./${sha1('hello')}-notes.txt"`);
		expect(code).toContain('from "node:buffer"');
		expect(code).toContain('from "node:events"');
		expect(code).toContain('from "cloudflare:workers"');
		expect(code).toMatch(/export\s*\{[^}]*Room/);
		const indexModule = bundle.manifest.modules.find((module) => module.name === 'index.js')!;
		expect(indexModule.sha256).toBe(createHash('sha256').update(code).digest('hex'));
		expect(bundle.manifest.assets).toBeUndefined();

		const manifestOnDisk = JSON.parse(
			await readFile(join(bundle.dir, 'yoal-function.json'), 'utf8'),
		) as unknown;
		expect(manifestOnDisk).toEqual(bundle.manifest);
		await expect(stat(join(dir, 'yoal-function.json'))).rejects.toThrow();
		await expect(stat(join(dir, '.yoal-bundle'))).rejects.toThrow();
		expect(await readFile(join(bundle.dir, `${sha1(wasm)}-mod.wasm`))).toEqual(Buffer.from(wasm));
	});

	test('maps every supported wrangler binding, assets, secrets and yoal overrides', async () => {
		const { bundle } = await build(
			{
				...baseConfig,
				vars: { API_URL: 'https://api.example.com', CONFIG: { a: 1 } },
				kv_namespaces: [{ binding: 'CACHE', id: 'cf-kv-id' }],
				d1_databases: [{ binding: 'DB', database_name: 'app-db', database_id: 'cf-d1-id' }],
				r2_buckets: [{ binding: 'BUCKET', bucket_name: 'uploads', prefix: 'media/' }],
				durable_objects: { bindings: [{ name: 'ROOMS', class_name: 'Room' }] },
				hyperdrive: [{ binding: 'DB_CONN', id: 'cf-hyperdrive-id' }],
				analytics_engine_datasets: [{ binding: 'ANALYTICS', dataset: 'events' }],
				queues: { producers: [{ binding: 'JOBS', queue: 'jobs' }] },
				services: [
					{ binding: 'SELF', service: 'self', entrypoint: 'Api' },
					{ binding: 'WEB', service: 'web' },
				],
				triggers: { crons: ['0 * * * *'] },
				assets: { directory: './public/', run_worker_first: ['/api/*'] },
				yoal: {
					storage: { BUCKET: 'media' },
					hyperdrive: { DB_CONN: 'app-db' },
					secrets: ['EXTRA_KEY'],
					idleStopSeconds: 60,
					memoryMb: 256,
					cpus: 0.5,
					bindings: [{ name: 'API_URL', type: 'text', value: 'https://override.example.com' }],
				},
			},
			{ projectSecrets: ['PROJECT_KEY'] },
		);

		const bindings = byName(bundle.manifest.bindings);
		expect(bindings.get('API_URL')).toEqual({
			name: 'API_URL',
			type: 'text',
			value: 'https://override.example.com',
		});
		expect(bindings.get('CONFIG')).toEqual({ name: 'CONFIG', type: 'json', value: { a: 1 } });
		expect(bindings.get('CACHE')).toEqual({ name: 'CACHE', type: 'kv' });
		expect(bindings.get('DB')).toEqual({ name: 'DB', type: 'd1', database: 'app-db' });
		expect(bindings.get('BUCKET')).toEqual({
			name: 'BUCKET',
			type: 'r2',
			storage: 'media',
			bucket: 'uploads',
			prefix: 'media/',
		});
		expect(bindings.get('ROOMS')).toEqual({ name: 'ROOMS', type: 'durable_object', className: 'Room' });
		expect(bindings.get('DB_CONN')).toEqual({
			name: 'DB_CONN',
			type: 'hyperdrive',
			database: 'app-db',
		});
		expect(bindings.get('ANALYTICS')).toEqual({
			name: 'ANALYTICS',
			type: 'analytics_engine',
			dataset: 'events',
		});
		expect(bindings.get('JOBS')).toEqual({ name: 'JOBS', type: 'queue', queue: 'jobs' });
		expect(bindings.get('SELF')).toEqual({ name: 'SELF', type: 'service', entrypoint: 'Api' });
		expect(bindings.get('WEB')).toEqual({ name: 'WEB', type: 'app', project: 'web' });
		expect(bindings.get('ASSETS')).toEqual({ name: 'ASSETS', type: 'assets' });
		expect(bindings.get('PROJECT_KEY')).toEqual({ name: 'PROJECT_KEY', type: 'secret' });
		expect(bindings.get('EXTRA_KEY')).toEqual({ name: 'EXTRA_KEY', type: 'secret' });

		expect(bundle.manifest.assets).toEqual({ directory: 'public', runWorkerFirst: ['/api/*'] });
		expect(bundle.manifest.triggers).toEqual({ crons: ['0 * * * *'], queues: [] });
		expect(bundle.manifest.idleStopSeconds).toBe(60);
		expect(bundle.manifest.memoryMb).toBe(256);
		expect(bundle.manifest.cpus).toBe(0.5);

		expect(bundle.assetCount).toBe(2);
		expect(await readFile(join(bundle.dir, 'public', 'index.html'), 'utf8')).toBe('<h1>Hello</h1>');
		await expect(stat(join(bundle.dir, 'public', '.DS_Store'))).rejects.toThrow();
	});

	test('maps the ai binding to the project’s AI gateway', () => {
		const bindings = (ai: unknown) => mapWranglerBindings({ ai }, { label: 'wrangler.jsonc' }).bindings;
		expect(bindings({ binding: 'MODELS' })).toEqual([{ name: 'MODELS', type: 'ai' }]);
		expect(bindings({})).toEqual([{ name: 'AI', type: 'ai' }]);
	});

	test('rejects unsupported wrangler bindings by name', async () => {
		for (const key of [
			'browser',
			'vectorize',
			'images',
			'send_email',
			'containers',
			'mtls_certificates',
			'dispatch_namespaces',
			'workflows',
		]) {
			await expect(
				build({ ...baseConfig, [key]: {} }),
			).rejects.toThrow(`"${key}" is not supported by Yoal Functions`);
		}
	});
});
