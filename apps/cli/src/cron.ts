import type { ParsedArgs } from './args.ts';
import { UsageError } from './errors.ts';
import { formatDuration, parseDuration } from './jobs.ts';
import { formatTime, renderTable, truncate } from './output.ts';

/**
 * Cron schedules (docs/CRON.md): view types mirrored from `@yoal/contracts` (cron-schedule.ts),
 * flag → request-body mapping, and formatting for `yoal cron`. The CLI bundle has no runtime
 * dependencies (D40), so the shapes are copied here; the server validates every field.
 */

export type CronTargetType = 'http' | 'database' | 'queue' | 'function' | 'app' | 'job';
export type CronRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'timeout' | 'cancelled' | 'skipped';
export type CronRunTrigger = 'schedule' | 'manual' | 'retry' | 'test';

export const CRON_CONCURRENCY = ['forbid', 'allow', 'replace'] as const;
export const CRON_CATCH_UP = ['none', 'skip'] as const;
export const CRON_RETRY_ON = ['transient', 'any'] as const;
export const CRON_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

export interface CronRunView {
	id: string;
	scheduleId: string;
	scheduleName: string;
	trigger: CronRunTrigger;
	attempt: number;
	status: CronRunStatus;
	scheduledFor: string;
	runAt: string;
	startedAt: string | null;
	finishedAt: string | null;
	durationMs: number | null;
	statusCode: number | null;
	result: unknown;
	error: string | null;
	nodeTaskId: string | null;
	jobRunId: string | null;
	createdBy: string | null;
	createdAt: string;
}

export interface CronScheduleView {
	id: string;
	name: string;
	description: string | null;
	schedule: string;
	timezone: string;
	target: Record<string, unknown>;
	targetType: CronTargetType;
	targetLabel: string;
	timeoutSeconds: number;
	maxRetries: number;
	retryOn: (typeof CRON_RETRY_ON)[number];
	concurrency: (typeof CRON_CONCURRENCY)[number];
	catchUp: (typeof CRON_CATCH_UP)[number];
	pauseAfterFailures: number | null;
	storeResponse: boolean;
	allowPrivateNetwork: boolean;
	signed: boolean;
	runAs: { kind: 'user' | 'serviceAccount'; id: string; name: string | null };
	enabled: boolean;
	status: 'active' | 'paused' | 'failing' | 'finished';
	pausedReason: string | null;
	consecutiveFailures: number;
	nextRunAt: string | null;
	lastRun: CronRunView | null;
	createdBy: string | null;
	createdAt: string;
	updatedAt: string;
	/** Present once, on create and rotate. */
	signingSecret?: string;
}

export interface CronPreviewView {
	schedule: string;
	timezone: string;
	kind: 'cron' | 'every' | 'at';
	times: string[];
	local: string[];
	intervalSeconds: number | null;
}

export interface ScheduleOverviewItem {
	kind: 'cron' | 'job' | 'function-cron' | 'pipeline' | 'database-backup';
	name: string;
	owner: string | null;
	schedule: string;
	timezone: string;
	enabled: boolean;
	nextRunAt: string | null;
	detail: string;
	href: string | null;
}

export function cronRunDone(status: CronRunStatus): boolean {
	return status !== 'queued' && status !== 'running';
}

// ---------------------------------------------------------------- flags → body

/** Flags that pick the target; exactly one on create, at most one on update. */
export const TARGET_FLAGS = ['http', 'database', 'queue', 'function-project', 'app', 'job'] as const;

