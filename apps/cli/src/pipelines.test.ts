import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runLocalWorkflow } from './pipelines-local.ts';

/** `yoal repo|run|workflow|secret|var` (docs/PIPELINES.md §8) against a fake control plane. */

let dir = '';
let server: ReturnType<typeof Bun.serve> | undefined;

interface Seen {
	method: string;
	path: string;
	body: unknown;
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-cli-pipelines-'));
});

afterEach(async () => {
	server?.stop(true);
	server = undefined;
	await rm(dir, { recursive: true, force: true });
});

const T0 = '2026-11-08T10:00:00.000Z';

type Route = unknown | ((seen: Seen) => unknown);

function serve(routes: Record<string, Route>): Seen[] {
	const seen: Seen[] = [];
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const text = await request.text();
			const entry: Seen = { method: request.method, path: `${url.pathname}${url.search}`, body: text ? JSON.parse(text) : undefined };
			seen.push(entry);
			const route = routes[`${request.method} ${url.pathname}`];
			if (route === undefined) return Response.json({ error: 'not_found', message: 'no route' }, { status: 404 });
			const value = typeof route === 'function' ? (route as (seen: Seen) => unknown)(entry) : route;
			return value instanceof Response ? value : Response.json(value);
		},
	});
	return seen;
}

async function cli(args: string[], stdin?: string) {
	const child = Bun.spawn([process.execPath, 'src/main.ts', ...args], {
		cwd: join(import.meta.dir, '..'),
		env: {
			...process.env,
			YOAL_CONFIG_DIR: dir,
			YOAL_URL: `http://127.0.0.1:${server?.port ?? 1}`,
			YOAL_TOKEN: 'yoal_test',
			YOAL_CONTENT_DOMAIN: '',
			YOAL_PROFILE: '',
		},
		stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const code = await child.exited;
	return { code, stdout: await new Response(child.stdout).text(), stderr: await new Response(child.stderr).text() };
}

describe('yoal CLI', () => {
	test('secrets: value from stdin, never printed; variables', async () => {
		const seen = serve({
			'PUT /api/v1/repositories/shop/secrets/NPM_TOKEN': { secret: { name: 'NPM_TOKEN', environment: 'production', updatedAt: T0 } },
			'GET /api/v1/repositories/shop/secrets': { secrets: [{ name: 'NPM_TOKEN', environment: null, updatedAt: T0 }] },
			'DELETE /api/v1/repositories/shop/secrets/NPM_TOKEN': { ok: true },
			'PUT /api/v1/repositories/shop/variables/REGION': { variable: { name: 'REGION', value: 'eu', updatedAt: T0 } },
			'GET /api/v1/repositories/shop/variables': { variables: [{ name: 'REGION', value: 'eu', updatedAt: T0 }] },
		});
		const set = await cli(['secret', 'set', 'shop', 'NPM_TOKEN', '--env', 'production'], 's3cr3t-value\n');
		expect(set.code).toBe(0);
		expect(seen[0]?.body).toEqual({ value: 's3cr3t-value', environment: 'production' });
		expect(set.stdout + set.stderr).not.toContain('s3cr3t');
		expect((await cli(['secret', 'list', 'shop'])).stdout).toContain('NPM_TOKEN');
		await cli(['secret', 'rm', 'shop', 'NPM_TOKEN', '--env', 'production']);
		expect(seen.at(-1)?.path).toBe('/api/v1/repositories/shop/secrets/NPM_TOKEN?environment=production');
		expect((await cli(['secret', 'set', 'shop', 'GITHUB_TOKEN', '--value', 'x'])).stderr).toContain('reserved');

		expect((await cli(['var', 'set', 'shop', 'REGION', 'eu'])).code).toBe(0);
		expect(seen.at(-1)?.body).toEqual({ value: 'eu' });
		expect((await cli(['var', 'list', 'shop'])).stdout).toMatch(/REGION\s+eu/);
	});
});

describe('yoal workflow run --local', () => {
	test('runs jobs in order with matrix, needs outputs, masking, artifacts and caches under .yoal/local', async () => {
		const repo = await mkdtemp(join(tmpdir(), 'yoal-local-run-'));
		try {
			await Bun.write(join(repo, 'input.txt'), 'hello from the workspace\n');
			await Bun.write(
				join(repo, '.yoal/workflows/ci.yml'),
				`name: ci
on:
  workflow_dispatch:
    inputs:
      greeting: { type: string, default: hi }
jobs:
  build:
    runs-on: [linux, '\${{ matrix.arch }}']
    strategy: { matrix: { arch: [x64, arm64] } }
    outputs:
      word: \${{ steps.w.outputs.word }}
    steps:
      - id: w
        run: |
          echo "word=\${{ inputs.greeting }}-\${{ matrix.arch }}" >> "$YOAL_OUTPUT"
          echo "token is $TOKEN"
        env: { TOKEN: '\${{ secrets.TOKEN }}' }
      - run: mkdir -p out && cp input.txt out/\${{ matrix.arch }}.txt
      - uses: actions/upload-artifact@v4
        with: { name: 'out-\${{ matrix.arch }}', path: 'out/\${{ matrix.arch }}.txt' }
      - uses: actions/cache@v4
        with: { path: out, key: 'out-\${{ matrix.arch }}' }
  use:
    needs: build
    runs-on: linux
    steps:
      - uses: actions/download-artifact@v4
        with: { name: out-arm64, path: got }
      - run: |
          echo "need=\${{ needs.build.outputs.word }}"
          cat got/arm64.txt
  never:
    needs: use
    if: failure()
    runs-on: linux
    steps:
      - run: echo should-not-run
`,
			);
			const lines: string[] = [];
			const result = await runLocalWorkflow({
				file: '.yoal/workflows/ci.yml',
				cwd: repo,
				inputs: { greeting: 'hey' },
				secrets: { TOKEN: 'local-secret-value' },
				print: (line) => lines.push(line),
				logFlushMs: 20,
			});
			const output = lines.join('\n');
			expect(result.jobs.map((job) => [job.key, job.conclusion])).toEqual([
				['build', 'success'],
				['use', 'success'],
				['never', 'skipped'],
			]);
			expect(result.ok).toBe(true);
			expect(output).toContain('token is ***');
			expect(output).not.toContain('local-secret-value');
			expect(output).toContain('need=hey-arm64');
			expect(output).toContain('hello from the workspace');
			expect(output).toContain('▶ Run actions/upload-artifact@v4');
			const index = JSON.parse(await Bun.file(join(repo, '.yoal/local/caches/index.json')).text()) as Array<{ key: string }>;
			expect(index.map((entry) => entry.key).sort()).toEqual(['out-arm64', 'out-x64']);

			// -j runs one job; the cache saved above is restored.
			const again: string[] = [];
			const single = await runLocalWorkflow({ file: '.yoal/workflows/ci.yml', cwd: repo, job: 'build', matrix: { arch: 'x64' }, print: (line) => again.push(line), logFlushMs: 20 });
			expect(single.jobs).toHaveLength(1);
			expect(again.join('\n')).toContain('Cache restored from key: out-x64');
			expect(again.join('\n')).not.toContain('arm64.txt');
		} finally {
			await rm(repo, { recursive: true, force: true });
		}
	}, 30_000);
});
