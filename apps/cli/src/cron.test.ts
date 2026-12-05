import { describe, expect, test } from 'bun:test';
import { parseArgs, type FlagSpec } from './args.ts';
import {
	createBody,
	formatGap,
	definitionFlagSpec,
	overviewTable,
	parseCallArg,
	parseHeader,
	previewLines,
	resultPreview,
	runDetails,
	runExitCode,
	runSummary,
	runTable,
	scheduleDetails,
	scheduleTable,
	updateBody,
	type CronRunView,
	type CronScheduleView,
} from './cron.ts';
import { waitForRun } from './commands/cron.ts';

const spec = { json: { type: 'boolean' }, ...(definitionFlagSpec as unknown as FlagSpec) } as FlagSpec;
const files: Record<string, string> = {
	'body.json': '{"hello":"{{runId}}"}',
	'spec.json': JSON.stringify({ name: 'from-file', schedule: '@hourly', target: { type: 'http', url: 'https://f.example/' }, maxRetries: 4 }),
};
const readFile = (path: string) => {
	const text = files[path];
	if (text === undefined) throw new Error(`no ${path}`);
	return text;
};
const create = (argv: string[]) => {
	const args = parseArgs(argv, spec);
	return createBody(args.positionals[0], args, { readFile });
};
const update = (argv: string[]) => updateBody(parseArgs(argv, spec), { readFile });

describe('yoal cron create → body', () => {
	test('http with headers, body, signing and policies', () => {
		expect(
			create([
				'cleanup',
				'--schedule',
				'0 3 * * *',
				'--tz',
				'Europe/London',
				'--http',
				'https://api.example.com/cron',
				'-X',
				'put',
				'-H',
				'Authorization: Bearer abc:def',
				'-H',
				'X-Team: ops',
				'--body-file',
				'body.json',
				'--sign',
				'--success',
				'200,204',
				'--timeout',
				'2m',
				'--retries',
				'3',
				'--retry-on',
				'any',
				'--concurrency',
				'replace',
				'--catch-up',
				'skip',
				'--pause-after',
				'5',
				'--no-store-response',
				'--run-as',
				'sa-cron',
				'--paused',
				'--description',
				'Nightly tidy',
			]),
		).toEqual({
			name: 'cleanup',
			schedule: '0 3 * * *',
			timezone: 'Europe/London',
			description: 'Nightly tidy',
			timeoutSeconds: 120,
			maxRetries: 3,
			retryOn: 'any',
			concurrency: 'replace',
			catchUp: 'skip',
			pauseAfterFailures: 5,
			storeResponse: false,
			runAs: { serviceAccount: 'sa-cron' },
			enabled: false,
			target: {
				type: 'http',
				url: 'https://api.example.com/cron',
				method: 'PUT',
				headers: { Authorization: 'Bearer abc:def', 'X-Team': 'ops' },
				body: '{"hello":"{{runId}}"}',
				successStatuses: [200, 204],
				sign: true,
			},
		});
	});

	test('database call with typed arguments', () => {
		expect(
			create(['stats', '-s', '@hourly', '--database', 'app-db', '--function', 'public.refresh', '--arg', '30', '--arg', 'daily', '--arg', 'null', '--arg', '"7"', '--arg', 'true', '--call', '--role', 'reporting']).target,
		).toEqual({ type: 'database', database: 'app-db', function: 'public.refresh', args: [30, 'daily', null, '7', true], mode: 'call', role: 'reporting' });
		expect(() => create(['stats', '-s', '@hourly', '--database', 'app-db'])).toThrow(/--function/);
		expect(() => parseCallArg('{"a":1}')).toThrow(/object/);
	});

	test('queue, function, app and job targets', () => {
		expect(create(['q', '-s', '@daily', '--queue', 'events/nightly', '--body', '{"k":1}', '--delay', '30s']).target).toEqual({
			type: 'queue',
			broker: 'events',
			queue: 'nightly',
			body: '{"k":1}',
			delaySeconds: 30,
		});
		expect(create(['f', '-s', '@daily', '--function-project', 'my-fn', '--cron', '0 * * * *']).target).toEqual({ type: 'function', project: 'my-fn', cron: '0 * * * *' });
		expect(create(['f', '-s', '@daily', '--function-project', 'my-fn', '--path', '/tasks', '-X', 'GET']).target).toEqual({ type: 'function', project: 'my-fn', path: '/tasks', method: 'GET' });
		expect(create(['a', '-s', '@daily', '--app', 'api', '--path', '/internal/cron']).target).toEqual({ type: 'app', project: 'api', path: '/internal/cron' });
		expect(create(['j', '-s', '@daily', '--job', 'api/send-digests']).target).toEqual({ type: 'job', project: 'api', job: 'send-digests' });
	});

	test('mistakes are caught before the request', () => {
		expect(() => create(['x', '-s', '@daily'])).toThrow(/Give a target/);
		expect(() => create(['x', '--http', 'https://a.example'])).toThrow(/--schedule/);
		expect(() => create(['x', '-s', '@daily', '--http', 'https://a', '--app', 'api'])).toThrow(/Pick one target/);
		expect(() => create(['x', '-s', '@daily', '--app', 'api'])).toThrow(/--path/);
		expect(() => create(['x', '-s', '@daily', '--queue', 'nightly'])).toThrow(/<broker>\/<queue>/);
		expect(() => create(['x', '-s', '@daily', '--job', 'api'])).toThrow(/<project>\/<job>/);
		expect(() => create(['x', '-s', '@daily', '--http', 'https://a', '--arg', '1'])).toThrow(/--arg does not apply to a --http/);
		expect(() => create(['x', '-s', '@daily', '--http', 'https://a', '-X', 'TRACE'])).toThrow(/--method/);
		expect(() => create(['x', '-s', '@daily', '--function-project', 'f', '--cron', '@hourly', '--body', 'x'])).toThrow(/no --method/);
		expect(() => create(['x', '-s', '@daily', '--http', 'https://a', '--concurrency', 'sometimes'])).toThrow(/forbid/);
		expect(() => parseHeader('NoColon')).toThrow(/Name: value/);
	});

	test('a raw spec file is the base and flags override it', () => {
		expect(create(['--from-file', 'spec.json', '--retries', '1'])).toEqual({
			name: 'from-file',
			schedule: '@hourly',
			target: { type: 'http', url: 'https://f.example/' },
			maxRetries: 1,
		});
		expect(create(['renamed', '--json-body', '{"schedule":"@daily","target":{"type":"job","project":"a","job":"b"}}']).name).toBe('renamed');
		expect(() => create(['x', '--json-body', '[1]'])).toThrow(/JSON object/);
	});
});