/** Shared by create and update; `yoal cron create --help` documents them. */
export const definitionFlagSpec = {
	schedule: { type: 'string', short: 's' },
	tz: { type: 'string' },
	timezone: { type: 'string' },
	description: { type: 'string' },
	// targets
	http: { type: 'string' },
	database: { type: 'string' },
	queue: { type: 'string' },
	'function-project': { type: 'string' },
	app: { type: 'string' },
	job: { type: 'string' },
	// target details
	method: { type: 'string', short: 'X' },
	header: { type: 'string', short: 'H', multiple: true },
	'clear-headers': { type: 'boolean' },
	body: { type: 'string', short: 'd' },
	'body-file': { type: 'string' },
	'content-type': { type: 'string' },
	delay: { type: 'string' },
	sign: { type: 'boolean' },
	success: { type: 'string' },
	function: { type: 'string' },
	arg: { type: 'string', multiple: true },
	call: { type: 'boolean' },
	role: { type: 'string' },
	path: { type: 'string' },
	cron: { type: 'string' },
	// policies
	timeout: { type: 'string', short: 't' },
	retries: { type: 'string' },
	'retry-on': { type: 'string' },
	concurrency: { type: 'string' },
	'catch-up': { type: 'string' },
	'pause-after': { type: 'string' },
	'store-response': { type: 'boolean' },
	'run-as': { type: 'string' },
	'allow-private-network': { type: 'boolean' },
	paused: { type: 'boolean' },
	// raw input
	'from-file': { type: 'string', short: 'f' },
	'json-body': { type: 'string' },
} as const;

export interface BodyOptions {
	/** Reads `--body-file` and `--from-file`; injected so tests need no files. */
	readFile: (path: string) => string;
	mode: 'create' | 'update';
}

/** `Name: value` → [name, value]. */
export function parseHeader(raw: string): [string, string] {
	const colon = raw.indexOf(':');
	if (colon <= 0) throw new UsageError(`-H takes "Name: value" (got "${raw}").`);
	const name = raw.slice(0, colon).trim();
	const value = raw.slice(colon + 1).trim();
	if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) throw new UsageError(`"${name}" is not a valid header name.`);
	return [name, value];
}

/** `--arg` values are JSON scalars (`30`, `true`, `null`, `"30"`); anything that isn't JSON is a string. */
export function parseCallArg(raw: string): string | number | boolean | null {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return raw;
	}
	if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
	throw new UsageError(`--arg takes a string, number, boolean or null; "${raw}" is ${Array.isArray(value) ? 'an array' : 'an object'}.`);
}

/** `2xx`, `2xx-3xx` or a comma list of codes. */
export function parseSuccess(raw: string): string | number[] {
	if (raw === '2xx' || raw === '2xx-3xx') return raw;
	const codes = raw.split(',').map((part) => Number(part.trim()));
	if (codes.length === 0 || codes.some((code) => !Number.isInteger(code) || code < 100 || code > 599))
		throw new UsageError('--success takes 2xx, 2xx-3xx or status codes like 200,204.');
	return codes;
}

function oneOf<T extends readonly string[]>(value: string, allowed: T, flag: string): T[number] {
	if ((allowed as readonly string[]).includes(value)) return value as T[number];
	throw new UsageError(`${flag} must be one of ${allowed.join(', ')}.`);
}

function wholeNumber(value: string, flag: string, min: number, max: number): number {
	// Number('') and Number('  ') are 0, so an empty value must not pass as a valid number.
	const parsed = value.trim() === '' ? Number.NaN : Number(value);
	if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new UsageError(`${flag} must be a whole number from ${min} to ${max}.`);
	return parsed;
}

function splitPair(value: string, flag: string, what: string): [string, string] {
	const slash = value.indexOf('/');
	if (slash <= 0 || slash === value.length - 1 || value.indexOf('/', slash + 1) !== -1) throw new UsageError(`${flag} takes ${what}.`);
	return [value.slice(0, slash), value.slice(slash + 1)];
}

function readBody(args: ParsedArgs, options: BodyOptions): string | undefined {
	const inline = args.string('body');
	const file = args.string('body-file');
	if (inline !== undefined && file !== undefined) throw new UsageError('Use --body or --body-file, not both.');
	return file !== undefined ? options.readFile(file) : inline;
}

