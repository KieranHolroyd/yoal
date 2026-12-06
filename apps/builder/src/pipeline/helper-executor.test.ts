import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, type BuilderConfig } from '../config.ts';
import { PipelineExecutor } from './executor.ts';
import { gitRepo } from './git-fixture.ts';
import {
	type HelperPipelineCapabilities,
	type HelperPipelineStart,
	type HelperPipelineStatus,
	type PipelineHelper,
} from './helper-client.ts';
import { jobClaim, startFakeControlPlane, stepSpec, type FakeControlPlane } from './test-server.ts';

const root = mkdtempSync(join(tmpdir(), 'yoal-helper-executor-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const origin = gitRepo(join(root, 'origin'));
const sha = origin.commit({ 'README.md': 'hello\n' }, 'initial');
const buildDir = join(root, 'build');

let fake: FakeControlPlane;
beforeEach(() => {
	fake = startFakeControlPlane({ secrets: { DB_PASSWORD: 'hunter2-secret' } });
});
afterEach(() => fake.stop());

function config(overrides: Partial<BuilderConfig> = {}): BuilderConfig {
	return {
		...loadConfig(
			{ YOAL_CONTROL_URL: fake.url, YOAL_NODE_TOKEN: 'node', YOAL_BUILD_DIR: buildDir, YOAL_BUILDER_SYSTEMD: 'false' },
			{ platform: 'darwin', isRoot: false, has: () => false, arch: 'arm64', exists: () => false },
		),
		pipelineIsolation: 'container',
		...overrides,
	};
}

const caps: HelperPipelineCapabilities = {
	podman: '5.4.2',
	runtimes: ['runc', 'runsc'],
	userns: true,
	fuse: true,
	kvm: false,
	stepBinary: true,
	buildsRoot: buildDir,
	buildkit: { version: '0.34.2', image: 'docker.io/moby/buildkit@sha256:x' },
};

/** A scripted helper: each status call returns the next state; `onStart` can write runner.log. */
class FakeHelper implements PipelineHelper {
	starts: HelperPipelineStart[] = [];
	stops: Array<{ jobId: string; force: boolean }> = [];
	cleanups: string[] = [];
	private index = 0;
	constructor(
		private readonly script: Array<Partial<HelperPipelineStatus>>,
		private readonly onStart: (request: HelperPipelineStart) => void = () => undefined,
	) {}
	async capabilities() {
		return caps;
	}
	async start(request: HelperPipelineStart) {
		this.starts.push(request);
		this.onStart(request);
		return this.make({ state: 'starting' }, request.jobId);
	}
	async status(jobId: string) {
		const next = this.script[Math.min(this.index++, this.script.length - 1)]!;
		return this.make(next, jobId);
	}
	async stop(jobId: string, force = false) {
		this.stops.push({ jobId, force });
	}
	async cleanup(jobId: string) {
		this.cleanups.push(jobId);
	}
	async list() {
		return ['job_old'];
	}
	private make(partial: Partial<HelperPipelineStatus>, jobId: string): HelperPipelineStatus {
		return { jobId, state: 'running', exitCode: null, oomKilled: false, error: null, events: [], ...partial };
	}
}

describe('PipelineExecutor through yoal-helper', () => {
	test('starts the job through the helper verbs, follows it, tails runner.log and cleans up', async () => {
		const lines: string[] = [];
		const claim = {
			...jobClaim({
				cloneUrl: origin.dir,
				sha,
				token: fake.token,
				steps: [stepSpec({ run: 'true' })],
				job: {
					runsOn: ['linux', 'oci-build'],
					services: { postgres: { image: 'postgres:17', env: { POSTGRES_PASSWORD: '${{ secrets.DB_PASSWORD }}' }, ports: [], healthCmd: 'pg_isready' } },
				},
			}),
			runtime: 'runsc' as const,
			buildkit: true,
			buildkitCacheScope: 'repo_1:trusted',
		};
		const helper = new FakeHelper(
			[
				{ state: 'starting', events: ['Pulled docker.io/library/node:24-bookworm in 1.0s'] },
				{ state: 'running', events: ['Pulled docker.io/library/node:24-bookworm in 1.0s', 'Service postgres is healthy'] },
				{ state: 'exited', exitCode: 0 },
			],
			(request) => {
				const log = join(buildDir, 'pipelines', request.jobId, 'runner.log');
				writeFileSync(log, '2026-11-08T00:00:00.1Z stdout F step runner up\n2026-11-08T00:00:00.2Z stderr P half \n');
				appendFileSync(log, '2026-11-08T00:00:00.3Z stderr F line with hunter2-secret\n');
			},
		);
		await new PipelineExecutor(config(), (line) => lines.push(line), { helper }).run(claim);

		expect(helper.starts).toHaveLength(1);
		const start = helper.starts[0]!;
		expect(start).toMatchObject({
			jobId: 'job_test1',
			image: 'docker.io/library/node:24-bookworm',
			memoryMb: 2048,
			cpus: 2,
			runtime: 'runsc',
			profile: 'oci-build',
			buildkit: true,
			buildkitCacheScope: 'repo_1:trusted',
		});
		expect(start.env).toContain(`YOAL_JOB_TOKEN=${fake.token}`);
		expect(start.env.some((entry) => entry.startsWith('YOAL_CONTROL_URL='))).toBe(true);
		expect(start.services).toEqual([
			{ name: 'postgres', image: 'docker.io/library/postgres:17', env: ['POSTGRES_PASSWORD=hunter2-secret'], healthCmd: 'pg_isready' },
		]);
		// The step runner completes a successful job itself; the executor only reports failures.
		expect(fake.completes).toHaveLength(0);
		const system = fake.stepLog(-1).join('\n');
		expect(system).toContain('Pulled docker.io/library/node:24-bookworm in 1.0s');
		expect(system).toContain('Service postgres is healthy');
		expect(system).toContain('(runtime runsc)');
		expect(lines).toContain('job_test1 | step runner up');
		expect(lines).toContain('job_test1 | half line with ***');
		expect(helper.cleanups).toEqual(['job_test1']);
		expect(existsSync(join(buildDir, 'pipelines', 'job_test1'))).toBe(false);
	}, 30_000);
});
