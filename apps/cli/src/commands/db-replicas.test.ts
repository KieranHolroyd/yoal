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
	ifMatch: string | null;
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-cli-replicas-'));
});

afterEach(async () => {
	server?.stop(true);
	server = undefined;
	await rm(dir, { recursive: true, force: true });
});

const replica = (overrides: Record<string, unknown> = {}) => ({
	id: 'dbr_1',
	databaseId: 'db_1',
	nodeId: 'nod_b',
	nodeName: 'worker',
	zone: 'default',
	status: 'streaming',
	replayLsn: '0/3000148',
	lagBytes: 0,
	lagSeconds: 0.2,
	slot: 'yoal_dbr_1',
	primaryGeneration: 2,
	workloadId: 'db_dbr_1',
	mode: 'async',
	hostPort: 15433,
	diskId: null,
	sameNode: false,
	message: null,
	removing: false,
	reportedAt: '2026-11-07T10:00:00.000Z',
	createdAt: '2026-11-07T09:00:00.000Z',
	...overrides,
});

function serve(routes: Record<string, unknown>): Seen[] {
	const seen: Seen[] = [];
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const text = await request.text();
			seen.push({
				method: request.method,
				path: url.pathname,
				body: text ? JSON.parse(text) : undefined,
				ifMatch: request.headers.get('if-match'),
			});
			const route = routes[`${request.method} ${url.pathname}`];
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

describe('yoal db replica', () => {
	test('promote needs a confirmation and sends If-Match with the generation it saw', async () => {
		const routes = {
			'GET /api/v1/databases/main/replicas': { primaryGeneration: 2, replicas: [replica()], failovers: [] },
			'POST /api/v1/databases/main/replicas/dbr_1/promote': {
				failover: { id: 'dfo_2', generation: 3, stage: 'fencing', toNodeId: 'nod_b' },
			},
		};
		let seen = serve(routes);
		const refused = await cli('db', 'replica', 'promote', 'main', 'dbr_1');
		expect(refused.code).not.toBe(0);
		expect(seen.some((call) => call.method === 'POST')).toBe(false);
		server?.stop(true);
		seen = serve(routes);
		const result = await cli('db', 'replica', 'promote', 'main', 'dbr_1', '--yes', '--accept-data-loss');
		expect(result.code).toBe(0);
		const post = seen.find((call) => call.method === 'POST')!;
		expect(post.body).toEqual({ confirm: true, acceptDataLoss: true });
		expect(post.ifMatch).toBe('2');
		expect(result.stdout).toContain('generation 3');
	});
});
