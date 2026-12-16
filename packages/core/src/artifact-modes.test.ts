import { describe, expect, test } from 'bun:test';
import { zipSync } from 'fflate';
import { buildArtifact, entriesFromZip, zipExecutableNames } from './artifact.ts';

/**
 * D324: an executable in an upload stays executable in the release zip, so a process app can ship
 * a compiled binary (examples/go-binary). Releases without one hash exactly as they did.
 */

const text = (value: string) => new TextEncoder().encode(value);

describe('release file modes', () => {
	test('entriesFromZip keeps the execute bit a Unix zipper recorded', () => {
		const zip = zipSync({
			server: [text('\x7fELF'), { os: 3, attrs: (0o100755 << 16) >>> 0 }],
			'static/index.html': [text('<h1>hi</h1>'), { os: 3, attrs: (0o100644 << 16) >>> 0 }],
			'dos.bat': [text('echo'), { os: 0, attrs: (0o100755 << 16) >>> 0 }],
		});
		expect([...zipExecutableNames(zip)]).toEqual(['server']);
		const entries = entriesFromZip(zip);
		expect(entries.find((entry) => entry.path === 'server')?.executable).toBe(true);
		expect(entries.find((entry) => entry.path === 'static/index.html')?.executable).toBeUndefined();
		expect(entries.find((entry) => entry.path === 'dos.bat')?.executable).toBeUndefined();
	});

	test('buildArtifact writes 0755 for executables and marks them in the manifest', async () => {
		const artifact = await buildArtifact(
			[
				{ path: 'server', data: text('binary'), executable: true },
				{ path: 'index.html', data: text('<h1>hi</h1>') },
			],
			{ precompress: true },
		);
		expect(zipExecutableNames(artifact.zip)).toEqual(new Set(['server']));
		expect(artifact.manifest.find((file) => file.path === 'server')?.executable).toBe(true);
		expect('executable' in artifact.manifest.find((file) => file.path === 'index.html')!).toBe(false);
		// The round trip through an upload keeps the bit.
		expect(entriesFromZip(artifact.zip).find((entry) => entry.path === 'server')?.executable).toBe(true);
	});

	test('a release without executables hashes as it did before', async () => {
		const files = [
			{ path: 'a.txt', data: text('a') },
			{ path: 'b/c.css', data: text('body{}') },
		];
		const artifact = await buildArtifact(files, { precompress: false });
		expect(artifact.manifest.every((file) => !('executable' in file))).toBe(true);
		const withBit = await buildArtifact([{ ...files[0]!, executable: true }, files[1]!], { precompress: false });
		expect(withBit.sha256).not.toBe(artifact.sha256);
	});
});
