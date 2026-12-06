import { describe, expect, test } from 'bun:test';
import { type PipelineWorkflowIssue } from './pipeline.ts';
import {
	coerceDispatchInputs,
	expandMatrix,
	parseWorkflow,
	PipelineWorkflowError,
	topologicalJobOrder,
} from './pipeline-workflow.ts';

const PATH = '.yoal/workflows/ci.yml';

function yaml(text: string): unknown {
	return Bun.YAML.parse(text);
}

function issuesOf(doc: unknown): PipelineWorkflowIssue[] {
	try {
		parseWorkflow(doc, PATH);
	} catch (error) {
		if (error instanceof PipelineWorkflowError) return error.issues;
		throw error;
	}
	return [];
}

/** A minimal valid workflow with one job, overridable per test. */
function minimal(job: Record<string, unknown> = {}, top: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		on: 'push',
		jobs: { build: { 'runs-on': 'linux', steps: [{ run: 'echo hi' }], ...job } },
		...top,
	};
}

describe('parseWorkflow', () => {
	test('a realistic CI workflow with every supported feature', () => {
		const workflow = parseWorkflow(
			yaml(`
name: Build and release
run-name: Release \${{ inputs.version }} by \${{ github.actor }}
on:
  push:
    branches: [main, 'release/**', '!release/old']
    tags: ['v*']
    paths-ignore: ['docs/**', '**.md']
  pull_request:
    types: [opened, synchronize, labeled]
    branches-ignore: [experimental]
    paths: ['src/**']
  workflow_dispatch:
    inputs:
      version: { description: Version to release, required: true, type: string }
      level: { type: choice, options: [patch, minor, major], default: patch }
      dry: { type: number, default: 1 }
      target: { type: environment }
  schedule:
    - cron: '0 3 * * 1'
    - cron: '*/30 * * * *'
env:
  CI: true
  RETRIES: 3
  TOKEN: \${{ secrets.TOKEN }}
defaults:
  run: { shell: bash, working-directory: app }
permissions:
  contents: read
  id-token: write
jobs:
  lint:
    runs-on: { group: big, labels: [linux, x64] }
    timeout-minutes: 10
    steps:
      - name: Install
        run: |
          bun install
          bun run lint
        env: { NODE_ENV: test }
      - run: echo "\${{ toJSON(github.event) }}"
        shell: sh -e {0}
        continue-on-error: true
        timeout-minutes: 5
        if: \${{ failure() }}
  test:
    name: Test \${{ matrix.os }}
    needs: [lint]
    if: \${{ !cancelled() && needs.lint.result == 'success' }}
    runs-on: \${{ matrix.os }}
    continue-on-error: \${{ matrix.experimental }}
    concurrency: test-\${{ matrix.os }}
    strategy:
      fail-fast: false
      max-parallel: 2
      matrix:
        os: [linux, macos]
        node: [20, 22]
        include:
          - os: linux
            experimental: true
        exclude:
          - os: macos
            node: 20
    container:
      image: node:\${{ matrix.node }}
      env: { TZ: UTC }
      options: --health-cmd "pg_isready -U postgres"
    services:
      redis:
        image: redis:7
        ports: [6379, '8080:80']
        options: --health-cmd="redis-cli ping"
    env: { MATRIX_OS: '\${{ matrix.os }}' }
    outputs:
      result: \${{ steps.run.outputs.result }}
    steps:
      - id: run
        run: bun test --node \${{ matrix.node }}
        working-directory: packages/\${{ matrix.os }}
  release:
    needs: [lint, test]
    runs-on: linux
    environment: { name: release, url: 'https://example.com/\${{ steps.pub.outputs.id }}' }
    defaults: { run: { shell: sh } }
    steps:
      - uses: actions/upload-artifact@v4
        with: { name: dist, retention-days: 5, compress: false }
      - id: pub
        uses: yoal/deploy@v1
        with: { project: web, archive: true }
`),
			PATH,
		);
		expect(workflow.name).toBe('Build and release');
		expect(workflow.runName).toBe('Release ${{ inputs.version }} by ${{ github.actor }}');
		expect(workflow.env).toEqual({ CI: 'true', RETRIES: '3', TOKEN: '${{ secrets.TOKEN }}' });
		expect(workflow.defaults).toEqual({ shell: 'bash', workingDirectory: 'app' });
		expect(workflow.on.push?.branches).toEqual(['main', 'release/**', '!release/old']);
		expect(workflow.on.push?.pathsIgnore).toEqual(['docs/**', '**.md']);
		expect(workflow.on.pullRequest?.types).toEqual(['opened', 'synchronize', 'labeled']);
		expect(workflow.on.schedule).toEqual(['0 3 * * 1', '*/30 * * * *']);
		expect(workflow.on.workflowDispatch?.inputs.level).toEqual({ type: 'choice', description: null, required: false, default: 'patch', options: ['patch', 'minor', 'major'] });
		expect(workflow.on.workflowDispatch?.inputs.dry?.default).toBe(1);

		const lint = workflow.jobs.lint!;
		expect(lint.runsOn).toEqual(['linux', 'x64']);
		expect(lint.timeoutMinutes).toBe(10);
		expect(lint.steps[0]!.name).toBe('Install');
		expect(lint.steps[1]!).toMatchObject({
			name: 'Run echo "${{ toJSON(github.event) }}"',
			shell: 'sh -e {0}',
			continueOnError: true,
			timeoutMinutes: 5,
			if: 'failure()',
		});

		const testJob = workflow.jobs.test!;
		expect(testJob.if).toBe("!cancelled() && needs.lint.result == 'success'");
		expect(testJob.runsOn).toEqual(['${{ matrix.os }}']);
		expect(testJob.continueOnError).toBe('${{ matrix.experimental }}');
		expect(testJob.concurrency).toEqual({ group: 'test-${{ matrix.os }}', cancelInProgress: false });
		expect(testJob.strategy.failFast).toBe(false);
		expect(testJob.strategy.maxParallel).toBe(2);
		expect(testJob.container).toEqual({ image: 'node:${{ matrix.node }}', env: { TZ: 'UTC' }, ports: [], healthCmd: 'pg_isready -U postgres' });
		expect(testJob.services.redis).toEqual({ image: 'redis:7', env: {}, ports: ['6379', '8080:80'], healthCmd: 'redis-cli ping' });
		expect(testJob.steps[0]!.workingDirectory).toBe('packages/${{ matrix.os }}');
		expect(expandMatrix(testJob.strategy.matrix as Record<string, unknown>)).toEqual([
			{ os: 'linux', node: 20, experimental: true },
			{ os: 'linux', node: 22, experimental: true },
			{ os: 'macos', node: 22 },
		]);

		const release = workflow.jobs.release!;
		expect(release.environment).toEqual({ name: 'release', url: 'https://example.com/${{ steps.pub.outputs.id }}' });
		expect(release.defaults).toEqual({ shell: 'sh', workingDirectory: null });
		expect(release.steps[0]!.with).toEqual({ name: 'dist', 'retention-days': '5', compress: 'false' });
		expect(topologicalJobOrder(workflow)).toEqual(['lint', 'test', 'release']);
	});
});

