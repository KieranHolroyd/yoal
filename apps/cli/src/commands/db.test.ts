import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let dir = '';
let server: ReturnType<typeof Bun.serve> | undefined;

interface Seen {
	method: string;
	path: string;
	body: unknown;
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-cli-db-'));
});

afterEach(async () => {
	server?.stop(true);
	server = undefined;
	await rm(dir, { recursive: true, force: true });
});

function view(overrides: Record<string, unknown> = {}) {
	return {
		id: 'db_1',
		name: 'main',
		engine: 'postgres',
		engineLabel: 'PostgreSQL',
		version: '17',
		status: 'running',
		message: null,
		nodeId: 'node_home',
		nodeName: 'homelab',
		memoryMb: 256,
		cpus: 1,
		storageMb: 10_240,
		sizeBytes: 2 * 1024 * 1024 * 1024,
		databaseName: 'main',
		username: 'main',
		internalHost: { process: '127.0.0.1:15432', container: 'db-1:5432' },
		attachments: [],
		tables: [],
		statsAt: null,
		createdAt: '2026-11-04T10:00:00.000Z',
		updatedAt: '2026-11-04T10:00:00.000Z',
		deletedAt: null,
		purgeAt: null,
		...overrides,
	};
}

/** A fake control plane: `routes` maps `METHOD /path` to a JSON body (or a Response). */
function serve(routes: Record<string, unknown>): Seen[] {
	const seen: Seen[] = [];
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const text = await request.text();
			seen.push({ method: request.method, path: `${url.pathname}${url.search}`, body: text ? JSON.parse(text) : undefined });
			const route = routes[`${request.method} ${url.pathname}${url.search}`] ?? routes[`${request.method} ${url.pathname}`];
			if (route === undefined) return Response.json({ error: 'not_found', message: 'no route' }, { status: 404 });
			return route instanceof Response ? route : Response.json(route);
		},
	});
	return seen;
}

async function cli(...args: string[]) {
	const child = Bun.spawn([process.execPath, 'src/main.ts', ...args], {
		cwd: join(import.meta.dir, '../..'),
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

describe('yoal db', () => {
	test('info calls the direct address direct, and says an app may get another port (D522)', async () => {
		serve({ 'GET /api/v1/databases/main': { database: view() }, 'GET /api/v1/databases/main?includeDeleted=1': { database: view() } });
		const result = await cli('db', 'info', 'main');
		expect(result.stderr).toBe('');
		expect(result.stdout).toContain('Direct      127.0.0.1:15432 (process), db-1:5432 (container)');
		expect(result.stdout).toContain('endpoint gateway gets another port');
		expect(result.stdout).not.toContain('Apps reach');
	});

	test('purge needs a typed confirmation: off a terminal it refuses without --yes', async () => {
		const seen = serve({ 'GET /api/v1/databases/main?includeDeleted=1': { database: view({ deletedAt: '2026-11-04T12:00:00.000Z' }) } });
		const result = await cli('db', 'purge', 'main');
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('Not confirmed');
		expect(result.stderr).toContain('--yes');
		expect(seen.some((item) => item.method === 'DELETE')).toBe(false);
	});
});
