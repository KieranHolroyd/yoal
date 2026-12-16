import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BuildJob, BuildLogChunk, BuildReport } from '@yoal/contracts';
import type { ControlClient } from './client.ts';
import { BuildValidationError } from './command.ts';
import { loadConfig } from './config.ts';
import { insideCheckout, JobRunner, pumpLines } from './runner.ts';

const root = mkdtempSync(join(tmpdir(), 'yoal-runner-'));
const checkout = join(root, 'checkout');
mkdirSync(join(checkout, 'apps', 'web', 'dist'), { recursive: true });
mkdirSync(join(root, 'outside'));
symlinkSync(join(root, 'outside'), join(checkout, 'escape'));
symlinkSync('apps/web/dist', join(checkout, 'linked-dist'));

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('insideCheckout', () => {
	test('rejects a symlink that leaves the checkout, and a missing directory', async () => {
		await expect(insideCheckout(checkout, join(checkout, 'escape'), 'outputDir')).rejects.toThrow(/outside/);
		await expect(insideCheckout(checkout, join(checkout, 'missing'), 'outputDir')).rejects.toBeInstanceOf(
			BuildValidationError,
		);
	});
});

function git(cwd: string, args: string[]): void {
	const result = Bun.spawnSync(['git', ...args], {
		cwd,
		env: {
			...process.env,
			GIT_AUTHOR_NAME: 'Test',
			GIT_AUTHOR_EMAIL: 'test@example.com',
			GIT_COMMITTER_NAME: 'Test',
			GIT_COMMITTER_EMAIL: 'test@example.com',
		},
		stdout: 'pipe',
		stderr: 'pipe',
	});
	if (result.exitCode !== 0) {
		throw new Error(`git ${args.join(' ')} failed: ${new TextDecoder().decode(result.stderr)}`);
	}
}

describe('JobRunner dependency cache', () => {
	test('persists cache per project/trust, isolates untrusted refs, and honours cacheEpoch clear', async () => {
		const repo = join(root, 'sample-repo');
		const buildDir = join(root, 'builder-dir');
		mkdirSync(repo, { recursive: true });
		mkdirSync(buildDir, { recursive: true });

		git(repo, ['init', '-b', 'main']);
		writeFileSync(join(repo, 'bun.lock'), '{}');
		writeFileSync(join(repo, 'index.html'), '<h1>hi</h1>');
		git(repo, ['add', '.']);
		git(repo, ['commit', '-m', 'init']);
		git(repo, ['checkout', '-b', 'feature/pr']);
		writeFileSync(join(repo, 'index.html'), '<h1>pr</h1>');
		git(repo, ['add', '.']);
		git(repo, ['commit', '-m', 'pr commit']);
		git(repo, ['checkout', 'main']);

		const uploads: Array<{ id: string; size: number }> = [];
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				const buf = await req.arrayBuffer();
				uploads.push({ id: url.pathname, size: buf.byteLength });
				return new Response('ok');
			},
		});

		const prevHome = process.env.HOME;
		const testHome = join(root, 'test-home');
		mkdirSync(testHome, { recursive: true });
		process.env.HOME = testHome;

		try {
			const config = loadConfig({
				YOAL_CONTROL_URL: 'http://127.0.0.1:9',
				YOAL_NODE_TOKEN: 'tok',
				YOAL_BUILD_DIR: buildDir,
				YOAL_BUILDER_SYSTEMD: 'false',
				YOAL_BUILDER_USER: 'none',
			});

			const logsByBuild = new Map<string, string[]>();
			const reports: Array<{ buildId: string; report: BuildReport }> = [];
			const fakeClient = {
				next: async () => null,
				log: async (buildId: string, chunk: BuildLogChunk) => {
					const list = logsByBuild.get(buildId) ?? [];
					list.push(...chunk.lines);
					logsByBuild.set(buildId, list);
				},
				report: async (buildId: string, report: BuildReport) => {
					reports.push({ buildId, report });
				},
			} as unknown as ControlClient;

			const runner = new JobRunner(config, fakeClient);
			const cmd =
				'mkdir -p dist && cp index.html dist/ && ' +
				'if [ -f "$BUN_INSTALL_CACHE_DIR/marker" ]; then echo "CACHE=HIT:$(cat "$BUN_INSTALL_CACHE_DIR/marker")"; ' +
				'else echo "CACHE=MISS"; echo "$BUILD_LABEL" > "$BUN_INSTALL_CACHE_DIR/marker"; fi';

			const runOne = async (id: string, overrides: Partial<BuildJob> & { label: string }) => {
				await runner.run({
					buildId: id,
					projectId: overrides.projectId ?? 'prj_one',
					repoUrl: repo,
					ref: overrides.ref ?? 'main',
					commitSha: null,
					rootDir: '.',
					buildCommand: `export BUILD_LABEL=${overrides.label}; ${cmd}`,
					outputDir: 'dist',
					uploadUrl: `${server.url.origin}/${id}.zip`,
					trust: overrides.trust ?? 'trusted',
					cacheEpoch: overrides.cacheEpoch ?? 0,
				});
			};

			// 1. First trusted build populates project one's trusted cache.
			await runOne('b1', { label: 'main-1' });
			expect(logsByBuild.get('b1')).toContain('CACHE=MISS');

			// 2. Second trusted build for same project hits the warm cache.
			await runOne('b2', { label: 'main-2' });
			expect(logsByBuild.get('b2')).toContain('CACHE=HIT:main-1');

			// 3. Untrusted build for same project must NOT see or overwrite main's cache.
			await runOne('b3', { ref: 'feature/pr', trust: 'untrusted', label: 'pr-poison' });
			expect(logsByBuild.get('b3')).toContain('CACHE=MISS');

			// 4. Another project must NOT see project one's cache.
			await runOne('b4', { projectId: 'prj_two', label: 'other-proj' });
			expect(logsByBuild.get('b4')).toContain('CACHE=MISS');

			// 5. Trusted build for project one still sees its unpoisoned trusted cache.
			await runOne('b5', { label: 'main-3' });
			expect(logsByBuild.get('b5')).toContain('CACHE=HIT:main-1');

			// 6. Bumping cacheEpoch clears project one's cache.
			await runOne('b6', { cacheEpoch: 1, label: 'after-clear' });
			expect(logsByBuild.get('b6')).toContain('CACHE=MISS');

			// 7. Subsequent build at epoch 1 hits the freshly populated cache.
			await runOne('b7', { cacheEpoch: 1, label: 'after-clear-2' });
			expect(logsByBuild.get('b7')).toContain('CACHE=HIT:after-clear');

			// Every build succeeded.
			const finalStatuses = reports.filter((r) => r.report.status !== 'building').map((r) => r.report.status);
			expect(finalStatuses).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded', 'succeeded', 'succeeded', 'succeeded']);
		} finally {
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			server.stop(true);
		}
	}, 20_000);
});

describe('pumpLines', () => {
	function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
		const enc = new TextEncoder();
		return new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(enc.encode(chunk));
				controller.close();
			},
		});
	}

	test('keeps every byte of an oversized unterminated line, in bounded pieces', async () => {
		const line = 'a'.repeat(100_000);
		const chunks = [line.slice(0, 40_000), line.slice(40_000, 80_000), line.slice(80_000)];
		const emitted: string[] = [];
		await pumpLines(streamOf(chunks), 'stdout', (_stream, text) => emitted.push(text));
		expect(emitted.every((text) => text.length <= 16_384)).toBe(true);
		expect(emitted.join('')).toBe(line);
	});
});