describe('parseWorkflow issues', () => {
	const cases: [string, unknown, string, RegExp][] = [
		['unknown top-level key', minimal({}, { nmae: 'x' }), 'nmae', /Unknown key 'nmae'/],
		['remote reusable workflow', { on: 'push', jobs: { c: { uses: 'acme/shared/.github/workflows/build.yml@v1' } } }, 'jobs.c.uses', /Remote reusable workflows are not supported yet/],
		['caller with uses secrets context', { on: 'push', jobs: { c: { uses: './.yoal/workflows/x.yml', with: { t: '${{ secrets.T }}' } } } }, 'jobs.c.with.t', /Context 'secrets' is not available/],
		['action path traversal', minimal({ steps: [{ uses: 'acme/actions/../x@v1' }] }), 'jobs.build.steps[0].uses', /Invalid action path/],
		['action ref traversal', minimal({ steps: [{ uses: 'acme/actions@../../x' }] }), 'jobs.build.steps[0].uses', /Invalid action ref/],
		['local action escaping the workspace', minimal({ steps: [{ uses: './a/../../outside' }] }), 'jobs.build.steps[0].uses', /must stay inside the workspace/],
		['service options', minimal({ services: { db: { image: 'postgres', options: '--health-cmd pg_isready --health-interval 10s --privileged' } } }), 'jobs.build.services.db.options', /'--privileged' is not supported/],
		['matrix too big', minimal({ strategy: { matrix: { a: range(20), b: range(20) } } }), 'jobs.build.strategy.matrix', /max 256/],
		['secrets in runs-on', minimal({ 'runs-on': ['${{ secrets.LABEL }}'] }), 'jobs.build.runs-on[0]', /Context 'secrets' is not available/],
	];

	test.each(cases)('%s', (_name, doc, path, message) => {
		const issues = issuesOf(doc);
		const match = issues.find((issue) => issue.path === path && message.test(issue.message));
		if (!match) throw new Error(`Expected an issue at '${path}' matching ${message}, got ${JSON.stringify(issues, null, 2)}`);
	});

	test('cycles are reported with the path through them', () => {
		const issues = issuesOf({
			on: 'push',
			jobs: {
				a: { 'runs-on': 'x', needs: 'c', steps: [{ run: 'x' }] },
				b: { 'runs-on': 'x', needs: 'a', steps: [{ run: 'x' }] },
				c: { 'runs-on': 'x', needs: 'b', steps: [{ run: 'x' }] },
				d: { 'runs-on': 'x', steps: [{ run: 'x' }] },
			},
		});
		expect(issues).toEqual([{ path: 'jobs.b.needs', message: 'Dependency cycle: a → c → b → a' }]);
	});
});

