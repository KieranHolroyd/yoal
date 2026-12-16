/**
 * End-to-end checks for D330–D333: secrets from stdin, error references, completion and
 * "did you mean", and app secrets. Each runs `src/main.ts` against a fake control plane.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Seen {
	method: string;
	path: string;
	search: string;
	body: unknown;
}

let server: ReturnType<typeof Bun.serve> | undefined;
let dir = '';
let seen: Seen[] = [];
let respond: (request: Request, url: URL) => Response | Promise<Response> = () => Response.json({});

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-cli-ergonomics-'));
	server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const text = await request.text();
			seen.push({ method: request.method, path: url.pathname, search: url.search, body: text ? JSON.parse(text) : undefined });
			return respond(request, url);
		},
	});
});

afterAll(async () => {
	server?.stop(true);
	await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
	seen = [];
});

async function cli(args: string[], options: { stdin?: string; env?: Record<string, string> } = {}) {
	const child = Bun.spawn([process.execPath, 'src/main.ts', ...args], {
		cwd: join(import.meta.dir, '..'),
		env: {
			...process.env,
			YOAL_CONFIG_DIR: dir,
			YOAL_URL: `http://127.0.0.1:${server!.port}`,
			YOAL_TOKEN: 'yoal_test',
			YOAL_CONTENT_DOMAIN: '',
			YOAL_PROFILE: '',
			...options.env,
		},
		stdin: options.stdin === undefined ? 'ignore' : new Blob([options.stdin]),
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const code = await child.exited;
	return { code, stdout: await new Response(child.stdout).text(), stderr: await new Response(child.stderr).text() };
}

describe('error references (D331)', () => {
	test('an old-style 500 (errorId only) prints "Reference:" and puts it in --json errors', async () => {
		respond = () => Response.json({ error: 'internal', message: 'Internal server error', errorId: 'err_abc123' }, { status: 500 });
		const text = await cli(['projects']);
		expect(text.code).toBe(1);
		expect(text.stderr).toContain('Reference: err_abc123');
		expect(text.stderr).not.toContain('Request ID:');

		const json = await cli(['projects', '--json']);
		const payload = JSON.parse(json.stderr) as { error: { status: number; requestId?: string; errorId: string; reference: string } };
		expect(payload.error.status).toBe(500);
		expect(payload.error.requestId).toBeUndefined();
		expect(payload.error.errorId).toBe('err_abc123');
		expect(payload.error.reference).toBe('err_abc123');
	});

	test('the current envelope prints the request id and the error id', async () => {
		respond = () =>
			Response.json(
				{ error: 'internal', message: 'Internal server error', requestId: 'req_9', errorId: 'err_9', details: { hint: 'x' } },
				{ status: 500, headers: { 'x-request-id': 'req_9' } },
			);
		const result = await cli(['projects']);
		expect(result.stderr).toContain('Internal server error');
		expect(result.stderr).toContain('Request ID: req_9');
		expect(result.stderr).toContain('Reference: err_9');

		const json = await cli(['projects', '--json']);
		const payload = JSON.parse(json.stderr) as { error: { requestId: string; errorId: string; reference: string } };
		expect(payload.error).toMatchObject({ requestId: 'req_9', errorId: 'err_9', reference: 'err_9' });
	});

	test('a 4xx prints the request id but no reference line', async () => {
		respond = () =>
			Response.json(
				{ error: 'not_found', message: 'Project not found.', requestId: 'req_4' },
				{ status: 404, headers: { 'x-request-id': 'req_4' } },
			);
		const result = await cli(['projects']);
		expect(result.stderr).toContain('Request ID: req_4');
		expect(result.stderr).not.toContain('Reference:');
	});

	test('a request id only in the header is still shown', async () => {
		respond = () => Response.json({ error: 'conflict', message: 'Taken.' }, { status: 409, headers: { 'x-request-id': 'req_h' } });
		const result = await cli(['projects']);
		expect(result.stderr).toContain('Request ID: req_h');
	});
});

describe('did you mean and completion (D332)', () => {
	test('an unknown command within two edits gets a hint', async () => {
		const result = await cli(['deplyo']);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('Did you mean `yoal deploy`?');
		const far = await cli(['zzzzzz']);
		expect(far.stderr).not.toContain('Did you mean');
	});

	test('completion scripts list every command alias', async () => {
		for (const shell of ['bash', 'zsh', 'fish']) {
			const result = await cli(['completion', shell]);
			expect(result.code).toBe(0);
			for (const word of ['deploy', 'fn', 'functions', 'k8s', 'completion']) expect(result.stdout).toContain(word);
		}
	});

	test('bash and zsh scripts parse', async () => {
		for (const [shell, interpreter] of [
			['bash', 'bash'],
			['zsh', 'zsh'],
		] as const) {
			if (!Bun.which(interpreter)) continue;
			const script = (await cli(['completion', shell])).stdout;
			const file = join(dir, `completion.${shell}`);
			await Bun.write(file, script);
			const check = Bun.spawnSync([interpreter, '-n', file]);
			expect(check.exitCode).toBe(0);
		}
	});

	test('an unknown shell is a usage error', async () => {
		const result = await cli(['completion', 'powershell']);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('Unknown shell');
	});

	test('__complete lists a command\'s subcommands from its help', async () => {
		const result = await cli(['__complete', 'function']);
		expect(result.stdout.split('\n')).toEqual(expect.arrayContaining(['invoke', 'cron', 'init']));
		const none = await cli(['__complete', 'nope']);
		expect(none.stdout).toBe('');
	});

	test('__complete reads help written straight to stdout and a Groups: heading', async () => {
		const result = await cli(['__complete', 'ai']);
		expect(result.stdout.split('\n')).toEqual(expect.arrayContaining(['catalogue', 'models', 'servers']));
		expect(result.stdout).not.toContain('Usage:');
		expect((await cli(['__complete', 'completion'])).stdout.trim().split('\n')).toEqual(['bash', 'zsh', 'fish']);
	});

	test('__complete never runs a passthrough command such as wrangler', async () => {
		const started = Date.now();
		const result = await cli(['__complete', 'wrangler']);
		expect(result.stdout).toBe('');
		expect(result.stderr).toBe('');
		expect(Date.now() - started).toBeLessThan(5_000);
	});
});

describe('secrets from stdin (D330)', () => {
	test('login --token-stdin stores the piped key', async () => {
		respond = (request) => {
			expect(request.headers.get('authorization')).toBe('Bearer yoal_piped');
			return Response.json({ user: { id: 'usr_1' }, permissions: [], platform: `http://127.0.0.1:${server!.port}` });
		};
		const result = await cli(['login', '--url', `http://127.0.0.1:${server!.port}`, '--token-stdin', '--json'], {
			stdin: 'yoal_piped\n',
			env: { YOAL_TOKEN: '', YOAL_URL: '' },
		});
		expect(result.code).toBe(0);
		const config = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8')) as {
			profiles: Record<string, { token?: string }>;
		};
		expect(Object.values(config.profiles).some((profile) => profile.token === 'yoal_piped')).toBe(true);
	});

	test('login refuses --token with --token-stdin', async () => {
		const result = await cli(['login', '--token', 'a', '--token-stdin'], { stdin: 'b' });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('not both');
	});

	test('environments create --password-stdin sends the piped password', async () => {
		respond = () => Response.json({ environment: { id: 'env_1', slug: 'preview', projectSlug: 'shop', name: 'preview', access: 'password' } });
		const result = await cli(
			['environments', 'create', 'shop', 'preview', '--access', 'password', '--password-stdin', '--json'],
			{ stdin: 'correct horse\n' },
		);
		expect(result.code).toBe(0);
		const post = seen.find((entry) => entry.method === 'POST');
		expect((post?.body as { password?: string }).password).toBe('correct horse');
		// stdin is not a terminal here, so no warning.
		expect(result.stderr).not.toContain('Warning');
	});
});

describe('app secrets (D333)', () => {
	const secrets = [
		{ id: 'sec_1', name: 'STRIPE_KEY', type: 'secret', version: 1, projectId: 'prj_1', createdAt: '2026-12-01T00:00:00.000Z' },
		{ id: 'sec_2', name: 'STRIPE_KEY', type: 'secret', version: 2, projectId: 'prj_1', createdAt: '2026-12-02T00:00:00.000Z' },
		{ id: 'sec_3', name: 'ORG_ONLY', type: 'secret', version: 1, projectId: null, createdAt: '2026-12-02T00:00:00.000Z' },
		{ id: 'sec_4', name: 'OTHER', type: 'env', version: 1, projectId: 'prj_2', createdAt: '2026-12-02T00:00:00.000Z' },
	];

	beforeEach(() => {
		respond = (request, url) => {
			if (url.pathname === '/api/v1/projects/shop') return Response.json({ project: { id: 'prj_1', slug: 'shop' } });
			// An old server ignores the query and returns everything: the CLI filters.
			if (url.pathname === '/api/v1/secrets' && request.method === 'GET') return Response.json({ secrets });
			if (url.pathname === '/api/v1/secrets' && request.method === 'POST')
				return Response.json({ id: 'sec_9', name: 'STRIPE_KEY', type: 'secret', version: 3, projectId: 'prj_1' }, { status: 201 });
			if (url.pathname.startsWith('/api/v1/secrets/') && request.method === 'DELETE') return Response.json({ ok: true });
			return Response.json({ error: 'not_found' }, { status: 404 });
		};
	});

	test('list shows the newest version of each name in the project only', async () => {
		const result = await cli(['secret', 'list', '--project', 'shop', '--json']);
		expect(result.code).toBe(0);
		const body = JSON.parse(result.stdout) as { secrets: Array<{ id: string }> };
		expect(body.secrets.map((secret) => secret.id)).toEqual(['sec_2']);
		expect(seen.find((entry) => entry.path === '/api/v1/secrets')?.search).toBe('?projectId=prj_1');
	});

	test('list --org asks for the organisation scope', async () => {
		const result = await cli(['secret', 'list', '--org', '--json']);
		const body = JSON.parse(result.stdout) as { secrets: Array<{ id: string }> };
		expect(body.secrets.map((secret) => secret.id)).toEqual(['sec_3']);
		expect(seen.find((entry) => entry.path === '/api/v1/secrets')?.search).toBe('?scope=org');
	});

	test('set --value-stdin posts the value to the project', async () => {
		const result = await cli(['secret', 'set', 'STRIPE_KEY', '--project', 'shop', '--value-stdin'], { stdin: 'sk_live_1\n' });
		expect(result.code).toBe(0);
		expect(result.stdout).toContain('Set secret STRIPE_KEY in shop (version 3)');
		const post = seen.find((entry) => entry.method === 'POST');
		expect(post?.body).toEqual({ name: 'STRIPE_KEY', value: 'sk_live_1', projectId: 'prj_1' });
	});

	test('set refuses a lower-case name before any request', async () => {
		const result = await cli(['secret', 'set', 'stripe', '--project', 'shop'], { stdin: 'x' });
		expect(result.code).toBe(1);
		expect(seen).toHaveLength(0);
	});

	test('rm deletes every version of the name in that scope', async () => {
		const result = await cli(['secret', 'rm', 'STRIPE_KEY', '--project', 'shop', '--yes']);
		expect(result.code).toBe(0);
		const deleted = seen.filter((entry) => entry.method === 'DELETE').map((entry) => entry.path);
		expect(deleted.sort()).toEqual(['/api/v1/secrets/sec_1', '/api/v1/secrets/sec_2']);
	});

	test('rm follows nextCursor so versions on later pages are deleted too', async () => {
		respond = (request, url) => {
			if (url.pathname === '/api/v1/projects/shop') return Response.json({ project: { id: 'prj_1', slug: 'shop' } });
			if (url.pathname === '/api/v1/secrets' && request.method === 'GET')
				return url.searchParams.get('cursor') === 'page2'
					? Response.json({ secrets: [secrets[1]], nextCursor: null })
					: Response.json({ secrets: [secrets[0]], nextCursor: 'page2' });
			if (request.method === 'DELETE') return Response.json({ ok: true });
			return Response.json({ error: 'not_found' }, { status: 404 });
		};
		const result = await cli(['secret', 'rm', 'STRIPE_KEY', '--project', 'shop', '--yes']);
		expect(result.code).toBe(0);
		const deleted = seen.filter((entry) => entry.method === 'DELETE').map((entry) => entry.path);
		expect(deleted.sort()).toEqual(['/api/v1/secrets/sec_1', '/api/v1/secrets/sec_2']);
	});

	test('without --project or --org, `yoal secret` still means repository secrets', async () => {
		const result = await cli(['secret', '--help']);
		expect(result.stdout).toContain('Usage: yoal secret <command> <repo>');
	});
});