/** The `target` object for the one target flag given, or undefined when none was. */
export function targetFromArgs(args: ParsedArgs, options: BodyOptions): Record<string, unknown> | undefined {
	const chosen = TARGET_FLAGS.filter((flag) => args.string(flag) !== undefined);
	if (chosen.length > 1) throw new UsageError(`Pick one target, not ${chosen.map((flag) => `--${flag}`).join(' and ')}.`);
	const kind = chosen[0];
	if (!kind) {
		const stray = ['method', 'header', 'body', 'body-file', 'function', 'arg', 'call', 'role', 'path', 'cron', 'delay', 'content-type', 'success', 'clear-headers', 'sign']
			.filter((flag) => args.has(flag) || args.strings(flag).length > 0);
		if (stray.length > 0)
			throw new UsageError(`--${stray[0]} describes a target; give the target too (--http, --database, --queue, --function-project, --app or --job).`);
		return undefined;
	}
	const method = args.string('method')?.toUpperCase();
	if (method !== undefined) oneOf(method, CRON_METHODS, '--method');
	const headerList = args.strings('header');
	const headers = headerList.length > 0 ? Object.fromEntries(headerList.map(parseHeader)) : args.boolean('clear-headers') ? {} : undefined;
	const body = readBody(args, options);
	const success = args.string('success');
	const only = (allowed: string[]) => {
		const extra = ['function', 'arg', 'call', 'role', 'path', 'cron', 'delay', 'content-type', 'sign', 'success', 'method', 'header', 'clear-headers', 'body', 'body-file']
			.filter((flag) => !allowed.includes(flag))
			.filter((flag) => args.has(flag) || args.strings(flag).length > 0);
		if (extra.length > 0) throw new UsageError(`--${extra[0]} does not apply to a --${kind} target.`);
	};
	const request = () => ({
		...(method ? { method } : {}),
		...(headers ? { headers } : {}),
		...(body !== undefined ? { body } : {}),
		...(success ? { successStatuses: parseSuccess(success) } : {}),
	});
	switch (kind) {
		case 'http':
			only(['method', 'header', 'clear-headers', 'body', 'body-file', 'sign', 'success']);
			return { type: 'http', url: args.string('http'), ...request(), ...(args.has('sign') ? { sign: args.boolean('sign') } : {}) };
		case 'database': {
			only(['function', 'arg', 'call', 'role']);
			const fn = args.string('function');
			if (!fn) throw new UsageError('A --database target needs --function <schema.name>.');
			return {
				type: 'database',
				database: args.string('database'),
				function: fn,
				args: args.strings('arg').map(parseCallArg),
				...(args.boolean('call') ? { mode: 'call' } : {}),
				...(args.string('role') ? { role: args.string('role') } : {}),
			};
		}
		case 'queue': {
			only(['body', 'body-file', 'content-type', 'delay']);
			const [broker, queue] = splitPair(args.string('queue')!, '--queue', '<broker>/<queue>, e.g. --queue events/nightly');
			const contentType = args.string('content-type');
			const delay = args.string('delay');
			return {
				type: 'queue',
				broker,
				queue,
				...(body !== undefined ? { body } : {}),
				...(contentType ? { contentType: oneOf(contentType, ['json', 'text'] as const, '--content-type') } : {}),
				...(delay ? { delaySeconds: parseDuration(delay, '--delay') } : {}),
			};
		}
		case 'function-project': {
			only(['path', 'cron', 'method', 'header', 'clear-headers', 'body', 'body-file', 'success']);
			const path = args.string('path');
			const cron = args.string('cron');
			if (path !== undefined && cron !== undefined) throw new UsageError('A function target takes --path (a request) or --cron (its scheduled() handler), not both.');
			if (cron !== undefined) {
				if (method || headers || body !== undefined) throw new UsageError('--cron runs scheduled(); it takes no --method, -H or --body.');
				return { type: 'function', project: args.string('function-project'), cron };
			}
			return { type: 'function', project: args.string('function-project'), ...(path !== undefined ? { path } : {}), ...request() };
		}
		case 'app': {
			only(['path', 'method', 'header', 'clear-headers', 'body', 'body-file', 'success']);
			const path = args.string('path');
			if (path === undefined && options.mode === 'create') throw new UsageError('An --app target needs --path, e.g. --path /internal/cron/rollup.');
			return { type: 'app', project: args.string('app'), ...(path !== undefined ? { path } : {}), ...request() };
		}
		case 'job': {
			only([]);
			const [project, job] = splitPair(args.string('job')!, '--job', '<project>/<job>, e.g. --job api/send-digests');
			return { type: 'job', project, job };
		}
	}
}