function range(n: number): number[] {
	return Array.from({ length: n }, (_, i) => i);
}

describe('expandMatrix', () => {
	test('exclude is a partial match and runs before include (GitHub docs)', () => {
		const combos = expandMatrix({
			os: ['macos-latest', 'windows-latest'],
			version: [12, 14, 16],
			environment: ['staging', 'production'],
			exclude: [
				{ os: 'macos-latest', version: 12, environment: 'production' },
				{ os: 'windows-latest', version: 16 },
			],
		});
		expect(combos).toHaveLength(9);
		expect(combos).not.toContainEqual({ os: 'macos-latest', version: 12, environment: 'production' });
		expect(combos.filter((combo) => combo.os === 'windows-latest' && combo.version === 16)).toEqual([]);

		expect(
			expandMatrix({
				os: ['a', 'b'],
				exclude: [{ os: 'a' }],
				include: [{ os: 'a', extra: true }],
			}),
		).toEqual([{ os: 'b' }, { os: 'a', extra: true }]);
	});

	test('limits and errors', () => {
		expect(expandMatrix({ a: range(16), b: range(16) })).toHaveLength(256);
		expect(() => expandMatrix({ a: range(16), b: range(17) })).toThrow(PipelineWorkflowError);
		expect(() => expandMatrix({ a: range(1000), b: range(1000), c: range(1000) })).toThrow(/max 256/);
		expect(() => expandMatrix({ a: 'x' })).toThrow(/must be a list/);
		expect(() => expandMatrix({ a: [] })).toThrow(/no values/);
		expect(() => expandMatrix({})).toThrow(/at least one axis/);
		expect(() => expandMatrix({ a: [1], include: ['x'] })).toThrow(/list of mappings/);
	});
});

describe('coerceDispatchInputs', () => {
	const workflow = parseWorkflow(
		minimal(
			{},
			{
				on: {
					workflow_dispatch: {
						inputs: {
							version: { type: 'string', required: true },
							level: { type: 'choice', options: ['patch', 'minor'], default: 'patch' },
							dry: { type: 'boolean', default: true },
							force: { type: 'boolean' },
							count: { type: 'number', default: 2 },
							limit: { type: 'number' },
							note: { description: 'free text' },
							target: { type: 'environment', default: 'staging' },
						},
					},
				},
			},
		),
		PATH,
	);

	test('rejects missing, unknown and mistyped inputs, all at once', () => {
		try {
			coerceDispatchInputs(workflow, { level: 'major', dry: 'maybe', count: 'many', bogus: 1 });
			throw new Error('expected a throw');
		} catch (error) {
			expect(error).toBeInstanceOf(PipelineWorkflowError);
			expect((error as PipelineWorkflowError).issues.map((issue) => issue.path)).toEqual(['inputs.bogus', 'inputs.version', 'inputs.level', 'inputs.dry', 'inputs.count']);
		}
		expect(() => coerceDispatchInputs(workflow, { version: '' })).toThrow(/required/);
	});
});
