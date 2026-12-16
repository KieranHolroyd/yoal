import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAction } from './actions.ts';
import type { JobApi } from './client.ts';
import { testHost } from './image-test-fixtures.ts';
import { jobClaim } from './test-server.ts';

/** `yoal/cache` lookup-only handling: `with:` values are strings, so "false" must not count as set. */

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function cacheHost() {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-cache-'));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const workspace = join(dir, 'workspace');
	mkdirSync(join(workspace, 'dist'), { recursive: true });
	writeFileSync(join(workspace, 'dist', 'a.txt'), 'built');
	const archive = join(dir, 'served.tgz');
	Bun.spawnSync(['tar', '-czf', archive, '-C', workspace, 'dist']);
	const downloads: string[] = [];
	const host = testHost({ claim: jobClaim({ steps: [] }), workspace, temp: join(dir, 'tmp') });
	host.api = {
		cacheLookup: async () => ({ key: 'other-key', downloadUrl: 'https://cache.test/archive' }),
		download: async (_url: string, destination: string) => {
			downloads.push(destination);
			Bun.spawnSync(['cp', archive, destination]);
		},
	} as unknown as JobApi;
	const posts: Array<() => Promise<void>> = [];
	host.addPost = (run) => void posts.push(run);
	return { host, downloads, posts };
}

describe('yoal/cache lookup-only', () => {
	test('the string "false" keeps the save step registered', async () => {
		const { host, posts } = cacheHost();
		const result = await runAction('yoal/cache', { path: 'dist', key: 'my-key', 'lookup-only': 'false' }, host);
		expect(result.outcome).toBe('success');
		expect(posts).toHaveLength(1);
	});

	test('lookup-only true neither downloads nor registers a save', async () => {
		const { host, downloads, posts } = cacheHost();
		const result = await runAction('yoal/cache', { path: 'dist', key: 'my-key', 'lookup-only': 'true' }, host);
		expect(result.outcome).toBe('success');
		expect(downloads).toHaveLength(0);
		expect(posts).toHaveLength(0);
	});
});
