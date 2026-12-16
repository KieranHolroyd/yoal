/**
 * `yoal volume create --backing` was declared but never sent, so the request silently used the
 * default backing. The API derives backing from `--disk`, so the flag is rejected as unknown.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let server: ReturnType<typeof Bun.serve> | undefined;
let dir = '';
let posts: unknown[] = [];

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-cli-volume-flags-'));
	server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const text = await request.text();
			if (request.method === 'POST') posts.push(text ? JSON.parse(text) : undefined);
			return Response.json({ name: 'data', sizeMb: 1024, backing: 'state_dir' }, { status: 201 });
		},
	});
});

afterAll(async () => {
	server?.stop(true);
	await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
	posts = [];
});

async function cli(args: string[]) {
	const child = Bun.spawn([process.execPath, 'src/main.ts', ...args], {
		cwd: join(import.meta.dir, '..'),
		env: {
			...process.env,
			YOAL_CONFIG_DIR: dir,
			YOAL_URL: `http://127.0.0.1:${server!.port}`,
			YOAL_TOKEN: 'yoal_test',
			YOAL_CONTENT_DOMAIN: '',
			YOAL_PROFILE: '',
		},
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const code = await child.exited;
	return { code, stdout: await new Response(child.stdout).text(), stderr: await new Response(child.stderr).text() };
}

describe('volume create flags (bug #115)', () => {
	test('--backing is rejected as an unknown option and nothing is sent', async () => {
		const result = await cli(['volume', 'create', 'data', '--project', 'demo', '--backing', 'node_volume']);
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain('Unknown option --backing');
		expect(posts).toHaveLength(0);
	});

	test('create without --backing still posts the volume', async () => {
		const result = await cli(['volume', 'create', 'data', '--project', 'demo']);
		expect(result.code).toBe(0);
		expect(posts).toEqual([{ name: 'data' }]);
	});
});