describe('yoal cron update → body', () => {
	test('only what was passed', () => {
		expect(update(['ping', '--schedule', '*/5 * * * *'])).toEqual({ schedule: '*/5 * * * *' });
		expect(update(['ping', '--pause-after', 'off', '--description', '', '--run-as', 'creator', '--no-paused'])).toEqual({
			pauseAfterFailures: null,
			description: null,
			runAs: 'creator',
			enabled: true,
		});
		// A target without -H keeps the stored headers; --clear-headers removes them.
		expect(update(['ping', '--http', 'https://b.example'])).toEqual({ target: { type: 'http', url: 'https://b.example' } });
		expect(update(['ping', '--http', 'https://b.example', '--clear-headers'])).toEqual({ target: { type: 'http', url: 'https://b.example', headers: {} } });
		expect(() => update(['ping'])).toThrow(/Nothing to update/);
		expect(() => update(['ping', '-X', 'GET'])).toThrow(/give the target too/);
	});
});

function run(overrides: Partial<CronRunView> = {}): CronRunView {
	return {
		id: 'cronr_1',
		scheduleId: 'cron_1',
		scheduleName: 'ping',
		trigger: 'schedule',
		attempt: 1,
		status: 'succeeded',
		scheduledFor: '2026-12-01T10:05:00.000Z',
		runAt: '2026-12-01T10:05:00.000Z',
		startedAt: '2026-12-01T10:05:01.000Z',
		finishedAt: '2026-12-01T10:05:01.132Z',
		durationMs: 132,
		statusCode: 200,
		result: { encoding: 'utf8', body: 'ok', size: 2, truncated: false, durationMs: 132 },
		error: null,
		nodeTaskId: null,
		jobRunId: null,
		createdBy: null,
		createdAt: '2026-12-01T10:05:00.000Z',
		...overrides,
	};
}

