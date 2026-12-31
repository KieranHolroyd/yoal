import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { brokers, databases, pipelineRepositories, projects as projectsTable, workloads } from '@yoal/db';
import {
	canAdministerPlatform,
	cronLimits,
	cronMaxTimeoutSeconds,
	cronPreviewSchema,
	cronRunDone,
	cronScheduleCreateSchema,
	cronScheduleUpdateSchema,
	cronStatusOk,
	databaseCallEngines,
	localParts,
	logDrainUrlError,
	nextScheduleTime,
	parseSchedule,
	renderCronTemplate,
	scheduleIntervalMs,
	upcomingScheduleTimes,
	type CronCatchUp,
	type CronConcurrency,
	type CronPreviewView,
	type CronRetryOn,
	type CronRunStatus,
	type CronRunTrigger,
	type CronRunView,
	type CronScheduleCreated,
	type CronScheduleStatus,
	type CronScheduleView,
	type CronSuccessStatuses,
	type CronTarget,
	type CronTargetType,
	type DatabaseCallResult,
	type FunctionInvokeResult,
	type FunctionScheduledResult,
	type NodeTaskView,
	type Permission,
	type Principal,
	type Role,
	type ScheduleOverviewItem,
	paginate,
} from '@yoal/contracts';
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, ForbiddenError, NotFoundError, QuotaError, ValidationError } from './errors.ts';
import { isPrivateAddress } from './log-drains.ts';
import { pageCursor } from './pagination.ts';
import { buildPrincipal, membershipIn } from './orgs.ts';
import type { ProjectRow } from './projects.ts';
import { effectiveRuntime } from './runtime-tier.ts';
import { retryDelayMs } from './scheduler.ts';
import { newId, parseJson, randomBytes } from './util.ts';
import { signatureHeaders } from './webhook-signature.ts';

/**
 * The cron service (docs/CRON.md, D282–D289).
 *
 * - **Schedules** are org-owned rows with a typed target. Secrets (header values, the signing
 *   secret) are sealed with the org key and never returned.
 * - **Dispatch** (`tick`, every 5 s on the active control plane and from the maintenance sweep):
 *   fire due schedules (a conditional update on `next_run_at` is the claim), start queued runs,
 *   settle runs waiting on a node task or job run, and recover runs whose lease lapsed.
 * - **Targets.** `http` runs here, pinned to a checked public address (D284). `database`, `app`,
 *   `function` and `queue` run as node tasks with origin `cron` (D286–D288); `job` runs a job.
 * - **Identity.** A run executes as the schedule's stored principal, capped by the creator's
 *   current role, or as a service account (D285). It is resolved again for every run.
 * - **Outcomes.** A failure retries with backoff; the last failure of an occurrence counts towards
 *   `consecutive_failures`, emits `cron.run-failed` and may auto-pause the schedule (D289).
 */

interface ScheduleRow {
	id: string;
	org_id: string;
	name: string;
	description: string | null;
	expression: string;
	timezone: string;
	anchor_at: number;
	target_type: CronTargetType;
	target_json: string;
	headers_sealed: string | null;
	signing_secret_sealed: string | null;
	timeout_seconds: number;
	max_retries: number;
	retry_on: CronRetryOn;
	concurrency: CronConcurrency;
	catch_up: CronCatchUp;
	pause_after_failures: number | null;
	store_response: number;
	allow_private_network: number;
	enabled: number;
	next_run_at: number | null;
	run_as_json: string;
	consecutive_failures: number;
	paused_reason: string | null;
	created_by: string | null;
	created_at: number;
	updated_at: number;
}

interface RunRow {
	id: string;
	org_id: string;
	schedule_id: string;
	schedule_name: string;
	trigger: CronRunTrigger;
	attempt: number;
	retry_of: string | null;
	status: CronRunStatus;
	scheduled_for: number;
	run_at: number;
	lease_owner: string | null;
	lease_until: number;
	node_task_id: string | null;
	job_run_id: string | null;
	status_code: number | null;
	result_json: string | null;
	error: string | null;
	cancel_requested: number;
	created_by: string | null;
	created_at: number;
	started_at: number | null;
	finished_at: number | null;
}

/** A target as stored: secrets removed, names resolved to ids so a rename never re-targets it. */
type StoredTarget = Record<string, unknown> & {
	type: CronTargetType;
	headerNames?: string[];
	databaseId?: string;
	brokerId?: string;
	projectId?: string;
};

/** The principal a run executes as (D285). */
type StoredRunAs =
	| {
			kind: 'apiKey' | 'mcp';
			userId: string;
			orgId: string;
			role: Role;
			permissions: Permission[];
			clientId?: string;
			keyId?: string;
			/** The limit of the key that made the schedule; a run never reaches past it (D541). */
			restriction?: Principal['restriction'];
	  }
	| { kind: 'serviceAccount'; serviceAccountId: string; orgId: string; createdBy: string };

/** What a finished attempt reports. */
interface Outcome {
	status: Extract<CronRunStatus, 'succeeded' | 'failed' | 'timeout' | 'skipped' | 'cancelled'>;
	statusCode?: number | null;
	result?: unknown;
	error?: string | null;
	/** May a retry fix it? Decided per target; `retryOn: any` overrides. */
	retryable?: boolean;
	/** The receiver's `Retry-After`, in ms. */
	retryAfterMs?: number | null;
}

class EgressError extends Error {}

/** How a creator's grant is stored for re-use at run time (D285); not an authorization check. */
const STORED_TOKEN_KIND: Partial<Record<Principal['kind'], 'mcp'>> = { mcp: 'mcp' };

const TRANSIENT_STATUSES = new Set([408, 425, 429]);
const LIST_RUNS_DEFAULT = 50;
const LIST_RUNS_MAX = 200;
const ACTIVE = "('queued', 'running')";
const DUE_LIMIT = 500;
const START_LIMIT = 100;
/** Run ids look like `cronr_<hex>`; schedules `cron_<hex>`. */
const RUN_ID = /^cronr_[a-f0-9]{8,64}$/;