/** Everything except the name and target: schedule, zone and the policies. */
export function policiesFromArgs(args: ParsedArgs, options: BodyOptions): Record<string, unknown> {
	const input: Record<string, unknown> = {};
	const schedule = args.string('schedule');
	if (schedule !== undefined) input.schedule = schedule;
	const tz = args.string('tz') ?? args.string('timezone');
	if (args.string('tz') !== undefined && args.string('timezone') !== undefined) throw new UsageError('Use --tz or --timezone, not both.');
	if (tz !== undefined) input.timezone = tz;
	const description = args.string('description');
	if (description !== undefined) input.description = options.mode === 'update' && description === '' ? null : description;
	const timeout = args.string('timeout');
	if (timeout !== undefined) input.timeoutSeconds = parseDuration(timeout, '--timeout');
	const retries = args.string('retries');
	if (retries !== undefined) input.maxRetries = wholeNumber(retries, '--retries', 0, 10);
	const retryOn = args.string('retry-on');
	if (retryOn !== undefined) input.retryOn = oneOf(retryOn, CRON_RETRY_ON, '--retry-on');
	const concurrency = args.string('concurrency');
	if (concurrency !== undefined) input.concurrency = oneOf(concurrency, CRON_CONCURRENCY, '--concurrency');
	const catchUp = args.string('catch-up');
	if (catchUp !== undefined) input.catchUp = oneOf(catchUp, CRON_CATCH_UP, '--catch-up');
	const pauseAfter = args.string('pause-after');
	if (pauseAfter !== undefined) input.pauseAfterFailures = pauseAfter === 'off' || pauseAfter === 'never' ? null : wholeNumber(pauseAfter, '--pause-after', 1, 100);
	if (args.has('store-response')) input.storeResponse = args.boolean('store-response');
	const runAs = args.string('run-as');
	if (runAs !== undefined) input.runAs = runAs === 'creator' || runAs === 'me' ? 'creator' : { serviceAccount: runAs };
	if (args.has('allow-private-network')) input.allowPrivateNetwork = args.boolean('allow-private-network');
	if (args.has('paused')) input.enabled = !args.boolean('paused');
	return input;
}

/** A raw body from `--from-file spec.json` or `--json-body '{…}'`, which flags then override. */
export function rawBodyFromArgs(args: ParsedArgs, options: BodyOptions): Record<string, unknown> {
	const file = args.string('from-file');
	const inline = args.string('json-body');
	if (file !== undefined && inline !== undefined) throw new UsageError('Use --from-file or --json-body, not both.');
	const text = file !== undefined ? options.readFile(file) : inline;
	if (text === undefined) return {};
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new UsageError(`${file !== undefined ? file : '--json-body'} is not valid JSON.`);
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UsageError('The raw body must be a JSON object.');
	return value as Record<string, unknown>;
}

/** `yoal cron create <name> …` → the POST body. */
export function createBody(name: string | undefined, args: ParsedArgs, options: Omit<BodyOptions, 'mode'>): Record<string, unknown> {
	const opts: BodyOptions = { ...options, mode: 'create' };
	const raw = rawBodyFromArgs(args, opts);
	const target = targetFromArgs(args, opts);
	const body: Record<string, unknown> = { ...raw, ...(name ? { name } : {}), ...policiesFromArgs(args, opts), ...(target ? { target } : {}) };
	if (!body.name) throw new UsageError('Name the schedule: yoal cron create <name> --schedule … --http <url>');
	if (!body.schedule) throw new UsageError(`Give --schedule, e.g. --schedule '*/15 * * * *', --schedule @daily or --schedule '@every 2h'.`);
	if (!body.target) throw new UsageError('Give a target: --http <url>, --database <db> --function <fn>, --queue <broker>/<queue>, --function-project <slug>, --app <slug> --path <path> or --job <project>/<job>.');
	return body;
}

/** `yoal cron update <name> …` → the PATCH body. */
export function updateBody(args: ParsedArgs, options: Omit<BodyOptions, 'mode'>): Record<string, unknown> {
	const opts: BodyOptions = { ...options, mode: 'update' };
	const raw = rawBodyFromArgs(args, opts);
	const target = targetFromArgs(args, opts);
	const body: Record<string, unknown> = { ...raw, ...policiesFromArgs(args, opts), ...(target ? { target } : {}) };
	delete body.name;
	if (Object.keys(body).length === 0) throw new UsageError('Nothing to update. Pass --schedule, a target, or a policy flag (see yoal cron --help).');
	return body;
}

// ---------------------------------------------------------------- formatting