function schedule(overrides: Partial<CronScheduleView> = {}): CronScheduleView {
	return {
		id: 'cron_1',
		name: 'ping',
		description: null,
		schedule: '0 9 * * 1-5',
		timezone: 'Europe/London',
		target: { type: 'http', url: 'https://example.com/hook', headerNames: ['Authorization'] },
		targetType: 'http',
		targetLabel: 'POST https://example.com/hook',
		timeoutSeconds: 30,
		maxRetries: 2,
		retryOn: 'transient',
		concurrency: 'forbid',
		catchUp: 'none',
		pauseAfterFailures: 3,
		storeResponse: true,
		allowPrivateNetwork: false,
		signed: true,
		runAs: { kind: 'serviceAccount', id: 'sa_1', name: 'cron-bot' },
		enabled: true,
		status: 'failing',
		pausedReason: null,
		consecutiveFailures: 2,
		nextRunAt: '2026-12-02T09:00:00.000Z',
		lastRun: run({ status: 'failed', statusCode: 503, error: 'example.com answered HTTP 503.' }),
		createdBy: 'user_1',
		createdAt: '2026-12-01T10:00:00.000Z',
		updatedAt: '2026-12-01T10:00:00.000Z',
		...overrides,
	};
}

describe('yoal cron formatting', () => {
	test('list and details', () => {
		const table = scheduleTable([schedule()]);
		expect(table).toContain('0 9 * * 1-5 (Europe/London)');
		expect(table).toContain('failing (2)');
		expect(table).toContain('failed 503');
		const details = scheduleDetails(schedule()).join('\n');
		expect(details).toContain('Runs as      service account cron-bot');
		expect(details).toContain('Headers      Authorization (values hidden)');
		expect(details).toContain('Auto-pause   after 3 failed runs in a row');
		expect(details).toContain('Last error   example.com answered HTTP 503.');
	});

	test('runs, summaries and exit codes', () => {
		expect(runSummary(run())).toBe('Run cronr_1 succeeded · HTTP 200 · 132ms');
		expect(runSummary(run({ status: 'failed', statusCode: 500, attempt: 2, error: 'boom' }))).toBe('Run cronr_1 failed · HTTP 500 · 132ms · attempt 2: boom');
		expect(runTable([run({ trigger: 'retry', attempt: 3 })])).toContain('retry #3');
		expect(runExitCode(run())).toBe(0);
		expect(runExitCode(run({ status: 'timeout' }))).toBe(124);
		expect(runExitCode(run({ status: 'cancelled' }))).toBe(130);
		expect(runExitCode(run({ status: 'skipped' }))).toBe(1);
		expect(resultPreview({ rowCount: 1, row: { refreshed: 12 }, truncated: false, durationMs: 4 })).toBe('{"refreshed":12}');
		expect(resultPreview({ encoding: 'base64', body: 'AAAA', size: 3, truncated: false })).toBe('(3 bytes, binary)');
		expect(runDetails(run()).join('\n')).toContain('Result:\n  ok');
	});

	test('preview and overview', () => {
		expect([formatGap(300), formatGap(5400), formatGap(30)]).toEqual(['5m', '1h30m', '30s']);
		expect(
			previewLines({ schedule: '0 9 * * 1-5', timezone: 'America/New_York', kind: 'cron', times: ['2026-12-07T14:00:00.000Z'], local: ['Mon 7 Dec 2026 09:00'], intervalSeconds: 86400 }),
		).toEqual(['2026-12-07 14:00:00Z  Mon 7 Dec 2026 09:00 America/New_York', '', 'Smallest gap: 1d']);
		expect(previewLines({ schedule: '@at 2020-01-01T00:00Z', timezone: 'UTC', kind: 'at', times: [], local: [], intervalSeconds: null })).toEqual([
			'@at 2020-01-01T00:00Z never fires again.',
		]);
		const table = overviewTable([
			{ kind: 'database-backup', name: 'app-db', owner: 'app-db', schedule: '0 3 * * *', timezone: 'UTC', enabled: true, nextRunAt: null, detail: 'database backup', href: null },
			{ kind: 'job', name: 'tidy', owner: 'shop', schedule: '0 * * * *', timezone: 'UTC', enabled: false, nextRunAt: null, detail: 'bun tidy', href: null },
		]);
		expect(table).toContain('backup');
		expect(table).toContain('tidy (off)');
	});

	test('waiting polls until the run finishes', async () => {
		const seen: number[] = [];
		const states = [run({ status: 'running', nodeTaskId: 'ntk_1' }), run({ status: 'succeeded' })];
		const messages: string[] = [];
		const done = await waitForRun(
			{
				getCronRun: async (_id: string, options?: { waitSeconds?: number }) => {
					seen.push(options?.waitSeconds ?? 0);
					return { run: states.shift()!, raw: null };
				},
			},
			run({ status: 'queued', nodeTaskId: 'ntk_1' }),
			(message) => messages.push(message),
		);
		expect(done.status).toBe('succeeded');
		expect(seen).toEqual([25, 25]);
		expect(messages).toEqual(['Waiting for the node to run cronr_1…']);
	});
});
