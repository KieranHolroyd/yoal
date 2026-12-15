import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundleFunction, bundleSecretNames, inside } from './function-bundle.ts';

/** `yoal functions bundle` over the import fixtures' worker (D393). */
const FIXTURE = join(import.meta.dir, '..', '..', '..', '..', 'packages', 'contracts', 'fixtures', 'build-detect', 'worker');
let dir = '';

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-fn-bundle-'));
	await cp(FIXTURE, join(dir, 'worker'), { recursive: true });
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe('yoal functions bundle', () => {
	test('writes the modules and the manifest yoal deploy would upload', async () => {
		const out = join(dir, 'worker', '.yoal', 'function');
		const log = console.log;
		const errors = console.error;
		console.log = () => {};
		console.error = () => {};
		try {
			await bundleFunction([join(dir, 'worker'), '--out', out, '--secret', 'API_KEY']);
		} finally {
			console.log = log;
			console.error = errors;
		}
		const manifest = JSON.parse(await readFile(join(out, 'yoal-function.json'), 'utf8'));
		expect(manifest).toMatchObject({ version: 1, compatibilityDate: '2026-10-01' });
		expect(typeof manifest.main).toBe('string');
		expect(manifest.bindings).toContainEqual(expect.objectContaining({ name: 'API_KEY', type: 'secret' }));
		expect((await stat(join(out, manifest.main))).isFile()).toBe(true);
	});

	test('refuses an output directory that contains the project', async () => {
		await expect(bundleFunction([join(dir, 'worker'), '--out', dir])).rejects.toThrow(/must not contain/);
	});

	test('needs a wrangler config in the directory itself', async () => {
		await expect(bundleFunction([join(dir), '--out', join(dir, 'out')])).rejects.toThrow(/No wrangler/);
	});

	test('secret names from flags and the Builder env', () => {
		expect(bundleSecretNames(['API_KEY'], 'DB_URL, API_KEY')).toEqual(['API_KEY', 'DB_URL']);
		expect(() => bundleSecretNames(['lower'], undefined)).toThrow(/UPPER_SNAKE_CASE/);
		expect(inside('/a/b', '/a/b/c')).toBe(true);
		expect(inside('/a/b', '/a/bc')).toBe(false);
	});
});
