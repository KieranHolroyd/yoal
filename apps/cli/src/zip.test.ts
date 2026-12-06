import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectFiles } from './zip.ts';

let dir = '';

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-cli-zip-'));
	await mkdir(join(dir, 'src'), { recursive: true });
	await mkdir(join(dir, 'assets', 'nested'), { recursive: true });
	await mkdir(join(dir, 'sub'), { recursive: true });
	await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
	await mkdir(join(dir, '.git'), { recursive: true });

	await writeFile(
		join(dir, '.gitignore'),
		['*.log', '!important.log', 'node_modules', 'sub/*.tmp', '!node_modules/keep.txt'].join('\n'),
	);
	await writeFile(join(dir, '.DS_Store'), 'junk');
	await writeFile(join(dir, '.git', 'config'), 'secret');
	await writeFile(join(dir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1');
	await writeFile(join(dir, 'node_modules', 'keep.txt'), 'should stay excluded');
	await writeFile(join(dir, 'src', 'index.html'), '<h1>Hello</h1>');
	await writeFile(join(dir, 'assets', 'nested', 'app.js'), 'console.log("hi")');
	await writeFile(join(dir, 'keep.txt'), 'keep');
	await writeFile(join(dir, 'ignored.log'), 'ignored');
	await writeFile(join(dir, 'important.log'), 'important');
	await writeFile(join(dir, 'sub', '.gitignore'), 'secret.txt');
	await writeFile(join(dir, 'sub', 'secret.txt'), 'secret');
	await writeFile(join(dir, 'sub', 'keep.txt'), 'sub keep');
	await writeFile(join(dir, 'sub', 'drop.tmp'), 'drop');
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe('collectFiles', () => {
	test('excludes VCS metadata, node_modules and .gitignore matches', async () => {
		const collected = await collectFiles(dir);
		expect(collected.files.map((file) => file.path)).toEqual([
			'.gitignore',
			'assets/nested/app.js',
			'important.log',
			'keep.txt',
			'src/index.html',
			'sub/.gitignore',
			'sub/keep.txt',
		]);
		expect(collected.files.every((file) => !file.path.includes('node_modules'))).toBe(true);
		expect(collected.totalBytes).toBeGreaterThan(0);
	});
});
