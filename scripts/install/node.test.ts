import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureNode, NODE_PINNED_VERSION } from './node.ts';

describe('ensureNode download staging', () => {
	test('does not write the tarball through a symlink planted at the predictable tmp name', async () => {
		const root = mkdtempSync(join(tmpdir(), 'yoal-node-test-'));
		const victim = join(root, 'victim');
		writeFileSync(victim, 'original');
		// The old code staged the download at tmpdir()/yoal-node-<version>-<pid>.tar.gz.
		symlinkSync(victim, join(tmpdir(), `yoal-node-${NODE_PINNED_VERSION}-${process.pid}.tar.gz`));
		try {
			// Body does not match the pinned digest, so the install fails right after the download.
			await expect(
				ensureNode({
					arch: 'amd64',
					destDir: join(root, 'node'),
					binDir: null,
					fetch: (async () => new Response('not a tarball')) as unknown as typeof fetch,
					run: () => 0,
				}),
			).rejects.toThrow('digest mismatch');
			expect(readFileSync(victim, 'utf8')).toBe('original');
		} finally {
			rmSync(join(tmpdir(), `yoal-node-${NODE_PINNED_VERSION}-${process.pid}.tar.gz`), { force: true });
			rmSync(root, { recursive: true, force: true });
		}
	});
});
