import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	ensureWrangler,
	findWranglerConfig,
} from './wrangler.ts';

let dir = '';

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-cli-wrangler-'));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe('findWranglerConfig', () => {
	test('prefers wrangler.jsonc and falls back to wrangler.json', async () => {
		await writeFile(join(dir, 'wrangler.json'), '{}');
		expect(await findWranglerConfig(dir)).toEqual({ path: join(dir, 'wrangler.json'), format: 'json' });

		await writeFile(join(dir, 'wrangler.jsonc'), '{}');
		expect(await findWranglerConfig(dir)).toEqual({ path: join(dir, 'wrangler.jsonc'), format: 'jsonc' });
	});
});

describe('ensureWrangler', () => {
	test('declining the installation fails without running anything', async () => {
		await writeFile(join(dir, 'package.json'), '{}');
		const calls: string[] = [];
		await expect(
			ensureWrangler(dir, {
				run: async (command) => {
					calls.push(command);
					return 0;
				},
				confirm: async () => false,
				which: async () => null,
			}),
		).rejects.toThrow('wrangler is required');
		expect(calls).toEqual([]);
	});
});