function statusLabel(schedule: CronScheduleView): string {
	if (schedule.status === 'failing') return `failing (${schedule.consecutiveFailures})`;
	return schedule.status;
}

export function runOutcome(run: CronRunView): string {
	const code = run.statusCode !== null ? ` ${run.statusCode}` : '';
	return `${run.status}${code}`;
}

function zoneSuffix(schedule: { timezone: string }): string {
	return schedule.timezone === 'UTC' ? '' : ` (${schedule.timezone})`;
}

export function scheduleTable(schedules: CronScheduleView[]): string {
	return renderTable(
		['NAME', 'SCHEDULE', 'STATUS', 'NEXT RUN', 'LAST RUN', 'TARGET'],
		schedules.map((schedule) => [
			schedule.name,
			`${schedule.schedule}${zoneSuffix(schedule)}`,
			statusLabel(schedule),
			schedule.nextRunAt ? formatTime(schedule.nextRunAt) : '-',
			schedule.lastRun ? `${runOutcome(schedule.lastRun)} ${formatTime(schedule.lastRun.createdAt)}` : '-',
			truncate(schedule.targetLabel, 60),
		]),
	);
}

export function runAsLabel(runAs: CronScheduleView['runAs']): string {
	const who = runAs.name ?? runAs.id;
	return runAs.kind === 'serviceAccount' ? `service account ${who}` : who || '(unknown)';
}

export function scheduleDetails(schedule: CronScheduleView): string[] {
	const lines: string[] = [];
	const field = (label: string, value: string) => lines.push(`${label.padEnd(13)}${value}`);
	field('Schedule', `${schedule.name} (${statusLabel(schedule)})`);
	if (schedule.description) field('About', schedule.description);
	field('When', `${schedule.schedule} · ${schedule.timezone}`);
	field('Next run', schedule.nextRunAt ? formatTime(schedule.nextRunAt) : '-');
	field('Target', `${schedule.targetType}: ${schedule.targetLabel}`);
	const headerNames = schedule.target.headerNames;
	if (Array.isArray(headerNames) && headerNames.length > 0) field('Headers', `${headerNames.join(', ')} (values hidden)`);
	if (schedule.signed) field('Signed', 'yes, X-Yoal-Signature');
	if (schedule.allowPrivateNetwork) field('Network', 'private addresses allowed');
	field('Runs as', runAsLabel(schedule.runAs));
	field('Timeout', `${schedule.timeoutSeconds}s`);
	field('Retries', `${schedule.maxRetries} (${schedule.retryOn})`);
	field('Concurrency', schedule.concurrency);
	field('Catch-up', schedule.catchUp);
	field('Auto-pause', schedule.pauseAfterFailures === null ? 'off' : `after ${schedule.pauseAfterFailures} failed runs in a row`);
	if (!schedule.storeResponse) field('Responses', 'not stored');
	if (schedule.consecutiveFailures > 0) field('Failing', `${schedule.consecutiveFailures} in a row`);
	if (schedule.pausedReason) field('Paused', schedule.pausedReason);
	const last = schedule.lastRun;
	field('Last run', last ? `${last.id} ${runOutcome(last)} ${formatTime(last.createdAt)}${last.durationMs !== null ? ` in ${formatDuration(last.durationMs)}` : ''}` : '-');
	if (last?.error && last.status !== 'succeeded') field('Last error', last.error);
	return lines;
}

export function runTable(runs: CronRunView[]): string {
	return renderTable(
		['RUN', 'TRIGGER', 'STATUS', 'SCHEDULED FOR', 'STARTED', 'DURATION', 'ERROR'],
		runs.map((run) => [
			run.id,
			run.attempt > 1 ? `${run.trigger} #${run.attempt}` : run.trigger,
			runOutcome(run),
			formatTime(run.scheduledFor),
			run.startedAt ? formatTime(run.startedAt) : '-',
			formatDuration(run.durationMs),
			truncate(run.error ?? '', 50),
		]),
	);
}

