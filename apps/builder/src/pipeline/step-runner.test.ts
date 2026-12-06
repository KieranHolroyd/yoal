import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineJobClaim } from '@yoal/contracts';
import { JobApi } from './client.ts';
import { StepRunner } from './step-runner.ts';
import { jobClaim, startFakeControlPlane, stepSpec, type FakeControlPlane } from './test-server.ts';

const SECRET = 'sup3r-s3cret-value';
const root = mkdtempSync(join(tmpdir(), 'yoal-step-runner-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let fake: FakeControlPlane;
let workspace: string;
let counter = 0;

beforeEach(() => {
	fake = startFakeControlPlane({ secrets: { MY_SECRET: SECRET } });
	const dir = join(root, `job-${++counter}`);
	workspace = join(dir, 'workspace');
	mkdirSync(workspace, { recursive: true });
	mkdirSync(join(dir, 'home'), { recursive: true });
});
afterEach(() => fake.stop());

function makeRunner(
	claim: PipelineJobClaim,
	options: { killGraceMs?: number; actionsBaseUrl?: string; baseEnv?: Record<string, string | undefined> } = {},
): StepRunner {
	const dir = join(workspace, '..');
	return new StepRunner({
		claim,
		api: new JobApi(fake.url, fake.token),
		paths: { workspace, temp: join(dir, 'tmp'), home: join(dir, 'home'), toolCache: join(dir, 'home', 'tool-cache') },
		runnerName: 'test-runner',
		diagnostics: () => undefined,
		logFlushMs: 50,
		killGraceMs: options.killGraceMs ?? 500,
		baseEnv: options.baseEnv,
		// Never github.com in tests: an unserved port fails fast.
		actions: { baseUrl: options.actionsBaseUrl ?? 'http://127.0.0.1:9' },
	});
}

describe('StepRunner end-to-end (real bash, fake control plane)', () => {
	test('outputs, $YOAL_ENV, $YOAL_PATH, env layering, masking and job outputs', async () => {
		mkdirSync(join(workspace, 'tools'));
		writeFileSync(join(workspace, 'tools', 'hello-tool'), '#!/bin/sh\necho tool-ran\n', { mode: 0o755 });
		const claim = jobClaim({
			workflowEnv: { LEVEL: 'workflow', WF_ONLY: 'wf' },
			job: {
				env: { LEVEL: 'job', DERIVED: '${{ env.WF_ONLY }}-${{ matrix.node }}' },
				outputs: { greeting: '${{ steps.first.outputs.greeting }}', leak: '${{ secrets.MY_SECRET }}', multi: '${{ steps.first.outputs.multi }}' },
			},
			steps: [
				stepSpec({
					id: 'first',
					run: [
						'echo "greeting=hello" >> "$YOAL_OUTPUT"',
						'{ echo "multi<<EOF"; echo "line one"; echo "line two"; echo "EOF"; } >> "$GITHUB_OUTPUT"',
						'echo "FROM_FILE=file-value" >> "$GITHUB_ENV"',
						'echo "$YOAL_WORKSPACE/tools" >> "$YOAL_PATH"',
						'echo "::set-output name=legacy::old-style"',
						'echo "secret: $MY"',
						'printf "%s" "$MY" | base64',
						'echo "::add-mask::dynamic-value"',
						'echo "dynamic-value is hidden"',
						'echo "level=$LEVEL derived=$DERIVED ci=$CI gh=$GITHUB_ACTIONS sha=$GITHUB_SHA ref_name=$YOAL_REF_NAME"',
						'echo "token=${YOAL_JOB_TOKEN:-unset}"',
					].join('\n'),
					env: { MY: '${{ secrets.MY_SECRET }}', LEVEL: 'step' },
				}),
				stepSpec({
					run: 'echo "got ${{ steps.first.outputs.greeting }} $FROM_FILE ${{ steps.first.outputs.legacy }} level=$LEVEL"\nhello-tool',
				}),
			],
		});
		const { complete, delivered } = await makeRunner(claim).run();
		expect(delivered).toBe(true);
		expect(complete.conclusion).toBe('success');
		expect(fake.completes).toEqual([complete]);
		// The secret-bearing job output is dropped, as on GitHub.
		expect(complete.outputs).toEqual({ greeting: 'hello', multi: 'line one\nline two' });

		const first = fake.stepLog(0).join('\n');
		expect(first).toContain('secret: ***');
		expect(first).toContain('*** is hidden');
		expect(first).toContain('level=step derived=wf-24 ci=true gh=true sha=' + 'a'.repeat(40) + ' ref_name=main');
		expect(first).toContain('token=unset');
		expect(first).not.toContain('::add-mask::');
		const second = fake.stepLog(1).join('\n');
		expect(second).toContain('got hello file-value old-style level=job');
		expect(second).toContain('tool-ran');

		const all = fake.logText();
		expect(all).not.toContain(SECRET);
		expect(all).not.toContain(Buffer.from(SECRET).toString('base64'));
		expect(all).not.toContain('dynamic-value');

		const steps = fake.finalSteps();
		expect(steps.get(0)).toMatchObject({ conclusion: 'success', outputs: { greeting: 'hello', legacy: 'old-style' } });
		expect(steps.get(1)?.conclusion).toBe('success');
		expect(fake.steps[0]).toEqual({ index: 0, report: { status: 'in_progress', name: expect.any(String) } });
	});

	test('failure skips later steps except failure()/always(); job fails', async () => {
		const claim = jobClaim({
			steps: [
				stepSpec({ id: 'boom', run: 'echo before\nexit 3\necho never' }),
				stepSpec({ run: 'echo should-not-run' }),
				stepSpec({ if: 'failure()', run: 'echo on-failure ${{ steps.boom.outcome }}' }),
				stepSpec({ if: '${{ always() }}', run: 'echo always-ran job=${{ job.status }}' }),
				stepSpec({ if: "steps.boom.outcome == 'failure'", run: 'echo implicit-success-guard' }),
			],
		});
		const { complete } = await makeRunner(claim).run();
		expect(complete.conclusion).toBe('failure');
		const steps = fake.finalSteps();
		expect([0, 1, 2, 3, 4].map((index) => steps.get(index)?.conclusion)).toEqual(['failure', 'skipped', 'success', 'success', 'skipped']);
		expect(fake.stepLog(0)).toContain('Process completed with exit code 3.');
		expect(fake.stepLog(0)).not.toContain('never');
		expect(fake.stepLog(2)).toContain('on-failure failure');
		expect(fake.logText()).not.toContain('should-not-run');
		expect(fake.stepLog(3)).toContain('always-ran job=failure');
	});

	test('working-directory must stay inside the workspace', async () => {
		mkdirSync(join(workspace, 'sub'));
		const claim = jobClaim({
			job: { defaults: { shell: null, workingDirectory: 'sub' } },
			steps: [stepSpec({ run: 'pwd' }), stepSpec({ if: 'always()', run: 'pwd', workingDirectory: '../..' })],
		});
		const { complete } = await makeRunner(claim).run();
		expect(complete.conclusion).toBe('failure');
		expect(fake.stepLog(0).some((line) => line.endsWith('/workspace/sub'))).toBe(true);
		expect(fake.stepLog(1).join('\n')).toContain('outside the workspace');
	});
});
