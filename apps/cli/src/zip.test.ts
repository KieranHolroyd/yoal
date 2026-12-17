import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildZip, collectFiles, readEntries } from './zip.ts';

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

describe('file modes (D324)', () => {
	/** The Unix mode of each central-directory entry, by name. */
	function modes(zip: Uint8Array): Record<string, number> {
		const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
		const eocd = zip.byteLength - 22;
		let cursor = view.getUint32(eocd + 16, true);
		const out: Record<string, number> = {};
		for (let i = 0; i < view.getUint16(eocd + 10, true); i++) {
			const nameLength = view.getUint16(cursor + 28, true);
			const name = new TextDecoder().decode(zip.subarray(cursor + 46, cursor + 46 + nameLength));
			out[name] = (view.getUint32(cursor + 38, true) >>> 16) & 0o7777;
			cursor += 46 + nameLength + view.getUint16(cursor + 30, true) + view.getUint16(cursor + 32, true);
		}
		return out;
	}

	test('an executable file is zipped as 0755, everything else as 0644', async () => {
		await writeFile(join(dir, 'server'), 'binary');
		await chmod(join(dir, 'server'), 0o755);
		const collected = await collectFiles(dir);
		expect(collected.files.find((file) => file.path === 'server')?.executable).toBe(true);
		expect(collected.files.find((file) => file.path === 'keep.txt')?.executable).toBeUndefined();
		const zip = await buildZip(await readEntries(collected.files));
		expect(modes(zip)).toMatchObject({ server: 0o755, 'keep.txt': 0o644 });
	});
});

describe('node_modules (D325)', () => {
	test('skipped by default, kept with includeNodeModules; .git and .DS_Store still skipped', async () => {
		const without = await collectFiles(dir);
		expect(without.files.some((file) => file.path.includes('node_modules'))).toBe(false);
		const withModules = await collectFiles(dir, { includeNodeModules: true });
		const paths = withModules.files.map((file) => file.path);
		expect(paths).toContain('node_modules/pkg/index.js');
		expect(paths.some((path) => path.startsWith('.git/') || path.endsWith('.DS_Store'))).toBe(false);
	});
});