/** One line after a run: `Run cronr_… succeeded · HTTP 200 · 132ms`, then the error. */
export function runSummary(run: CronRunView): string {
	const parts = [`Run ${run.id} ${run.status}`];
	if (run.statusCode !== null) parts.push(`HTTP ${run.statusCode}`);
	if (run.durationMs !== null) parts.push(formatDuration(run.durationMs));
	if (run.attempt > 1) parts.push(`attempt ${run.attempt}`);
	const line = parts.join(' · ');
	return run.error && run.status !== 'succeeded' ? `${line}: ${run.error}` : line;
}

/** A short preview of what came back (response body, first row, task result). */
export function resultPreview(result: unknown, max = 800): string | null {
	if (result === null || result === undefined) return null;
	if (typeof result === 'object' && !Array.isArray(result)) {
		const record = result as Record<string, unknown>;
		if (typeof record.body === 'string') {
			const body = record.encoding === 'base64' ? `(${record.size ?? '?'} bytes, binary)` : record.body;
			return truncate(body, max) + (record.truncated === true ? '\n(response cut)' : '');
		}
		if ('row' in record) return record.row === null ? `${record.rowCount ?? 0} rows` : truncate(JSON.stringify(record.row), max);
	}
	return truncate(JSON.stringify(result), max);
}

export function runDetails(run: CronRunView): string[] {
	const lines: string[] = [];
	const field = (label: string, value: string) => lines.push(`${label.padEnd(14)}${value}`);
	field('Run', run.id);
	field('Schedule', run.scheduleName);
	field('Trigger', run.attempt > 1 ? `${run.trigger} (attempt ${run.attempt})` : run.trigger);
	field('Status', runOutcome(run));
	field('Scheduled for', formatTime(run.scheduledFor));
	field('Started', run.startedAt ? formatTime(run.startedAt) : '-');
	field('Finished', run.finishedAt ? formatTime(run.finishedAt) : '-');
	field('Duration', formatDuration(run.durationMs));
	if (run.nodeTaskId) field('Node task', run.nodeTaskId);
	if (run.jobRunId) field('Job run', run.jobRunId);
	if (run.error) field('Error', run.error);
	const preview = resultPreview(run.result, 4000);
	if (preview !== null) lines.push('', 'Result:', ...preview.split('\n').map((line) => `  ${line}`));
	return lines;
}

/** What `yoal cron run|test` exits with: 0 on success, 124 timeout, 130 cancelled, 1 otherwise. */
export function runExitCode(run: CronRunView): number {
	if (run.status === 'succeeded') return 0;
	if (run.status === 'timeout') return 124;
	if (run.status === 'cancelled') return 130;
	return 1;
}

export function previewLines(preview: CronPreviewView): string[] {
	if (preview.times.length === 0) return [`${preview.schedule} never fires again.`];
	const zone = preview.timezone;
	const lines = preview.times.map((time, index) =>
		zone === 'UTC' ? formatTime(time) : `${formatTime(time).padEnd(22)}${preview.local[index] ?? ''} ${zone}`,
	);
	if (preview.intervalSeconds !== null) lines.push('', `Smallest gap: ${formatGap(preview.intervalSeconds)}`);
	return lines;
}

/** 300 → "5m", 5400 → "1h30m", 86400 → "1d". */
export function formatGap(seconds: number): string {
	const days = Math.floor(seconds / 86_400);
	const hours = Math.floor((seconds % 86_400) / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const parts = [days ? `${days}d` : '', hours ? `${hours}h` : '', minutes ? `${minutes}m` : ''].filter(Boolean);
	return parts.length ? parts.join('') : `${seconds}s`;
}

const KIND_LABELS: Record<ScheduleOverviewItem['kind'], string> = {
	cron: 'cron',
	job: 'job',
	'function-cron': 'function',
	pipeline: 'pipeline',
	'database-backup': 'backup',
};

export function overviewTable(items: ScheduleOverviewItem[]): string {
	return renderTable(
		['KIND', 'NAME', 'OWNER', 'SCHEDULE', 'NEXT RUN', 'WHAT'],
		items.map((item) => [
			KIND_LABELS[item.kind] ?? item.kind,
			item.enabled ? item.name : `${item.name} (off)`,
			item.owner ?? '-',
			`${item.schedule}${item.timezone === 'UTC' ? '' : ` (${item.timezone})`}`,
			item.nextRunAt ? formatTime(item.nextRunAt) : '-',
			truncate(item.detail, 50),
		]),
	);
}
