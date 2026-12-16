import type {
	CronRunStatus,
	CronRunView,
	CronScheduleCreated,
	CronScheduleStatus,
	CronScheduleView,
	CronTargetType,
	ScheduleOverviewKind
} from '@yoal/contracts';
import type { BadgeVariant } from '#lib/components/ui/badge/index.js';
import { HttpError } from '#lib/query.js';
import type { CronIssue } from './field-errors.js';

/** A refused request that also carries the server's zod issues, for per-field errors (D374). */
export class CronApiError extends HttpError {
	constructor(
		status: number,
		message: string,
		readonly issues: CronIssue[]
	) {
		super(status, message);
	}
}

/**
 * The cron REST API (`/api/v1/cron/*`, docs/CRON.md §7), called with the session cookie. Errors
 * carry the server's message, or the first zod issue for a 422.
 */

export const cronKeys = {
	all: ['cron'] as const,
	runs: (name: string) => ['cron', name, 'runs'] as const
};

const base = '/api/v1/cron';
const one = (name: string) => `${base}/${encodeURIComponent(name)}`;

async function request<T>(
	url: string,
	init: RequestInit & { fallback: string },
	body?: unknown
): Promise<T> {
	const { fallback, ...rest } = init;
	const response = await fetch(url, {
		...rest,
		headers: {
			accept: 'application/json',
			...(body === undefined ? {} : { 'content-type': 'application/json' })
		},
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	if (!response.ok) {
		let message = `${fallback} (${response.status}).`;
		let issues: CronIssue[] = [];
		try {
			const data = (await response.json()) as {
				message?: unknown;
				issues?: Array<{ path?: unknown[]; message?: unknown }>;
			};
			if (Array.isArray(data?.issues)) issues = data.issues;
			if (typeof data?.message === 'string' && data.message) message = data.message;
			else if (Array.isArray(data?.issues) && data.issues[0]) {
				const issue = data.issues[0];
				const path =
					Array.isArray(issue.path) && issue.path.length ? `${issue.path.join('.')}: ` : '';
				message = `${path}${String(issue.message ?? fallback)}`;
			}
		} catch {
			// Not JSON; keep the status message.
		}
		throw new CronApiError(response.status, message, issues);
	}
	return (await response.json()) as T;
}

export const createSchedule = (input: unknown) =>
	request<{ schedule: CronScheduleCreated }>(
		base,
		{ method: 'POST', fallback: 'Could not create the schedule' },
		input
	).then((data) => data.schedule);

export const updateSchedule = (name: string, input: unknown) =>
	request<{ schedule: CronScheduleCreated }>(
		one(name),
		{ method: 'PATCH', fallback: 'Could not save the schedule' },
		input
	).then((data) => data.schedule);

export const deleteSchedule = (name: string) =>
	request<{ deleted: true }>(one(name), {
		method: 'DELETE',
		fallback: 'Could not delete the schedule'
	});

export const setPaused = (name: string, paused: boolean) =>
	request<{ schedule: CronScheduleView }>(`${one(name)}/${paused ? 'pause' : 'resume'}`, {
		method: 'POST',
		fallback: paused ? 'Could not pause the schedule' : 'Could not resume the schedule'
	}).then((data) => data.schedule);

export const runNow = (name: string) =>
	request<{ run: CronRunView }>(`${one(name)}/run`, {
		method: 'POST',
		fallback: 'Could not start a run'
	}).then((data) => data.run);

export const testNow = (name: string) =>
	request<{ run: CronRunView }>(`${one(name)}/test`, {
		method: 'POST',
		fallback: 'Could not start a test run'
	}).then((data) => data.run);

export const rotateSecret = (name: string) =>
	request<{ schedule: CronScheduleCreated }>(`${one(name)}/rotate-secret`, {
		method: 'POST',
		fallback: 'Could not rotate the secret'
	}).then((data) => data.schedule);

export const listRuns = (name: string, signal?: AbortSignal) =>
	request<{ runs: CronRunView[] }>(`${one(name)}/runs?limit=100`, {
		signal,
		fallback: 'Could not load runs'
	}).then((data) => data.runs);

/** One run, held up to `wait` seconds until it finishes. */
export const getRun = (id: string, wait = 0, signal?: AbortSignal) =>
	request<{ run: CronRunView }>(
		`${base}/runs/${encodeURIComponent(id)}${wait ? `?wait=${wait}` : ''}`,
		{
			signal,
			fallback: 'Could not load the run'
		}
	).then((data) => data.run);

export const cancelRun = (id: string) =>
	request<{ run: CronRunView }>(`${base}/runs/${encodeURIComponent(id)}/cancel`, {
		method: 'POST',
		fallback: 'Could not cancel the run'
	}).then((data) => data.run);

// ---------------------------------------------------------------- display

export function runActive(status: CronRunStatus): boolean {
	return status === 'queued' || status === 'running';
}

export const RUN_STATUS: Record<CronRunStatus, { label: string; variant: BadgeVariant }> = {
	queued: { label: 'Queued', variant: 'neutral' },
	running: { label: 'Running', variant: 'info' },
	succeeded: { label: 'Succeeded', variant: 'success' },
	failed: { label: 'Failed', variant: 'danger' },
	timeout: { label: 'Timed out', variant: 'danger' },
	cancelled: { label: 'Cancelled', variant: 'neutral' },
	skipped: { label: 'Skipped', variant: 'warning' }
};

export const SCHEDULE_STATUS: Record<CronScheduleStatus, { label: string; variant: BadgeVariant }> =
	{
		active: { label: 'Active', variant: 'success' },
		failing: { label: 'Failing', variant: 'danger' },
		paused: { label: 'Paused', variant: 'warning' },
		finished: { label: 'Finished', variant: 'neutral' }
	};

export const TARGET_LABEL: Record<CronTargetType, string> = {
	http: 'HTTP',
	database: 'Database',
	queue: 'Queue',
	function: 'Function',
	app: 'App',
	job: 'Job'
};

export const OVERVIEW_KIND: Record<ScheduleOverviewKind, { label: string; variant: BadgeVariant }> =
	{
		cron: { label: 'Cron', variant: 'brand' },
		job: { label: 'Job', variant: 'info' },
		'function-cron': { label: 'Function cron', variant: 'secondary' },
		pipeline: { label: 'Pipeline', variant: 'neutral' },
		'database-backup': { label: 'Backup', variant: 'outline' }
	};

export const TRIGGER_LABEL: Record<CronRunView['trigger'], string> = {
	schedule: 'Schedule',
	manual: 'Manual',
	retry: 'Retry',
	test: 'Test'
};

export function formatMs(ms: number | null): string {
	if (ms === null) return '—';
	if (ms < 1000) return `${ms} ms`;
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
	return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
}

/** "in 4m", "in 3h", "in 2d"; past times read "due now". */
export function formatUntil(value: string | null): string {
	if (!value) return '—';
	const seconds = (Date.parse(value) - Date.now()) / 1000;
	if (!Number.isFinite(seconds)) return '—';
	if (seconds < 30) return 'due now';
	if (seconds < 3_600) return `in ${Math.max(1, Math.round(seconds / 60))}m`;
	if (seconds < 86_400) return `in ${Math.round(seconds / 3_600)}h`;
	return `in ${Math.round(seconds / 86_400)}d`;
}

/** A stored run result, pretty-printed for the viewer: response body (JSON when it parses) or the object. */
export function prettyResult(result: unknown): string {
	if (result === null || result === undefined) return '';
	if (
		typeof result === 'object' &&
		result !== null &&
		'body' in result &&
		typeof (result as { body: unknown }).body === 'string'
	) {
		const { body, ...rest } = result as { body: string; encoding?: string };
		let shown = body;
		if (rest.encoding !== 'base64') {
			try {
				shown = JSON.stringify(JSON.parse(body), null, 2);
			} catch {
				// Not JSON; show as is.
			}
		}
		const meta = Object.entries(rest)
			.filter(([key]) => key !== 'encoding')
			.map(
				([key, value]) =>
					`${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`
			)
			.join('\n');
		return `${meta}${meta ? '\n\n' : ''}${shown}`;
	}
	return JSON.stringify(result, null, 2);
}
