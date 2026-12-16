import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseExpiry } from './storage.ts';

let dir = '';
let server: ReturnType<typeof Bun.serve> | undefined;

interface Seen {
	method: string;
	path: string;
	body: unknown;
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-cli-storage-'));
});

afterEach(async () => {
	server?.stop(true);
	server = undefined;
	await rm(dir, { recursive: true, force: true });
});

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

describe('yoal storage keys, rotate-root and move', () => {
	function key(overrides: Record<string, unknown> = {}) {
		return {
			id: 'stk_1',
			storageId: 'st_1',
			name: 'backup-tool',
			accessKeyId: 'SKFKEYKEYKEYKEYKEYKE',
			grants: [{ bucket: 'uploads', mode: 'read' }],
			purpose: 'offsite copy',
			status: 'active',
			lastUsedAt: null,
			expiresAt: null,
			createdAt: '2026-11-05T10:00:00.000Z',
			revokedAt: null,
			...overrides,
		};
	}

	test('keys create sends grants, purpose and an expiry; the secret is not printed', async () => {
		const seen = serve({ 'POST /api/v1/storage/media/keys': { key: key() } });
		const result = await cli(
			'storage', 'keys', 'create', 'media', 'backup-tool',
			'--bucket', 'uploads:read', '--purpose', 'offsite copy', '--expires', '2099-01-01T00:00:00Z',
		);
		expect(result.code).toBe(0);
		expect(seen[0]).toEqual({
			method: 'POST',
			path: '/api/v1/storage/media/keys',
			body: {
				name: 'backup-tool',
				grants: [{ bucket: 'uploads', mode: 'read' }],
				purpose: 'offsite copy',
				expiresAt: '2099-01-01T00:00:00.000Z',
			},
		});
		expect(result.stdout).toContain('Created key "backup-tool" (stk_1, SKFKEYKEYKEYKEYKEYKE)');
		expect(result.stdout).toContain('yoal storage keys reveal media stk_1');
	});
});

describe('yoal storage objects rm --prefix', () => {
	test('reports per-object delete errors and exits 3 instead of claiming success', async () => {
		serve({
			'GET /api/v1/storage/media/objects': {
				objects: [{ key: 'logs/a.txt' }, { key: 'logs/b.txt' }],
				isTruncated: false,
				nextToken: null,
			},
			'POST /api/v1/storage/media/objects/delete': {
				deleted: ['logs/a.txt'],
				errors: [{ key: 'logs/b.txt', code: 'AccessDenied', message: 'permission denied' }],
			},
		});
		const result = await cli('storage', 'objects', 'rm', 'media', '-b', 'uploads', '--prefix', 'logs/', '--yes');
		expect(result.code).toBe(3);
		expect(result.stdout).toContain('Deleted 1 object.');
		expect(result.stderr).toContain('logs/b.txt: permission denied');
	});
});

describe('parseExpiry', () => {
	const now = Date.parse('2026-12-16T10:00:00Z');

	test('turns a duration into an ISO time from now', () => {
		expect(parseExpiry('2h', now)).toBe('2026-12-16T12:00:00.000Z');
	});

	test('rejects a zero duration, which is already expired', () => {
		expect(() => parseExpiry('0d', now)).toThrow('--expires must be in the future.');
	});

	test('rejects a past ISO time', () => {
		expect(() => parseExpiry('2026-12-01T09:00:00Z', now)).toThrow('--expires must be in the future.');
	});
});
