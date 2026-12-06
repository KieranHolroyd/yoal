import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ESBUILD_VERSION } from './worker-bundler.ts';

describe('the pinned bundler', () => {
	test('ESBUILD_VERSION matches the exact esbuild pin in package.json', async () => {
		const pkg = JSON.parse(await readFile(join(import.meta.dir, '..', 'package.json'), 'utf8')) as {
			dependencies?: Record<string, string>;
			scripts?: Record<string, string>;
		};
		// An exact version, not a range: a release must never pick up a new esbuild on its own.
		expect(pkg.dependencies?.esbuild).toBe(ESBUILD_VERSION);
		// The CLI is one bundled file; esbuild's native binary has to stay a real dependency.
		expect(pkg.scripts?.build).toContain('--external esbuild');
	});

	test('the loaded esbuild is the pinned one', async () => {
		const esbuild = await import('esbuild');
		expect(esbuild.version).toBe(ESBUILD_VERSION);
	});
});