export class CronService {
	#owner: string | null = null;
	/**
	 * This process's lease owner id; HTTP runs it holds can only be finished by it. Made on first
	 * use, so constructing the service draws nothing from a seeded random source (golden fixtures).
	 */
	get owner(): string {
		return (this.#owner ??= `cp_${newId().slice(0, 16)}`);
	}
	/** In-flight HTTP runs, so `replace` and cancel can abort them. */
	private readonly inFlight = new Map<string, { orgId: string; controller: AbortController; done: Promise<void> }>();
	private ticking = false;

	/** Test seams: the HTTP client and the resolver used for the egress check (as log drains). */
	fetch: (input: string, init: RequestInit & { tls?: { serverName?: string } }) => Promise<Response> = (input, init) =>
		globalThis.fetch(input, init as RequestInit);
	resolveHost: (hostname: string) => Promise<string[]> = async (hostname) =>
		(await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

	constructor(
		private readonly ctx: CoreContext,
		private readonly version = '0.0.0',
	) {
		ctx.quota.registerCounter('cronSchedules', ({ orgId }) => this.count('SELECT COUNT(*) AS n FROM cron_schedules WHERE org_id = ?', orgId));
		// Skipped and test runs never used the target, so they do not use the day's budget.
		ctx.quota.registerCounter('cronRunsPerDay', ({ orgId, since }) =>
			this.count(
				"SELECT COUNT(*) AS n FROM cron_runs WHERE org_id = ? AND created_at >= ? AND status != 'skipped' AND trigger != 'test'",
				orgId,
				since,
			),
		);
		ctx.nodeTasks.onFinished(({ id, origin }) => {
			if (origin !== 'cron') return;
			const run = this.ctx.sqlite.query<RunRow, [string]>("SELECT * FROM cron_runs WHERE node_task_id = ? AND status = 'running'").get(id);
			if (run) this.settleNodeTask(run, this.ctx.now());
		});
	}

	/** `YOAL_FEATURE_CRON` (default on). Off: no writes or runs, and the dispatcher stops. */
	enabled(): boolean {
		return featureEnabled(this.ctx.config, 'CRON');
	}

	private assertEnabled(): void {
		if (!this.enabled()) throw new CoreError('feature_disabled', 'Cron is not enabled on this platform (YOAL_FEATURE_CRON).', 404);
	}

	// ---------------------------------------------------------------- schedules

	list(principal: Principal): CronScheduleView[] {
		this.ctx.iam.require(principal, 'cron:read', { type: 'org' });
		return this.ctx.sqlite
			.query<ScheduleRow, [string]>('SELECT * FROM cron_schedules WHERE org_id = ? ORDER BY name')
			.all(principal.orgId)
			.map((row) => this.view(row));
	}

	get(principal: Principal, name: string): CronScheduleView {
		this.ctx.iam.require(principal, 'cron:read', { type: 'org' });
		return this.view(this.requireSchedule(principal, name));
	}

	create(principal: Principal, raw: unknown): CronScheduleCreated {
		this.assertEnabled();
		this.ctx.iam.require(principal, 'cron:create', { type: 'org' });
		const input = cronScheduleCreateSchema.parse(raw);
		if (this.findSchedule(principal.orgId, input.name)) throw new ConflictError(`A cron schedule named "${input.name}" already exists.`);
		const defined = this.count('SELECT COUNT(*) AS n FROM cron_schedules WHERE org_id = ?', principal.orgId);
		if (defined >= cronLimits.perOrg) throw new ConflictError(`This organisation already has ${defined} cron schedules, the most it can have. Delete one first.`);
		this.ctx.quota.assertCanCreateCronSchedule(principal.orgId);
		this.assertPrivateNetwork(principal, input.allowPrivateNetwork, input.target);
		const now = this.ctx.now();
		const anchor = Math.floor(now / 60_000) * 60_000;
		const next = input.enabled ? this.firstRun(input.schedule, input.timezone, anchor, now) : null;
		const stored = this.resolveTarget(principal, input.target, input.allowPrivateNetwork);
		const runAs = this.storeRunAs(principal, input.runAs, stored);
		const headers = 'headers' in input.target && input.target.headers ? input.target.headers : {};
		const signingSecret = input.target.type === 'http' && input.target.sign ? `whsec_${randomBytes(24).toString('base64url')}` : null;
		const id = newId('cron_');
		this.ctx.sqlite.run(
			`INSERT INTO cron_schedules (id, org_id, name, description, expression, timezone, anchor_at, target_type, target_json, headers_sealed,
			   signing_secret_sealed, timeout_seconds, max_retries, retry_on, concurrency, catch_up, pause_after_failures, store_response,
			   allow_private_network, enabled, next_run_at, run_as_json, consecutive_failures, paused_reason, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
			[
				id,
				principal.orgId,
				input.name,
				input.description ?? null,
				input.schedule,
				input.timezone,
				anchor,
				input.target.type,
				JSON.stringify(stored),
				Object.keys(headers).length ? this.ctx.secrets.seal(principal.orgId, JSON.stringify(headers)) : null,
				signingSecret ? this.ctx.secrets.seal(principal.orgId, signingSecret) : null,
				input.timeoutSeconds,
				input.maxRetries,
				input.retryOn,
				input.concurrency,
				input.catchUp,
				input.pauseAfterFailures,
				input.storeResponse ? 1 : 0,
				input.allowPrivateNetwork ? 1 : 0,
				input.enabled ? 1 : 0,
				next,
				JSON.stringify(runAs),
				principal.userId,
				now,
				now,
			],
		);
		this.audit(principal, 'cron.create', id, { name: input.name, schedule: input.schedule, timezone: input.timezone, ...targetSummary(stored) });
		const view = this.view(this.scheduleById(id)!);
		return signingSecret ? { ...view, signingSecret } : view;
	}

	update(principal: Principal, name: string, raw: unknown): CronScheduleView {
		this.assertEnabled();
		this.ctx.iam.require(principal, 'cron:update', { type: 'org' });
		const input = cronScheduleUpdateSchema.parse(raw);
		const row = this.requireSchedule(principal, name);
		const targetType = input.target?.type ?? row.target_type;
		const timeout = input.timeoutSeconds ?? row.timeout_seconds;
		if (timeout > cronMaxTimeoutSeconds(targetType))
			throw new ValidationError(`Only database calls may take longer than ${cronLimits.maxRequestTimeoutSeconds / 60} minutes.`);
		const allowPrivate = input.allowPrivateNetwork ?? row.allow_private_network === 1;
		const currentTarget = parseJson<StoredTarget>(row.target_json, { type: row.target_type });
		// Pointing a private-network schedule elsewhere is as sensitive as allowing it (as drains).
		if (input.allowPrivateNetwork === true || (row.allow_private_network === 1 && input.target !== undefined))
			this.assertPrivateNetwork(principal, true, input.target ?? (currentTarget as unknown as CronTarget));
		if (input.allowPrivateNetwork === true && targetType !== 'http')
			throw new ValidationError('Private networks only apply to http targets.');
		const now = this.ctx.now();
		const sets: string[] = [];
		const params: Array<string | number | null> = [];
		const set = (column: string, value: string | number | null) => {
			sets.push(`${column} = ?`);
			params.push(value);
		};
		let stored = currentTarget;
		let signingSecret: string | null = null;
		if (input.target) {
			stored = this.resolveTarget(principal, input.target, allowPrivate);
			const hasHeaders = input.target.type === 'http' || input.target.type === 'function' || input.target.type === 'app';
			if (!hasHeaders) {
				set('headers_sealed', null);
			} else if ('headers' in input.target && input.target.headers !== undefined) {
				const headers = input.target.headers;
				set('headers_sealed', Object.keys(headers).length ? this.ctx.secrets.seal(principal.orgId, JSON.stringify(headers)) : null);
			} else {
				// Headers left out keep the stored values; their names travel with the target.
				stored = { ...stored, headerNames: currentTarget.headerNames ?? [] };
			}
			set('target_type', input.target.type);
			set('target_json', JSON.stringify(stored));
			const signs = input.target.type === 'http' && input.target.sign;
			if (!signs) set('signing_secret_sealed', null);
			else if (!row.signing_secret_sealed) {
				signingSecret = `whsec_${randomBytes(24).toString('base64url')}`;
				set('signing_secret_sealed', this.ctx.secrets.seal(principal.orgId, signingSecret));
			}
		} else if (!Object.keys(input).every((key) => key === 'description' || (key === 'enabled' && input.enabled === false))) {
			// The target is unchanged, but whoever changes how it is called must be able to call it.
			// Pausing (and the description) is always allowed: stopping a misbehaving schedule is safe.
			this.requireTargetPermission(principal, currentTarget);
		}
		if (input.runAs !== undefined) set('run_as_json', JSON.stringify(this.storeRunAs(principal, input.runAs, stored)));
		else if (input.target) set('run_as_json', row.run_as_json);
		if (input.description !== undefined) set('description', input.description);
		if (input.timeoutSeconds !== undefined) set('timeout_seconds', input.timeoutSeconds);
		if (input.maxRetries !== undefined) set('max_retries', input.maxRetries);
		if (input.retryOn !== undefined) set('retry_on', input.retryOn);
		if (input.concurrency !== undefined) set('concurrency', input.concurrency);
		if (input.catchUp !== undefined) set('catch_up', input.catchUp);
		if (input.pauseAfterFailures !== undefined) set('pause_after_failures', input.pauseAfterFailures);
		if (input.storeResponse !== undefined) set('store_response', input.storeResponse ? 1 : 0);
		if (input.allowPrivateNetwork !== undefined) set('allow_private_network', input.allowPrivateNetwork ? 1 : 0);
		const expression = input.schedule ?? row.expression;
		const timezone = input.timezone ?? row.timezone;
		const enabled = input.enabled ?? row.enabled === 1;
		const rescheduled = input.schedule !== undefined || input.timezone !== undefined;
		const resumed = input.enabled === true && row.enabled === 0;
		if (input.schedule !== undefined) set('expression', input.schedule);
		if (input.timezone !== undefined) set('timezone', input.timezone);
		let anchor = row.anchor_at;
		if (input.schedule !== undefined) {
			anchor = Math.floor(now / 60_000) * 60_000;
			set('anchor_at', anchor);
		}
		if (input.enabled !== undefined) set('enabled', enabled ? 1 : 0);
		if (resumed) {
			set('paused_reason', null);
			set('consecutive_failures', 0);
		}
		if (input.enabled === false) set('paused_reason', 'Paused.');
		const next = !enabled ? null : rescheduled || resumed || row.next_run_at === null ? this.firstRun(expression, timezone, anchor, now) : row.next_run_at;
		set('next_run_at', next);
		set('updated_at', now);
		this.ctx.sqlite.run(`UPDATE cron_schedules SET ${sets.join(', ')} WHERE id = ?`, [...params, row.id]);
		const action =
			input.enabled === false && Object.keys(input).length === 1 ? 'cron.pause' : input.enabled === true && Object.keys(input).length === 1 ? 'cron.resume' : 'cron.update';
		this.audit(principal, action, row.id, {
			name,
			fields: Object.keys(input),
			...(input.target ? targetSummary(stored) : {}),
		});
		const view = this.view(this.scheduleById(row.id)!);
		return signingSecret ? ({ ...view, signingSecret } as CronScheduleView) : view;
	}

	/** Pause or resume. A paused schedule keeps its history and can still be run by hand. */
	setEnabled(principal: Principal, name: string, enabled: boolean): CronScheduleView {
		return this.update(principal, name, { enabled });
	}

	/** Issue a new signing secret for an `http` schedule that signs; returned once. */
	rotateSecret(principal: Principal, name: string): CronScheduleCreated {
		this.assertEnabled();
		this.ctx.iam.require(principal, 'cron:update', { type: 'org' });
		const row = this.requireSchedule(principal, name);
		const target = parseJson<StoredTarget>(row.target_json, { type: row.target_type });
		if (row.target_type !== 'http' || target.sign !== true) throw new ValidationError(`${name} does not sign its requests; turn on signing first.`);
		const signingSecret = `whsec_${randomBytes(24).toString('base64url')}`;
		this.ctx.sqlite.run('UPDATE cron_schedules SET signing_secret_sealed = ?, updated_at = ? WHERE id = ?', [
			this.ctx.secrets.seal(row.org_id, signingSecret),
			this.ctx.now(),
			row.id,
		]);
		this.audit(principal, 'cron.rotate_secret', row.id, { name });
		return { ...this.view(this.scheduleById(row.id)!), signingSecret };
	}

	/** Delete the schedule and its history; a run in progress is cancelled. */
	remove(principal: Principal, name: string): { deleted: true } {
		this.ctx.iam.require(principal, 'cron:delete', { type: 'org' });
		const row = this.requireSchedule(principal, name);
		for (const [runId, flight] of this.inFlight) {
			const run = this.runById(runId);
			if (run?.schedule_id === row.id) flight.controller.abort(new Error('The schedule was deleted.'));
		}
		this.ctx.sqlite.transaction(() => {
			this.ctx.sqlite.run('DELETE FROM cron_runs WHERE schedule_id = ?', [row.id]);
			this.ctx.sqlite.run('DELETE FROM cron_schedules WHERE id = ?', [row.id]);
		})();
		this.audit(principal, 'cron.delete', row.id, { name });
		return { deleted: true };
	}

	/** The next fire times of an expression, for the create form and `yoal cron preview`. */
	preview(raw: unknown, now = this.ctx.now()): CronPreviewView {
		const input = cronPreviewSchema.parse(raw);
		const parsed = parseSchedule(input.schedule, (message) => new ValidationError(message));
		const anchor = Math.floor(now / 60_000) * 60_000;
		const times = upcomingScheduleTimes(parsed, now, input.count, { timeZone: input.timezone, anchor });
		const interval = scheduleIntervalMs(parsed, now, { timeZone: input.timezone, anchor });
		return {
			schedule: input.schedule,
			timezone: input.timezone,
			kind: parsed.kind,
			times: times.map(iso),
			local: times.map((time) => localLabel(time, input.timezone)),
			intervalSeconds: interval === null ? null : Math.round(interval / 1000),
		};
	}

	// ---------------------------------------------------------------- runs

	/** Run now, whatever the schedule or pause state. Counts like a scheduled run. */
	run(principal: Principal, name: string): CronRunView {
		return this.manual(principal, name, 'manual');
	}

	/** Run once, now, without touching quotas, failure counts or auto-pause. */
	test(principal: Principal, name: string): CronRunView {
		return this.manual(principal, name, 'test');
	}

	private manual(principal: Principal, name: string, trigger: 'manual' | 'test'): CronRunView {
		this.assertEnabled();
		this.ctx.iam.require(principal, 'cron:update', { type: 'org' });
		const row = this.requireSchedule(principal, name);
		// Running it by hand must need the target's permission too, not only cron:update.
		this.requireTargetPermission(principal, parseJson<StoredTarget>(row.target_json, { type: row.target_type }));
		if (trigger === 'manual') this.ctx.quota.assertCanRunCron(principal.orgId);
		const now = this.ctx.now();
		const view = this.insertRun({ schedule: row, trigger, scheduledFor: now, runAt: now, status: 'queued', createdBy: principal.userId });
		this.audit(principal, trigger === 'test' ? 'cron.test' : 'cron.run', view.id, { name });
		// Start it now rather than on the next tick, so a click feels immediate.
		this.startDue(now, view.id);
		return this.runView(this.runById(view.id)!);
	}

	/** Newest first. */
	runs(principal: Principal, name: string, options: { limit?: number; status?: CronRunStatus } = {}): CronRunView[] {
		return this.runsPage(principal, name, options).runs;
	}

	/** `runs` one page at a time; the cursor is the last run's `(created_at, rowid)` (D341). */
	runsPage(
		principal: Principal,
		name: string,
		options: { limit?: number; status?: CronRunStatus; cursor?: string | null } = {},
	): { runs: CronRunView[]; nextCursor: string | null } {
		this.ctx.iam.require(principal, 'cron:read', { type: 'org' });
		const schedule = this.requireSchedule(principal, name);
		const limit = Math.max(1, Math.min(Math.floor(options.limit ?? LIST_RUNS_DEFAULT) || LIST_RUNS_DEFAULT, LIST_RUNS_MAX));
		const after = pageCursor('cron-runs', options.cursor, 2);
		const where = ['schedule_id = ?'];
		const params: Array<string | number> = [schedule.id];
		if (options.status) {
			where.push('status = ?');
			params.push(options.status);
		}
		if (after) {
			where.push('(created_at < ? OR (created_at = ? AND rowid < ?))');
			params.push(Number(after[0]), Number(after[0]), Number(after[1]));
		}
		const rows = this.ctx.sqlite
			.query<RunRow & { _rowid: number }, Array<string | number>>(
				`SELECT *, rowid AS _rowid FROM cron_runs WHERE ${where.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
			)
			.all(...params, limit + 1);
		const page = paginate(rows, limit, 'cron-runs', (row) => [row.created_at, row._rowid]);
		return { runs: page.items.map(({ _rowid: _, ...row }) => this.runView(row as RunRow)), nextCursor: page.nextCursor };
	}

	getRun(principal: Principal, id: string): CronRunView {
		this.ctx.iam.require(principal, 'cron:read', { type: 'org' });
		return this.runView(this.requireRun(principal, id));
	}

	/** Wait up to `timeoutMs` for the run to finish; returns whatever state it is in by then. */
	async waitRun(principal: Principal, id: string, timeoutMs: number): Promise<CronRunView> {
		const deadline = Date.now() + Math.max(0, Math.min(timeoutMs, 25_000));
		let current = this.getRun(principal, id);
		while (!cronRunDone(current.status) && Date.now() < deadline) {
			await Bun.sleep(Math.min(250, Math.max(1, deadline - Date.now())));
			current = this.getRun(principal, id);
		}
		return current;
	}

	/** A queued run is cancelled at once; a running HTTP request is aborted; a node task is left to finish. */
	cancelRun(principal: Principal, id: string): CronRunView {
		this.ctx.iam.require(principal, 'cron:update', { type: 'org' });
		const row = this.requireRun(principal, id);
		if (cronRunDone(row.status)) return this.runView(row);
		this.cancel(row, 'Cancelled.');
		this.audit(principal, 'cron.cancel', row.id, { name: row.schedule_name });
		return this.runView(this.runById(row.id)!);
	}

	// ---------------------------------------------------------------- overview

	/** Every timetable in the org that this principal can read (docs/CRON.md §1, All schedules). */
	overview(principal: Principal): ScheduleOverviewItem[] {
		const now = this.ctx.now();
		const items: ScheduleOverviewItem[] = [];
		if (this.ctx.iam.can(principal, 'cron:read', { type: 'org' }))
			for (const row of this.ctx.sqlite.query<ScheduleRow, [string]>('SELECT * FROM cron_schedules WHERE org_id = ? ORDER BY name').all(principal.orgId))
				items.push({
					kind: 'cron',
					name: row.name,
					owner: null,
					schedule: row.expression,
					timezone: row.timezone,
					enabled: row.enabled === 1,
					nextRunAt: row.enabled === 1 && row.next_run_at !== null ? iso(row.next_run_at) : null,
					detail: targetLabel(parseJson<StoredTarget>(row.target_json, { type: row.target_type })),
					href: `/cron/${row.name}`,
				});
		const jobs = this.ctx.sqlite
			.query<{ name: string; schedule: string; enabled: number; next_run_at: number | null; command_json: string; project_id: string; slug: string }, [string]>(
				`SELECT jobs.name, jobs.schedule, jobs.enabled, jobs.next_run_at, jobs.command_json, jobs.project_id, projects.slug
				 FROM jobs JOIN projects ON projects.id = jobs.project_id
				 WHERE jobs.org_id = ? AND jobs.schedule IS NOT NULL AND projects.deleted_at IS NULL ORDER BY projects.slug, jobs.name`,
			)
			.all(principal.orgId);
		for (const job of jobs) {
			if (!this.ctx.iam.can(principal, 'project:read', { type: 'project', id: job.project_id })) continue;
			items.push({
				kind: 'job',
				name: job.name,
				owner: job.slug,
				schedule: job.schedule,
				timezone: 'UTC',
				enabled: job.enabled === 1,
				nextRunAt: job.enabled === 1 && job.next_run_at !== null ? iso(job.next_run_at) : null,
				detail: parseJson<string[]>(job.command_json, []).join(' ').slice(0, 120),
				href: `/projects/${job.slug}/jobs`,
			});
		}
		const functionRows = this.ctx.db
			.select({ projectId: workloads.projectId, specJson: workloads.specJson, runtime: workloads.runtime, runtimeName: workloads.runtimeName, slug: projectsTable.slug })
			.from(workloads)
			.innerJoin(projectsTable, eq(projectsTable.id, workloads.projectId))
			// Filter on the same runtime the JS check below reads, so other runtimes' spec_json is never loaded.
			.where(
				and(
					eq(projectsTable.orgId, principal.orgId),
					isNull(projectsTable.deletedAt),
					sql`coalesce(${workloads.runtimeName}, ${workloads.runtime}) = 'function'`,
				),
			)
			.all();
		for (const row of functionRows) {
			if ((row.runtimeName ?? row.runtime) !== 'function') continue;
			if (!this.ctx.iam.can(principal, 'project:read', { type: 'project', id: row.projectId })) continue;
			const crons = parseJson<{ function?: { triggers?: { crons?: string[] } } }>(row.specJson, {}).function?.triggers?.crons ?? [];
			for (const cron of crons)
				items.push({
					kind: 'function-cron',
					name: row.slug,
					owner: row.slug,
					schedule: cron,
					timezone: 'UTC',
					enabled: true,
					nextRunAt: safeNext(cron, now, 'UTC'),
					detail: 'scheduled() handler',
					href: `/functions/${row.slug}`,
				});
		}
		for (const repository of this.ctx.db.select().from(pipelineRepositories).where(eq(pipelineRepositories.orgId, principal.orgId)).all()) {
			if (!this.ctx.iam.can(principal, 'pipeline:read', { type: 'org' })) break;
			const schedules = parseJson<Array<{ path?: string; cron?: string }>>(repository.schedulesJson, []).filter((entry) => entry.cron);
			for (const schedule of schedules)
				items.push({
					kind: 'pipeline',
					name: schedule.path ?? repository.name,
					owner: repository.name,
					schedule: schedule.cron!,
					timezone: 'UTC',
					enabled: repository.enabled,
					nextRunAt: repository.enabled ? safeNext(schedule.cron!, now, 'UTC') : null,
					detail: `workflow ${schedule.path ?? ''}`.trim(),
					href: `/pipelines/${repository.name}`,
				});
		}
		const databaseRows = this.ctx.db
			.select({ id: databases.id, name: databases.name, backupEnabled: databases.backupEnabled, backupSchedule: databases.backupSchedule, nextBackupAt: databases.nextBackupAt })
			.from(databases)
			.where(and(eq(databases.orgId, principal.orgId), isNull(databases.deletedAt)))
			.all();
		for (const row of databaseRows) {
			if (!this.ctx.iam.can(principal, 'database:read', { type: 'database', id: row.id })) continue;
			items.push({
				kind: 'database-backup',
				name: row.name,
				owner: row.name,
				schedule: row.backupSchedule,
				timezone: 'UTC',
				enabled: row.backupEnabled,
				nextRunAt: row.backupEnabled ? (row.nextBackupAt ? iso(row.nextBackupAt) : safeNext(row.backupSchedule, now, 'UTC')) : null,
				detail: 'database backup',
				href: `/databases/${row.name}/backups`,
			});
		}
		return items.sort((a, b) => (a.nextRunAt ?? '9999').localeCompare(b.nextRunAt ?? '9999') || a.name.localeCompare(b.name));
	}

	// ---------------------------------------------------------------- dispatcher

	/**
	 * One dispatcher pass: fire due schedules, start queued runs, settle node-task and job runs,
	 * recover lost leases. Synchronous; HTTP runs continue in the background.
	 */
	tick(now = this.ctx.now()): { fired: number; started: number; settled: number; recovered: number } {
		if (!this.enabled() || this.ticking) return { fired: 0, started: 0, settled: 0, recovered: 0 };
		this.ticking = true;
		try {
			const fired = this.fireDue(now);
			const recovered = this.recover(now);
			const settled = this.settleWaiting(now);
			const started = this.startDue(now);
			return { fired, started, settled, recovered };
		} finally {
			this.ticking = false;
		}
	}

	/** Wait for HTTP runs this process started (tests and shutdown). */
	async drain(): Promise<void> {
		while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight.values()].map((flight) => flight.done));
	}

	/** Maintenance: fail runs nobody started, trim history, drop orphans. */
	sweep(now = this.ctx.now()): { failed: number; removed: number } {
		let failed = 0;
		for (const row of this.ctx.sqlite
			.query<RunRow, [number]>("SELECT * FROM cron_runs WHERE status = 'queued' AND run_at <= ?")
			.all(now - cronLimits.pickupMs)) {
			if (this.finish(row, { status: 'failed', error: 'The run was never started. Is the control plane dispatching?', retryable: true }, now, { owner: null })) failed += 1;
		}
		// Skip orphan/trim scans completely when there are no runs (docs/IDLE-COST.md H5).
		const hasRuns = this.ctx.sqlite.query<{ n: number }, []>('SELECT 1 AS n FROM cron_runs LIMIT 1').get();
		if (!hasRuns) return { failed, removed: 0 };
		let removed = this.ctx.sqlite.run(
			'DELETE FROM cron_runs WHERE NOT EXISTS (SELECT 1 FROM cron_schedules s WHERE s.id = cron_runs.schedule_id)',
		).changes;
		// Only run the window sort on schedules that actually exceed `runsKept`.
		const overCap = this.ctx.sqlite
			.query<{ schedule_id: string }, [number]>(
				`SELECT schedule_id FROM cron_runs WHERE status NOT IN ${ACTIVE} GROUP BY schedule_id HAVING COUNT(*) > ?`,
			)
			.all(cronLimits.runsKept);
		for (const { schedule_id: scheduleId } of overCap) {
			removed += this.ctx.sqlite.run(
				`DELETE FROM cron_runs WHERE id IN (
					SELECT id FROM cron_runs
					WHERE schedule_id = ? AND status NOT IN ${ACTIVE}
					ORDER BY created_at DESC, rowid DESC
					LIMIT -1 OFFSET ?
				)`,
				[scheduleId, cronLimits.runsKept],
			).changes;
		}
		return { failed, removed };
	}

	/**
	 * Schedules in `orgId` that target something leaving it (a project moving org, with its
	 * databases and brokers; O12). They are paused with a reason, since the target is now another
	 * org's and the run-as identity has no access there.
	 */
	pauseForTransfer(orgId: string, moved: { projectId: string; databaseIds: string[]; brokerIds: string[] }, reason: string): number {
		const rows = this.targeting(orgId, moved);
		for (const row of rows)
			this.ctx.sqlite.run('UPDATE cron_schedules SET enabled = 0, next_run_at = NULL, paused_reason = ?, updated_at = ? WHERE id = ?', [reason, this.ctx.now(), row.id]);
		return rows.length;
	}

	/** Enabled schedules in `orgId` whose target is the project or one of these services. */
	targeting(orgId: string, moved: { projectId: string; databaseIds: string[]; brokerIds: string[] }): Array<{ id: string; name: string }> {
		return this.ctx.sqlite
			.query<ScheduleRow, [string]>('SELECT * FROM cron_schedules WHERE org_id = ? AND enabled = 1')
			.all(orgId)
			.filter((row) => {
				const target = parseJson<StoredTarget>(row.target_json, { type: row.target_type });
				return (
					target.projectId === moved.projectId ||
					(target.databaseId !== undefined && moved.databaseIds.includes(target.databaseId)) ||
					(target.brokerId !== undefined && moved.brokerIds.includes(target.brokerId))
				);
			})
			.map((row) => ({ id: row.id, name: row.name }));
	}

	/** Schedules with at least `threshold` consecutive failed occurrences, for the `cron_failing` alert. */
	failing(threshold: number): Array<{ orgId: string; id: string; name: string; consecutiveFailures: number; lastError: string | null }> {
		// One statement: the last error is a correlated subquery, not one query per failing schedule.
		return this.ctx.sqlite
			.query<{ org_id: string; id: string; name: string; consecutive_failures: number; last_error: string | null }, [number]>(
				`SELECT s.org_id, s.id, s.name, s.consecutive_failures,
					(SELECT r.error FROM cron_runs r WHERE r.schedule_id = s.id AND r.status IN ('failed', 'timeout')
						ORDER BY r.created_at DESC LIMIT 1) AS last_error
				FROM cron_schedules s WHERE s.enabled = 1 AND s.consecutive_failures >= ? ORDER BY s.org_id, s.name`,
			)
			.all(Math.max(1, threshold))
			.map((row) => ({
				orgId: row.org_id,
				id: row.id,
				name: row.name,
				consecutiveFailures: row.consecutive_failures,
				lastError: row.last_error ?? null,
			}));
	}

	/** Per-schedule totals for `/metrics/cron` (docs/CRON.md §6). */
	metrics(orgId?: string): Array<{
		orgId: string;
		name: string;
		targetType: CronTargetType;
		enabled: boolean;
		consecutiveFailures: number;
		nextRunAt: number | null;
		runs24h: number;
		failures24h: number;
		lastDurationMs: number | null;
	}> {
		const since = this.ctx.now() - 86_400_000;
		const rows = orgId
			? this.ctx.sqlite.query<ScheduleRow, [string]>('SELECT * FROM cron_schedules WHERE org_id = ? ORDER BY name').all(orgId)
			: this.ctx.sqlite.query<ScheduleRow, []>('SELECT * FROM cron_schedules ORDER BY org_id, name').all();
		return rows.map((row) => {
			const counts = this.ctx.sqlite
				.query<{ runs: number; failures: number }, [string, number]>(
					`SELECT COUNT(*) AS runs, SUM(CASE WHEN status IN ('failed', 'timeout') THEN 1 ELSE 0 END) AS failures
					 FROM cron_runs WHERE schedule_id = ? AND created_at >= ? AND trigger != 'test' AND status NOT IN ('skipped', 'queued', 'running')`,
				)
				.get(row.id, since);
			const last = this.ctx.sqlite
				.query<{ started_at: number | null; finished_at: number | null }, [string]>(
					"SELECT started_at, finished_at FROM cron_runs WHERE schedule_id = ? AND finished_at IS NOT NULL AND started_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1",
				)
				.get(row.id);
			return {
				orgId: row.org_id,
				name: row.name,
				targetType: row.target_type,
				enabled: row.enabled === 1,
				consecutiveFailures: row.consecutive_failures,
				nextRunAt: row.enabled === 1 ? row.next_run_at : null,
				runs24h: counts?.runs ?? 0,
				failures24h: counts?.failures ?? 0,
				lastDurationMs: last?.started_at != null && last.finished_at != null ? last.finished_at - last.started_at : null,
			};
		});
	}

	// ---------------------------------------------------------------- fire

	private fireDue(now: number): number {
		const due = this.ctx.sqlite
			.query<ScheduleRow, [number, number]>(
				'SELECT * FROM cron_schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT ?',
			)
			.all(now, DUE_LIMIT);
		let fired = 0;
		for (const schedule of due) {
			const scheduledFor = schedule.next_run_at!;
			const parsed = safeParse(schedule.expression);
			const next = parsed ? nextScheduleTime(parsed, now, { timeZone: schedule.timezone, anchor: schedule.anchor_at }) : null;
			const oneShot = parsed?.kind === 'at';
			// The conditional update is the claim: a second control plane in the same window gets nothing.
			const claimed = this.ctx.sqlite.run(
				oneShot
					? "UPDATE cron_schedules SET next_run_at = NULL, enabled = 0, paused_reason = 'A one-off schedule; it has run.' WHERE id = ? AND next_run_at = ?"
					: 'UPDATE cron_schedules SET next_run_at = ? WHERE id = ? AND next_run_at = ?',
				oneShot ? [schedule.id, scheduledFor] : [next, schedule.id, scheduledFor],
			).changes;
			if (claimed === 0) continue;
			// A suspended or deleting org runs nothing (O10); the schedule simply moves on.
			if (!this.ctx.orgs.isActive(schedule.org_id)) continue;
			fired += 1;
			this.fireOccurrence(schedule, scheduledFor, now);
		}
		return fired;
	}

	private fireOccurrence(schedule: ScheduleRow, scheduledFor: number, now: number): void {
		const base = { schedule, trigger: 'schedule' as const, scheduledFor, runAt: now, createdBy: null };
		if (schedule.catch_up === 'skip' && now - scheduledFor > 60_000) {
			this.insertRun({ ...base, status: 'skipped', error: `Missed by ${Math.round((now - scheduledFor) / 1000)} s (catch-up: skip).` });
			return;
		}
		const active = this.ctx.sqlite.query<RunRow, [string]>(`SELECT * FROM cron_runs WHERE schedule_id = ? AND status IN ${ACTIVE} AND trigger != 'test'`).all(schedule.id);
		if (active.length > 0) {
			if (schedule.concurrency === 'forbid') {
				this.insertRun({ ...base, status: 'skipped', error: 'The previous run was still going (concurrency: forbid).' });
				return;
			}
			if (schedule.concurrency === 'replace') for (const run of active) this.cancel(run, 'Replaced by a newer scheduled run.');
		}
		const blocked = this.quotaBlocked(schedule.org_id);
		if (blocked) {
			this.insertRun({ ...base, status: 'skipped', error: blocked });
			return;
		}
		this.insertRun({ ...base, status: 'queued' });
	}

	// ---------------------------------------------------------------- start

	/** Start due queued runs (or just `onlyId`). Returns how many started. */
	private startDue(now: number, onlyId?: string): number {
		const rows = onlyId
			? this.ctx.sqlite.query<RunRow, [string]>("SELECT * FROM cron_runs WHERE id = ? AND status = 'queued'").all(onlyId)
			: this.ctx.sqlite
					.query<RunRow, [number, number]>("SELECT * FROM cron_runs WHERE status = 'queued' AND run_at <= ? ORDER BY run_at, created_at LIMIT ?")
					.all(now, START_LIMIT);
		let started = 0;
		for (const run of rows) if (this.start(run, now)) started += 1;
		return started;
	}

	private start(run: RunRow, now: number): boolean {
		const schedule = this.scheduleById(run.schedule_id);
		if (!schedule) {
			this.ctx.sqlite.run("UPDATE cron_runs SET status = 'cancelled', finished_at = ?, error = 'The schedule was deleted.' WHERE id = ? AND status = 'queued'", [now, run.id]);
			return false;
		}
		if (schedule.target_type === 'http' && !this.httpSlotFree(schedule.org_id)) {
			// Over the in-flight cap: try again shortly, still queued.
			this.ctx.sqlite.run("UPDATE cron_runs SET run_at = ? WHERE id = ? AND status = 'queued'", [now + 2_000, run.id]);
			return false;
		}
		const leaseMs = schedule.timeout_seconds * 1000 + cronLimits.leaseGraceMs + (schedule.target_type === 'http' ? 0 : cronLimits.pickupMs);
		const claimed = this.ctx.sqlite.run(
			"UPDATE cron_runs SET status = 'running', lease_owner = ?, lease_until = ?, started_at = ? WHERE id = ? AND status = 'queued'",
			[this.owner, now + leaseMs, now, run.id],
		).changes;
		if (claimed === 0) return false;
		const current = this.runById(run.id)!;
		const principal = this.runAsPrincipal(schedule);
		if ('error' in principal) {
			this.finish(current, { status: 'failed', error: principal.error, retryable: false }, now);
			return true;
		}
		const target = parseJson<StoredTarget>(schedule.target_json, { type: schedule.target_type });
		try {
			this.requireTargetPermission(principal.principal, target);
		} catch (error) {
			this.finish(current, { status: 'failed', error: `The schedule runs as someone who can no longer do this: ${messageOf(error)}`, retryable: false }, now);
			return true;
		}
		try {
			switch (schedule.target_type) {
				case 'http':
					this.launchHttp(current, schedule, target);
					break;
				case 'job':
					this.startJob(current, principal.principal, target);
					break;
				default:
					this.startNodeTask(current, schedule, principal.principal, target);
			}
		} catch (error) {
			if (error instanceof ConflictError && /cron node tasks are already open/.test(error.message)) {
				// The cron budget is full: wait for tasks to finish, still queued.
				this.ctx.sqlite.run("UPDATE cron_runs SET status = 'queued', lease_owner = NULL, lease_until = 0, started_at = NULL, run_at = ? WHERE id = ? AND status = 'running'", [now + 5_000, run.id]);
				return false;
			}
			const retryable = !(error instanceof ValidationError || error instanceof NotFoundError || error instanceof ForbiddenError);
			this.finish(this.runById(run.id)!, { status: 'failed', error: messageOf(error), retryable }, now);
		}
		return true;
	}

	private startNodeTask(run: RunRow, schedule: ScheduleRow, principal: Principal, target: StoredTarget): void {
		const options = { origin: 'cron' as const, timeoutSeconds: schedule.timeout_seconds };
		const values = templateValues(run, schedule);
		let task: NodeTaskView;
		switch (target.type) {
			case 'database': {
				const database = this.ctx.db.select({ name: databases.name }).from(databases).where(eq(databases.id, String(target.databaseId))).get();
				if (!database) throw new NotFoundError('The target database');
				task = this.ctx.nodeTasks.databaseTask(
					principal,
					database.name,
					{
						function: target.function,
						args: target.args ?? [],
						mode: target.mode ?? 'select',
						...(target.role ? { role: target.role } : {}),
						timeoutSeconds: schedule.timeout_seconds,
						resultBytes: schedule.store_response === 1 ? cronLimits.responseBytes : 0,
					},
					options,
				);
				break;
			}
			case 'queue': {
				const broker = this.ctx.db.select({ name: brokers.name }).from(brokers).where(eq(brokers.id, String(target.brokerId))).get();
				if (!broker) throw new NotFoundError('The target broker');
				task = this.ctx.nodeTasks.brokerTask(
					principal,
					broker.name,
					'broker.queue.send',
					{
						queue: target.queue,
						body: renderCronTemplate(String(target.body ?? '{}'), values),
						contentType: target.contentType ?? 'json',
						...(target.delaySeconds ? { delaySeconds: target.delaySeconds } : {}),
						count: 1,
					},
					options,
				);
				break;
			}
			case 'function': {
				const project = this.projectById(principal, String(target.projectId));
				task = target.cron
					? this.ctx.nodeTasks.functionTask(principal, project, 'function.scheduled', { cron: target.cron }, options)
					: this.ctx.nodeTasks.functionTask(principal, project, 'function.invoke', this.requestInput(run, schedule, target), options);
				break;
			}
			case 'app': {
				const project = this.projectById(principal, String(target.projectId));
				task = this.ctx.nodeTasks.workloadTask(principal, project, { ...this.requestInput(run, schedule, target), timeoutSeconds: schedule.timeout_seconds }, options);
				break;
			}
			default:
				throw new ValidationError(`Unknown target type ${target.type}.`);
		}
		this.ctx.sqlite.run('UPDATE cron_runs SET node_task_id = ? WHERE id = ?', [task.id, run.id]);
	}

	/** Method, path, headers (unsealed) and body for function and app requests. */
	private requestInput(run: RunRow, schedule: ScheduleRow, target: StoredTarget): { method: string; path: string; headers: Record<string, string>; body?: string } {
		const values = templateValues(run, schedule);
		const headers: Record<string, string> = {
			...this.openHeaders(schedule),
			'user-agent': `Yoal-Cron/${this.version}`,
			...cronHeaders(run, schedule),
		};
		return {
			method: String(target.method ?? 'POST'),
			path: String(target.path ?? '/'),
			headers,
			...(target.body !== undefined ? { body: renderCronTemplate(String(target.body), values) } : {}),
		};
	}

	private startJob(run: RunRow, principal: Principal, target: StoredTarget): void {
		const project = this.projectById(principal, String(target.projectId));
		const jobRun = this.ctx.jobs.run(principal, project, String(target.job));
		this.ctx.sqlite.run('UPDATE cron_runs SET job_run_id = ? WHERE id = ?', [jobRun.id, run.id]);
	}

	// ---------------------------------------------------------------- settle

	private settleWaiting(now: number): number {
		let settled = 0;
		for (const run of this.ctx.sqlite.query<RunRow, []>("SELECT * FROM cron_runs WHERE status = 'running' AND node_task_id IS NOT NULL").all())
			if (this.settleNodeTask(run, now)) settled += 1;
		for (const run of this.ctx.sqlite.query<RunRow, []>("SELECT * FROM cron_runs WHERE status = 'running' AND job_run_id IS NOT NULL").all())
			if (this.settleJob(run, now)) settled += 1;
		return settled;
	}

	private settleNodeTask(run: RunRow, now: number): boolean {
		const task = this.ctx.nodeTasks.internalGet(run.node_task_id!);
		if (!task) return this.finish(run, { status: 'failed', error: 'The node task disappeared before it reported.', retryable: true }, now, { owner: null });
		if (task.status !== 'succeeded' && task.status !== 'failed') return false;
		if (run.cancel_requested === 1) return this.finish(run, { status: 'cancelled', error: 'Cancelled; the node finished the call anyway.' }, now, { owner: null });
		const schedule = this.scheduleById(run.schedule_id);
		return this.finish(run, nodeOutcome(task, schedule), now, { owner: null });
	}

	private settleJob(run: RunRow, now: number): boolean {
		const jobRun = this.ctx.sqlite
			.query<{ status: string; exit_code: number | null; error: string | null }, [string]>('SELECT status, exit_code, error FROM job_runs WHERE id = ?')
			.get(run.job_run_id!);
		if (!jobRun) return this.finish(run, { status: 'failed', error: 'The job run was removed before it finished.', retryable: true }, now, { owner: null });
		if (jobRun.status === 'queued' || jobRun.status === 'running') return false;
		const result = { jobRunId: run.job_run_id, status: jobRun.status, exitCode: jobRun.exit_code };
		if (jobRun.status === 'succeeded') return this.finish(run, { status: 'succeeded', result }, now, { owner: null });
		if (jobRun.status === 'timeout') return this.finish(run, { status: 'timeout', result, error: jobRun.error ?? 'The job timed out.', retryable: true }, now, { owner: null });
		if (jobRun.status === 'cancelled' || jobRun.status === 'skipped')
			return this.finish(run, { status: jobRun.status, result, error: jobRun.error }, now, { owner: null });
		return this.finish(run, { status: 'failed', result, error: jobRun.error ?? `Exited with status ${jobRun.exit_code}.`, retryable: true }, now, { owner: null });
	}

	/** Running runs whose lease passed: the process holding them died (or never heard back). */
	private recover(now: number): number {
		let recovered = 0;
		for (const run of this.ctx.sqlite.query<RunRow, [number]>("SELECT * FROM cron_runs WHERE status = 'running' AND lease_until <= ?").all(now)) {
			if (this.inFlight.has(run.id)) continue;
			const outcome: Outcome = run.cancel_requested
				? { status: 'cancelled', error: 'Cancelled; nothing confirmed it stopped.' }
				: run.node_task_id
					? { status: 'failed', error: 'The node did not report this call in time.', retryable: true }
					: run.job_run_id
						? { status: 'failed', error: 'The job run did not finish in time.', retryable: true }
						: { status: 'failed', error: 'The control plane stopped while this run was in flight.', retryable: true };
			if (this.finish(run, outcome, now, { owner: null })) recovered += 1;
		}
		return recovered;
	}

	// ---------------------------------------------------------------- finish

	/**
	 * Record an outcome and act on it. `owner` guards HTTP runs: only the process that leased one
	 * may finish it (`null` skips the guard for node, job and recovery paths). Returns false when
	 * another path already settled the run.
	 */
	private finish(run: RunRow, outcome: Outcome, now: number, guard: { owner: string | null } = { owner: this.owner }): boolean {
		const schedule = this.scheduleById(run.schedule_id);
		const keep = schedule?.store_response !== 0;
		const result = outcome.result === undefined || !keep ? null : capJson(outcome.result);
		const error = outcome.error ? outcome.error.slice(0, 2000) : null;
		const changes = this.ctx.sqlite.run(
			`UPDATE cron_runs SET status = ?, status_code = ?, result_json = ?, error = ?, finished_at = ?, lease_until = 0
			 WHERE id = ? AND status IN ${ACTIVE}${guard.owner ? ' AND (lease_owner = ? OR lease_owner IS NULL)' : ''}`,
			guard.owner
				? [outcome.status, outcome.statusCode ?? null, result, error, now, run.id, guard.owner]
				: [outcome.status, outcome.statusCode ?? null, result, error, now, run.id],
		).changes;
		if (changes === 0 || !schedule || run.trigger === 'test') return changes > 0;
		if (outcome.status === 'succeeded') {
			if (schedule.consecutive_failures > 0) {
				this.ctx.sqlite.run('UPDATE cron_schedules SET consecutive_failures = 0 WHERE id = ?', [schedule.id]);
				this.ctx.events.emitCron(schedule.org_id, schedule.id, 'run-recovered', {
					schedule: schedule.name,
					runId: run.id,
					failuresBefore: schedule.consecutive_failures,
				});
			}
			return true;
		}
		if (outcome.status !== 'failed' && outcome.status !== 'timeout') return true;
		const retryable = schedule.retry_on === 'any' || outcome.retryable === true;
		if (retryable && run.attempt <= schedule.max_retries && schedule.enabled === 1 && run.cancel_requested === 0) {
			const delay = Math.min(3_600_000, Math.max(retryDelayMs(run.attempt), outcome.retryAfterMs ?? 0));
			this.insertRun({
				schedule,
				trigger: 'retry',
				attempt: run.attempt + 1,
				retryOf: run.retry_of ?? run.id,
				scheduledFor: run.scheduled_for,
				runAt: now + delay,
				status: 'queued',
				createdBy: run.created_by,
			});
			return true;
		}
		// The occurrence has failed for good.
		const failures = schedule.consecutive_failures + 1;
		this.ctx.sqlite.run('UPDATE cron_schedules SET consecutive_failures = ? WHERE id = ?', [failures, schedule.id]);
		this.ctx.events.emitCron(schedule.org_id, schedule.id, 'run-failed', {
			schedule: schedule.name,
			runId: run.id,
			status: outcome.status,
			statusCode: outcome.statusCode ?? null,
			error,
			attempt: run.attempt,
			consecutiveFailures: failures,
		});
		if (schedule.pause_after_failures !== null && failures >= schedule.pause_after_failures && schedule.enabled === 1) {
			const reason = `Paused after ${failures} failed runs in a row. Last error: ${(error ?? outcome.status).slice(0, 300)}`;
			this.ctx.sqlite.run('UPDATE cron_schedules SET enabled = 0, next_run_at = NULL, paused_reason = ?, updated_at = ? WHERE id = ?', [reason, now, schedule.id]);
			this.ctx.events.emitCron(schedule.org_id, schedule.id, 'schedule-paused', { schedule: schedule.name, reason, consecutiveFailures: failures });
			this.ctx.audit.record({
				principal: { kind: 'system', userId: 'cron', orgId: schedule.org_id, role: 'viewer', permissions: new Set() },
				action: 'cron.auto_pause',
				resource: 'cron',
				resourceId: schedule.id,
				args: { name: schedule.name, failures },
				result: 'ok',
			});
		}
		return true;
	}

	private cancel(run: RunRow, reason: string): void {
		const now = this.ctx.now();
		if (run.status === 'queued') {
			this.ctx.sqlite.run("UPDATE cron_runs SET status = 'cancelled', finished_at = ?, error = ? WHERE id = ? AND status = 'queued'", [now, reason, run.id]);
			return;
		}
		this.ctx.sqlite.run('UPDATE cron_runs SET cancel_requested = 1 WHERE id = ?', [run.id]);
		const flight = this.inFlight.get(run.id);
		if (flight) flight.controller.abort(new Error(reason));
		else if (!run.node_task_id && !run.job_run_id)
			// An HTTP run held by another process, or by none: it settles when its lease lapses.
			return;
		if (run.job_run_id) {
			const project = this.ctx.sqlite.query<{ project_id: string }, [string]>('SELECT project_id FROM job_runs WHERE id = ?').get(run.job_run_id);
			if (project) this.ctx.sqlite.run("UPDATE job_runs SET cancel_requested = 1 WHERE id = ? AND status = 'running'", [run.job_run_id]);
		}
	}

	// ---------------------------------------------------------------- http

	private httpSlotFree(orgId: string): boolean {
		if (this.inFlight.size >= cronLimits.inFlightHttpTotal) return false;
		let org = 0;
		for (const flight of this.inFlight.values()) if (flight.orgId === orgId) org += 1;
		return org < cronLimits.inFlightHttpPerOrg;
	}

	private launchHttp(run: RunRow, schedule: ScheduleRow, target: StoredTarget): void {
		const controller = new AbortController();
		const done = this.executeHttp(run, schedule, target, controller.signal)
			.then((outcome) => {
				const current = this.runById(run.id);
				const final: Outcome = current?.cancel_requested === 1 && outcome.status !== 'succeeded' ? { ...outcome, status: 'cancelled' } : outcome;
				this.finish(this.runById(run.id) ?? run, final, this.ctx.now());
			})
			.catch((error) => {
				this.finish(this.runById(run.id) ?? run, { status: 'failed', error: messageOf(error), retryable: true }, this.ctx.now());
			})
			.finally(() => {
				this.inFlight.delete(run.id);
			});
		this.inFlight.set(run.id, { orgId: schedule.org_id, controller, done });
	}

	/** One HTTP call, following up to three redirects, each checked (D284). Never throws. */
	async executeHttp(run: RunRow, schedule: ScheduleRow, target: StoredTarget, signal: AbortSignal): Promise<Outcome> {
		const values = templateValues(run, schedule);
		let headers: Record<string, string>;
		try {
			headers = this.openHeaders(schedule);
		} catch {
			return { status: 'failed', error: 'The stored headers could not be unsealed; set them again.', retryable: false };
		}
		let method = String(target.method ?? 'POST');
		let body = target.body !== undefined && method !== 'GET' && method !== 'HEAD' ? renderCronTemplate(String(target.body), values) : undefined;
		const base: Record<string, string> = {
			...headers,
			'user-agent': `Yoal-Cron/${this.version}`,
			...cronHeaders(run, schedule),
		};
		if (body !== undefined && !Object.keys(base).some((name) => name.toLowerCase() === 'content-type'))
			base['content-type'] = looksLikeJson(body) ? 'application/json' : 'text/plain; charset=utf-8';
		const secret = schedule.signing_secret_sealed ? this.ctx.secrets.open(schedule.org_id, schedule.signing_secret_sealed) : undefined;
		const allowPrivate = schedule.allow_private_network === 1;
		const timeout = AbortSignal.timeout(schedule.timeout_seconds * 1000);
		const combined = AbortSignal.any([signal, timeout]);
		const started = performance.now();
		let url: URL;
		try {
			url = new URL(String(target.url));
		} catch {
			return { status: 'failed', error: 'The URL is not valid.', retryable: false };
		}
		try {
			for (let hop = 0; ; hop += 1) {
				const requestHeaders = { ...base, ...signatureHeaders(secret, body ?? '', Date.now()) };
				const response = await this.pinnedFetch(url, { method, headers: requestHeaders, body, signal: combined }, allowPrivate);
				if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get('location')) {
					await response.body?.cancel().catch(() => undefined);
					if (hop >= cronLimits.redirects) return { status: 'failed', statusCode: response.status, error: `More than ${cronLimits.redirects} redirects.`, retryable: false };
					url = new URL(response.headers.get('location')!, url);
					if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
						method = 'GET';
						body = undefined;
						delete base['content-type'];
					}
					continue;
				}
				const accepted = (target.successStatuses as CronSuccessStatuses | undefined) ?? '2xx';
				const captured = schedule.store_response === 1 ? await readCapped(response, cronLimits.responseBytes) : (await response.body?.cancel().catch(() => undefined), null);
				const durationMs = Math.round(performance.now() - started);
				const result = captured ? { ...captured, durationMs, url: maskUrl(url) } : { durationMs, url: maskUrl(url) };
				if (cronStatusOk(response.status, accepted)) return { status: 'succeeded', statusCode: response.status, result };
				return {
					status: 'failed',
					statusCode: response.status,
					result,
					error: `${url.host} answered HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}.`,
					retryable: response.status >= 500 || TRANSIENT_STATUSES.has(response.status),
					retryAfterMs: retryAfter(response.headers.get('retry-after'), Date.now()),
				};
			}
		} catch (error) {
			if (timeout.aborted) return { status: 'timeout', error: `No answer within ${schedule.timeout_seconds} s.`, retryable: true };
			if (signal.aborted) return { status: 'cancelled', error: messageOf(signal.reason ?? error) };
			if (error instanceof EgressError) return { status: 'failed', error: error.message, retryable: false };
			return { status: 'failed', error: `Request failed: ${messageOf(error)}`, retryable: true };
		}
	}

	/**
	 * Fetch with the egress check (D284): every address the host resolves to must be public, and
	 * the connection goes to the checked address with the hostname as TLS server name and `Host`.
	 */
	private async pinnedFetch(url: URL, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }, allowPrivate: boolean): Promise<Response> {
		const request = { method: init.method, headers: init.headers, body: init.body, signal: init.signal, redirect: 'manual' as const };
		if (allowPrivate) {
			if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new EgressError('Only http:// and https:// URLs can be called.');
			return this.fetch(url.toString(), request);
		}
		if (url.protocol !== 'https:') throw new EgressError('Only https:// URLs can be called. A platform admin can allow private networks (and http) for this schedule.');
		if (url.username || url.password) throw new EgressError('Put credentials in a header, not in the URL.');
		const host = url.hostname.replace(/^\[|\]$/g, '');
		if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host))
			throw new EgressError(`${host} is a private name. A platform admin can allow private networks for this schedule.`);
		const literal = isIP(host) !== 0;
		const addresses = literal ? [host] : await this.resolveHost(host);
		if (addresses.length === 0) throw new Error(`${host} did not resolve.`);
		const blocked = addresses.find(isPrivateAddress);
		if (blocked) throw new EgressError(`${host} resolves to a private address (${blocked}). A platform admin can allow private networks for this schedule.`);
		if (literal) return this.fetch(url.toString(), request);
		const address = addresses[0]!;
		const pinned = new URL(url.toString());
		pinned.hostname = isIP(address) === 6 ? `[${address}]` : address;
		return this.fetch(pinned.toString(), {
			...request,
			headers: { ...init.headers, host: url.host },
			tls: { serverName: host },
		});
	}

	// ---------------------------------------------------------------- identity (D285)

	private storeRunAs(principal: Principal, runAs: unknown, target: StoredTarget): StoredRunAs {
		if (runAs && typeof runAs === 'object' && 'serviceAccount' in runAs) {
			const reference = String((runAs as { serviceAccount: string }).serviceAccount);
			this.ctx.iam.require(principal, 'serviceAccount:read', { type: 'org' });
			const account = this.ctx.sqlite
				.query<{ id: string; disabled_at: number | null }, [string, string, string]>(
					'SELECT id, disabled_at FROM service_accounts WHERE org_id = ? AND (id = ? OR name = ?)',
				)
				.get(principal.orgId, reference, reference);
			if (!account) throw new NotFoundError(`Service account "${reference}"`);
			if (account.disabled_at) throw new ConflictError(`Service account "${reference}" is disabled.`);
			const stored: StoredRunAs = { kind: 'serviceAccount', serviceAccountId: account.id, orgId: principal.orgId, createdBy: principal.userId };
			const resolved = this.resolveRunAs(stored);
			if ('error' in resolved) throw new ConflictError(resolved.error);
			try {
				this.requireTargetPermission(resolved.principal, target);
			} catch (error) {
				throw new ValidationError(`The service account cannot call this target: ${messageOf(error)}`);
			}
			return stored;
		}
		return {
			// The stored token kind keeps an MCP grant an MCP grant; every other caller becomes a key.
			kind: STORED_TOKEN_KIND[principal.kind] ?? 'apiKey',
			userId: principal.userId,
			orgId: principal.orgId,
			role: principal.role,
			permissions: [...principal.permissions],
			...(principal.clientId ? { clientId: principal.clientId } : {}),
			...(principal.keyId ? { keyId: principal.keyId } : {}),
			...(principal.restriction ? { restriction: principal.restriction } : {}),
		};
	}

	private runAsPrincipal(schedule: ScheduleRow): { principal: Principal } | { error: string } {
		const stored = parseJson<StoredRunAs | null>(schedule.run_as_json, null);
		if (!stored || stored.orgId !== schedule.org_id) return { error: 'The schedule has no valid run-as identity; edit it to set one.' };
		return this.resolveRunAs(stored);
	}

	/**
	 * The principal a run executes as. A person's stored grant is capped by their current role in
	 * the schedule's org (Operations' rehydrate); a service account's bindings are compiled now.
	 * Built as a token principal (`apiKey`/`mcp`), so the grant is enforced as a ceiling and no
	 * interactive step-up applies.
	 */
	private resolveRunAs(stored: StoredRunAs): { principal: Principal } | { error: string } {
		if (stored.kind === 'serviceAccount') {
			const account = this.ctx.sqlite
				.query<{ id: string; name: string; disabled_at: number | null }, [string, string]>('SELECT id, name, disabled_at FROM service_accounts WHERE id = ? AND org_id = ?')
				.get(stored.serviceAccountId, stored.orgId);
			if (!account) return { error: 'The service account this schedule runs as was deleted.' };
			if (account.disabled_at) return { error: `The service account ${account.name} is disabled.` };
			const shell: Principal = {
				kind: 'serviceAccount',
				userId: account.id,
				orgId: stored.orgId,
				role: 'viewer',
				permissions: new Set<Permission>(),
				credential: 'job',
				actingFor: { kind: 'user', id: stored.createdBy },
			};
			return { principal: { ...shell, permissions: new Set<Permission>([...this.ctx.iam.compiledFor(shell).index.keys()]) } };
		}
		const membership = membershipIn(this.ctx.sqlite, stored.orgId, stored.userId);
		const hasMembers = Boolean(this.ctx.sqlite.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'member'").get());
		if (hasMembers && !membership) return { error: 'The person this schedule runs as is no longer a member of this organisation. Edit it to run as someone else or a service account.' };
		const principal = buildPrincipal({
			kind: stored.kind,
			userId: stored.userId,
			orgId: stored.orgId,
			role: membership?.role ?? stored.role,
			granted: stored.permissions,
			clientId: stored.clientId,
			keyId: stored.keyId,
			credential: 'job',
		});
		return {
			principal: { ...principal, ...(stored.restriction ? { restriction: stored.restriction } : {}), actingFor: { kind: 'user', id: stored.userId } },
		};
	}

	// ---------------------------------------------------------------- targets

	/** Validate a target against the org and the caller's permissions; resolve names to ids. */
	private resolveTarget(principal: Principal, target: CronTarget, allowPrivate: boolean): StoredTarget {
		const { headers: _headers, ...rest } = target as CronTarget & { headers?: Record<string, string> };
		const headerNames = 'headers' in target && target.headers ? Object.keys(target.headers) : [];
		switch (target.type) {
			case 'http': {
				const error = logDrainUrlError(target.url, { allowHttp: allowPrivate });
				if (error) throw new ValidationError(error.replace('Enter a full URL, e.g. https://logs.example.com/ingest.', 'Enter a full URL, e.g. https://example.com/cron.'));
				return { ...rest, headerNames } as StoredTarget;
			}
			case 'database': {
				const database = this.ctx.databases.requireRow(principal, target.database);
				if (!(databaseCallEngines as readonly string[]).includes(database.engine))
					throw new ValidationError(`${target.database} is ${database.engine}; database calls work on PostgreSQL, MySQL and MariaDB.`);
				if (target.role && database.engine !== 'postgres') throw new ValidationError('Running as another role is PostgreSQL only.');
				const stored = { ...rest, databaseId: database.id } as StoredTarget;
				this.requireTargetPermission(principal, stored);
				return stored;
			}
			case 'queue': {
				const broker = this.ctx.db
					.select({ id: brokers.id, deletedAt: brokers.deletedAt })
					.from(brokers)
					.where(and(eq(brokers.orgId, principal.orgId), eq(brokers.name, target.broker)))
					.get();
				if (!broker || broker.deletedAt) throw new NotFoundError(`Broker "${target.broker}"`);
				const stored = { ...rest, brokerId: broker.id } as StoredTarget;
				this.requireTargetPermission(principal, stored);
				return stored;
			}
			case 'function':
			case 'app':
			case 'job': {
				const project = this.ctx.projects.requireRow(principal, target.project);
				const runtime = effectiveRuntime(project);
				if (target.type === 'function' && runtime !== 'function') throw new ValidationError(`${target.project} is not a function; use an app or job target.`);
				if ((target.type === 'app' || target.type === 'job') && runtime !== 'process' && runtime !== 'container')
					throw new ValidationError(
						runtime === 'function' ? `${target.project} is a function; use a function target.` : `${target.project} is a ${runtime} project; ${target.type} targets need a process or container app.`,
					);
				if (target.type === 'job') this.ctx.jobs.get(principal, project, target.job);
				const stored = { ...rest, projectId: project.id, ...(target.type === 'job' ? {} : { headerNames }) } as StoredTarget;
				this.requireTargetPermission(principal, stored);
				return stored;
			}
		}
	}

	/** The permission a target needs (docs/CRON.md §3), for the caller now or the run-as at run time. */
	private requireTargetPermission(principal: Principal, target: StoredTarget): void {
		switch (target.type) {
			case 'http':
				return;
			case 'database':
				this.ctx.iam.require(principal, 'database:update', { type: 'database', id: String(target.databaseId) });
				return;
			case 'queue':
				this.ctx.iam.require(principal, 'broker:update', { type: 'broker', id: String(target.brokerId) });
				return;
			default:
				this.ctx.iam.require(principal, 'deployment:create', { type: 'project', id: String(target.projectId) });
		}
	}

	private assertPrivateNetwork(principal: Principal, allow: boolean, target: CronTarget | undefined): void {
		if (!allow) return;
		if (target && target.type !== 'http') throw new ValidationError('Private networks only apply to http targets.');
		if (!canAdministerPlatform(principal))
			throw new ForbiddenError('platform:update', 'Only a platform admin, from the dashboard, can let a schedule reach private addresses.');
	}

	private projectById(principal: Principal, projectId: string): ProjectRow {
		const row = this.ctx.sqlite.query<{ slug: string; org_id: string; deleted_at: number | null }, [string]>('SELECT slug, org_id, deleted_at FROM projects WHERE id = ?').get(projectId);
		if (!row || row.org_id !== principal.orgId || row.deleted_at) throw new NotFoundError('The target project');
		return this.ctx.projects.requireRow(principal, row.slug);
	}

	private openHeaders(schedule: ScheduleRow): Record<string, string> {
		return schedule.headers_sealed ? parseJson<Record<string, string>>(this.ctx.secrets.open(schedule.org_id, schedule.headers_sealed), {}) : {};
	}

	// ---------------------------------------------------------------- rows

	private insertRun(input: {
		schedule: ScheduleRow;
		trigger: CronRunTrigger;
		attempt?: number;
		retryOf?: string | null;
		scheduledFor: number;
		runAt: number;
		status: CronRunStatus;
		error?: string | null;
		createdBy: string | null;
	}): CronRunView {
		const id = `cronr_${newId().replace(/[^a-f0-9]/g, '').slice(0, 32)}`;
		const now = this.ctx.now();
		const finished = cronRunDone(input.status) ? now : null;
		const inserted = this.ctx.sqlite.run(
			`INSERT OR IGNORE INTO cron_runs (id, org_id, schedule_id, schedule_name, trigger, attempt, retry_of, status, scheduled_for, run_at, error, created_by, created_at, finished_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				id,
				input.schedule.org_id,
				input.schedule.id,
				input.schedule.name,
				input.trigger,
				input.attempt ?? 1,
				input.retryOf ?? null,
				input.status,
				input.scheduledFor,
				input.runAt,
				input.error ?? null,
				input.createdBy,
				now,
				finished,
			],
		).changes;
		if (inserted === 0) {
			// The occurrence was already recorded (a second control plane): return that row.
			const existing = this.ctx.sqlite
				.query<RunRow, [string, number, number]>("SELECT * FROM cron_runs WHERE schedule_id = ? AND scheduled_for = ? AND attempt = ? AND trigger IN ('schedule', 'retry')")
				.get(input.schedule.id, input.scheduledFor, input.attempt ?? 1);
			if (existing) return this.runView(existing);
		}
		return this.runView(this.runById(id)!);
	}

	private quotaBlocked(orgId: string): string | null {
		try {
			this.ctx.quota.assertCanRunCron(orgId);
			return null;
		} catch (error) {
			if (error instanceof QuotaError) return error.message;
			if (error instanceof CoreError) return error.message;
			throw error;
		}
	}

	private firstRun(expression: string, timezone: string, anchor: number, now: number): number | null {
		const parsed = parseSchedule(expression, (message) => new ValidationError(message));
		const next = nextScheduleTime(parsed, now, { timeZone: timezone, anchor });
		if (next === null) throw new ValidationError(parsed.kind === 'at' ? `"${expression}" is in the past.` : `Schedule "${expression}" never fires.`);
		return next;
	}

	private requireSchedule(principal: Principal, name: string): ScheduleRow {
		const row = this.findSchedule(principal.orgId, name);
		if (!row) throw new NotFoundError(`Cron schedule "${name}"`);
		return row;
	}

	private requireRun(principal: Principal, id: string): RunRow {
		const row = RUN_ID.test(id) ? this.runById(id) : null;
		if (!row || row.org_id !== principal.orgId) throw new NotFoundError(`Cron run "${id}"`);
		return row;
	}

	private findSchedule(orgId: string, name: string): ScheduleRow | null {
		return this.ctx.sqlite.query<ScheduleRow, [string, string]>('SELECT * FROM cron_schedules WHERE org_id = ? AND name = ?').get(orgId, name);
	}

	private scheduleById(id: string): ScheduleRow | null {
		return this.ctx.sqlite.query<ScheduleRow, [string]>('SELECT * FROM cron_schedules WHERE id = ?').get(id);
	}

	private runById(id: string): RunRow | null {
		return this.ctx.sqlite.query<RunRow, [string]>('SELECT * FROM cron_runs WHERE id = ?').get(id);
	}

	private count(sql: string, ...params: Array<string | number>): number {
		return this.ctx.sqlite.query<{ n: number }, Array<string | number>>(sql).get(...params)?.n ?? 0;
	}

	// ---------------------------------------------------------------- views

	private view(row: ScheduleRow): CronScheduleView {
		const last = this.ctx.sqlite
			.query<RunRow, [string]>("SELECT * FROM cron_runs WHERE schedule_id = ? AND trigger != 'test' ORDER BY created_at DESC, rowid DESC LIMIT 1")
			.get(row.id);
		const target = parseJson<StoredTarget>(row.target_json, { type: row.target_type });
		const { databaseId: _d, brokerId: _b, projectId, ...shown } = target;
		// Show current names: a project, database or broker can be renamed after the schedule was made.
		if (projectId) shown.project = this.ctx.sqlite.query<{ slug: string }, [string]>('SELECT slug FROM projects WHERE id = ?').get(projectId)?.slug ?? shown.project;
		if (target.databaseId) shown.database = this.ctx.sqlite.query<{ name: string }, [string]>('SELECT name FROM databases WHERE id = ?').get(target.databaseId)?.name ?? shown.database;
		if (target.brokerId) shown.broker = this.ctx.sqlite.query<{ name: string }, [string]>('SELECT name FROM brokers WHERE id = ?').get(target.brokerId)?.name ?? shown.broker;
		if (shown.type === 'http') shown.url = maskUrl(String(shown.url));
		const runAs = parseJson<StoredRunAs | null>(row.run_as_json, null);
		const status: CronScheduleStatus =
			row.enabled === 1 ? (row.consecutive_failures > 0 ? 'failing' : 'active') : row.paused_reason?.startsWith('A one-off schedule') ? 'finished' : 'paused';
		return {
			id: row.id,
			name: row.name,
			description: row.description,
			schedule: row.expression,
			timezone: row.timezone,
			target: shown,
			targetType: row.target_type,
			targetLabel: targetLabel({ ...target, ...shown } as StoredTarget),
			timeoutSeconds: row.timeout_seconds,
			maxRetries: row.max_retries,
			retryOn: row.retry_on,
			concurrency: row.concurrency,
			catchUp: row.catch_up,
			pauseAfterFailures: row.pause_after_failures,
			storeResponse: row.store_response === 1,
			allowPrivateNetwork: row.allow_private_network === 1,
			signed: row.signing_secret_sealed !== null,
			runAs: this.runAsView(runAs),
			enabled: row.enabled === 1,
			status,
			pausedReason: row.enabled === 1 ? null : row.paused_reason,
			consecutiveFailures: row.consecutive_failures,
			nextRunAt: row.enabled === 1 && row.next_run_at !== null ? iso(row.next_run_at) : null,
			lastRun: last ? this.runView(last) : null,
			createdBy: row.created_by,
			createdAt: iso(row.created_at),
			updatedAt: iso(row.updated_at),
		};
	}

	private runAsView(runAs: StoredRunAs | null): CronScheduleView['runAs'] {
		if (!runAs) return { kind: 'user', id: '', name: null };
		if (runAs.kind === 'serviceAccount') {
			const name = this.ctx.sqlite.query<{ name: string }, [string]>('SELECT name FROM service_accounts WHERE id = ?').get(runAs.serviceAccountId)?.name ?? null;
			return { kind: 'serviceAccount', id: runAs.serviceAccountId, name };
		}
		let name: string | null = null;
		try {
			const user = this.ctx.sqlite.query<{ name: string | null; email: string | null }, [string]>('SELECT name, email FROM user WHERE id = ?').get(runAs.userId);
			name = user?.name || user?.email || null;
		} catch {
			name = null;
		}
		return { kind: 'user', id: runAs.userId, name };
	}

	private runView(row: RunRow): CronRunView {
		return {
			id: row.id,
			scheduleId: row.schedule_id,
			scheduleName: row.schedule_name,
			trigger: row.trigger,
			attempt: row.attempt,
			status: row.status,
			scheduledFor: iso(row.scheduled_for),
			runAt: iso(row.run_at),
			startedAt: row.started_at !== null ? iso(row.started_at) : null,
			finishedAt: row.finished_at !== null ? iso(row.finished_at) : null,
			durationMs: row.started_at !== null && row.finished_at !== null ? Math.max(0, row.finished_at - row.started_at) : null,
			statusCode: row.status_code,
			result: row.result_json ? parseJson(row.result_json, null) : null,
			error: row.error,
			nodeTaskId: row.node_task_id,
			jobRunId: row.job_run_id,
			createdBy: row.created_by,
			createdAt: iso(row.created_at),
		};
	}

	private audit(principal: Principal, action: string, resourceId: string, args: Record<string, unknown>): void {
		this.ctx.audit.record({ principal, action, resource: 'cron', resourceId, args, result: 'ok' });
	}
}

// -------------------------------------------------------------------- helpers

/** Map a finished node task to a run outcome (D286–D288). */
function nodeOutcome(task: NodeTaskView, schedule: ScheduleRow | null): Outcome {
	const target = schedule ? parseJson<StoredTarget>(schedule.target_json, { type: schedule.target_type }) : null;
	const accepted = (target?.successStatuses as CronSuccessStatuses | undefined) ?? '2xx';
	if (task.status === 'failed') {
		const error = task.error ?? 'The node could not run the call.';
		const transient = /did not pick|did not report|offline|timed? ?out|timeout|ECONN|connect|socket|not running|unavailable/i.test(error);
		return { status: /timed? ?out|timeout/i.test(error) ? 'timeout' : 'failed', error, retryable: task.kind === 'broker.queue.send' || transient };
	}
	switch (task.kind) {
		case 'function.invoke':
		case 'workload.invoke': {
			const result = task.result as FunctionInvokeResult;
			const { headers: _headers, ...shown } = result;
			if (cronStatusOk(result.status, accepted)) return { status: 'succeeded', statusCode: result.status, result: shown };
			return {
				status: 'failed',
				statusCode: result.status,
				result: shown,
				error: `The app answered HTTP ${result.status}${result.statusText ? ` ${result.statusText}` : ''}.`,
				retryable: result.status >= 500 || TRANSIENT_STATUSES.has(result.status),
			};
		}
		case 'function.scheduled': {
			const result = task.result as FunctionScheduledResult;
			if (result.status >= 200 && result.status < 300 && !result.error) return { status: 'succeeded', statusCode: result.status, result };
			return { status: 'failed', statusCode: result.status, result, error: result.error ?? `scheduled() answered ${result.status}.`, retryable: result.status >= 500 };
		}
		case 'database.call': {
			const result = task.result as DatabaseCallResult;
			return { status: 'succeeded', result };
		}
		default:
			return { status: 'succeeded', result: task.result };
	}
}

function cronHeaders(run: RunRow, schedule: ScheduleRow): Record<string, string> {
	return {
		'yoal-cron-schedule': schedule.name,
		'yoal-cron-run-id': run.id,
		'yoal-cron-attempt': String(run.attempt),
		'yoal-cron-scheduled-time': iso(run.scheduled_for),
	};
}

function templateValues(run: RunRow, schedule: ScheduleRow) {
	return { scheduledTime: iso(run.scheduled_for), runId: run.id, attempt: String(run.attempt), scheduleName: schedule.name };
}

/** What the audit log keeps about a target: type and names, never header values or bodies. */
function targetSummary(target: StoredTarget): Record<string, unknown> {
	switch (target.type) {
		case 'http':
			return { target: 'http', method: target.method, url: maskUrl(String(target.url)), headers: target.headerNames ?? [], sign: target.sign === true };
		case 'database':
			return { target: 'database', database: target.database, function: target.function, mode: target.mode, args: Array.isArray(target.args) ? target.args.length : 0 };
		case 'queue':
			return { target: 'queue', broker: target.broker, queue: target.queue };
		case 'function':
			return { target: 'function', project: target.project, ...(target.cron ? { cron: target.cron } : { method: target.method, path: target.path }) };
		case 'app':
			return { target: 'app', project: target.project, method: target.method, path: target.path };
		case 'job':
			return { target: 'job', project: target.project, job: target.job };
	}
}

/** One line describing a target, e.g. "POST https://example.com/…". */
export function targetLabel(target: StoredTarget): string {
	switch (target.type) {
		case 'http':
			return `${target.method ?? 'POST'} ${maskUrl(String(target.url))}`;
		case 'database': {
			const args = Array.isArray(target.args) ? target.args.length : 0;
			return `${target.database}: ${target.mode === 'call' ? 'CALL' : 'SELECT'} ${target.function}(${args === 1 ? '1 arg' : `${args} args`})`;
		}
		case 'queue':
			return `${target.broker} → ${target.queue}`;
		case 'function':
			return target.cron ? `${target.project}: scheduled("${target.cron}")` : `${target.project}: ${target.method ?? 'POST'} ${target.path ?? '/'}`;
		case 'app':
			return `${target.project}: ${target.method ?? 'POST'} ${target.path ?? '/'}`;
		case 'job':
			return `${target.project}: job ${target.job}`;
	}
}

/** Query values hidden: they often carry tokens. */
function maskUrl(raw: string | URL): string {
	try {
		const url = new URL(raw.toString());
		const keys = [...new Set(url.searchParams.keys())];
		return `${url.origin}${url.pathname}${keys.length ? `?${keys.map((key) => `${encodeURIComponent(key)}=***`).join('&')}` : ''}`;
	} catch {
		return String(raw);
	}
}

async function readCapped(response: Response, cap: number): Promise<{ encoding: 'utf8' | 'base64'; body: string; size: number; truncated: boolean }> {
	const reader = response.body?.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	let kept = 0;
	let truncated = false;
	if (reader) {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (kept < cap) {
				const slice = value.subarray(0, cap - kept);
				chunks.push(slice);
				kept += slice.byteLength;
			}
			if (size > cap) {
				truncated = true;
				await reader.cancel().catch(() => undefined);
				break;
			}
		}
	}
	const bytes = Buffer.concat(chunks);
	try {
		return { encoding: 'utf8', body: new TextDecoder('utf-8', { fatal: true }).decode(bytes), size, truncated };
	} catch {
		return { encoding: 'base64', body: bytes.toString('base64'), size, truncated };
	}
}

/** `Retry-After` as seconds or an HTTP date, in ms from now; null when absent or unreadable. */
function retryAfter(value: string | null, now: number): number | null {
	if (!value) return null;
	if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
	const date = Date.parse(value);
	return Number.isNaN(date) ? null : Math.max(0, date - now);
}

function capJson(value: unknown): string {
	const text = JSON.stringify(value) ?? 'null';
	if (text.length <= cronLimits.responseBytes * 2) return text;
	return JSON.stringify({ truncated: true, preview: text.slice(0, cronLimits.responseBytes) });
}

function looksLikeJson(body: string): boolean {
	const trimmed = body.trim();
	if (!/^[[{"]/.test(trimmed)) return false;
	try {
		JSON.parse(trimmed);
		return true;
	} catch {
		return false;
	}
}

function safeParse(expression: string) {
	try {
		return parseSchedule(expression);
	} catch {
		return null;
	}
}

function safeNext(expression: string, now: number, timeZone: string): string | null {
	try {
		const next = nextScheduleTime(expression, now, { timeZone });
		return next === null ? null : iso(next);
	} catch {
		return null;
	}
}

function localLabel(time: number, timeZone: string): string {
	const parts = localParts(time, timeZone);
	const weekday = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });
	const month = new Date(Date.UTC(parts.year, parts.month - 1, 1)).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
	return `${weekday} ${parts.day} ${month} ${parts.year} ${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}
