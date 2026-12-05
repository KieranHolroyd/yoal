import { readFileSync } from 'node:fs';
import { parseArgs, rejectExtraPositionals, requirePositional, type FlagSpec } from '../args.ts';
import type { ApiClient } from '../api.ts';
import {
	CRON_METHODS,
	createBody,
	cronRunDone,
	definitionFlagSpec,
	overviewTable,
	previewLines,
	resultPreview,
	runDetails,
	runExitCode,
	runSummary,
	runTable,
	scheduleDetails,
	scheduleTable,
	updateBody,
	type CronRunStatus,
	type CronRunView,
	type CronScheduleView,
} from '../cron.ts';
import { UsageError } from '../errors.ts';
import { indent, printJson } from '../output.ts';
import { authenticatedClient } from './common.ts';
import { confirmOrRefuse } from './run-operation.ts';

/**
 * Cron schedules (docs/CRON.md): call a URL, a database function, a queue, a function, an app
 * endpoint or a job on a timetable. A thin client; every rule lives on the server.
 */

const usage = `Usage: yoal cron <command> [options]

Commands:
  list                              Every cron schedule in the org (the default)
  info <name>                       One schedule: target, next and last run, who it runs as
  create <name> [options]           Define a schedule (see "Create options")
  update <name> [options]           Change it; only the flags you pass change
  run <name>                        Run it now and wait for the result (counts like a scheduled run)
  test <name>                       Run it once now without counting towards quotas or failures
  runs <name>                       Run history, newest first (-n <limit>, --status <status>)
  run-info <run id>                 One run, with what came back
  cancel <run id>                   Cancel a queued run or abort an HTTP request in flight
  pause|resume <name>               Stop or restart the timetable; history is kept
  rotate-secret <name>              A new signing secret for a signed http schedule (printed once)
  delete <name>                     Delete a schedule and its run history
  preview '<expr>' [--tz <zone>]    The next fire times of an expression
  all                               Every timetable in the org: cron, jobs, function crons, pipelines, backups

Schedule:
  -s, --schedule '<expr>'           Five cron fields ('*/15 * * * *'), @hourly, @daily, @weekly, @monthly,
                                    '@every 15m' or '@at 2026-12-24T09:00'. Quote it.
      --tz <zone>                   IANA time zone for the fields, e.g. Europe/London (default UTC)

Targets (one):
      --http <url>                  Call a URL from the control plane (public https addresses only)
      --database <db> --function <schema.fn>
                                    SELECT schema.fn($1, …) on a managed PostgreSQL/MySQL/MariaDB
      --queue <broker>/<queue>      Publish a message to a function queue
      --function-project <slug>     A request to a function (--path), or one of its crons (--cron '<expr>')
      --app <slug> --path <path>    A request to a process or container app, without a public route
      --job <project>/<job>         Run an existing job

Target options:
  -X, --method <method>             ${CRON_METHODS.join(', ')} (default POST)
  -H, --header 'Name: value'        Add a header; repeat for more. Values are write-only.
      --clear-headers               (update) Remove every stored header
  -d, --body <text>                 Request or message body; {{scheduledTime}}, {{runId}}, {{attempt}}
                                    and {{scheduleName}} are filled in
      --body-file <path>            Read the body from a file
      --sign                        (http) Add X-Yoal-Signature with a per-schedule secret
      --success <codes>             What counts as success: 2xx (default), 2xx-3xx or 200,204
      --arg <value>                 (database) One argument; JSON scalars (30, true, null), else a string
      --call                        (database) CALL a procedure instead of SELECT fn()
      --role <role>                 (database, PostgreSQL) SET LOCAL ROLE for the call
      --content-type json|text      (queue) How the consumer decodes the body (default json)
      --delay <duration>            (queue) Hold the message back, e.g. 30s, 10m

Policies:
  -t, --timeout <duration>          Per call: 90s, 5m (default 30s; database calls up to 15m)
      --retries <n>                 Retry a failed call up to n times (0–10) with backoff
      --retry-on transient|any      Retry only network errors, timeouts, 408/425/429/5xx (default), or any failure
      --concurrency forbid|allow|replace
                                    When a run is due while the last is going (default forbid: skip it)
      --catch-up none|skip          After an outage, run a missed occurrence once (none) or skip it
      --pause-after <n|off>         Pause after n failed runs in a row
      --no-store-response           Don't keep response bodies on runs
      --run-as <service-account>    Run as a service account instead of you ('creator' to switch back)
      --allow-private-network       (http) Reach private addresses and plain http; platform admins only
      --paused                      (create) Start paused; (update) --paused / --no-paused
      --description <text>          A note for the list
  -f, --from-file <spec.json>       Start from a raw JSON body; flags override its fields
      --json-body '<json>'          The same, inline

Options:
      --no-wait                     (run, test) Print the run id and return without waiting
  -y, --yes                         Don't ask before deleting (required without a terminal)
      --json                        JSON output
  -h, --help                        Show this help

Examples:
  yoal cron create cleanup --schedule '0 3 * * *' --tz Europe/London \\
    --http https://api.example.com/cron/cleanup -H 'Authorization: Bearer …' --sign
  yoal cron create stats --schedule @hourly --database app-db --function public.refresh_stats --arg 30
  yoal cron create digest --schedule '0 8 * * 1-5' --app api --path /internal/cron/digest --retries 2
  yoal cron create nightly --schedule @daily --queue events/nightly --body '{"kind":"rollup"}'
  yoal cron run cleanup
  yoal cron preview '0 9 * * 1-5' --tz America/New_York`;

const baseFlags: FlagSpec = {
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};
const definitionFlags: FlagSpec = { ...baseFlags, ...(definitionFlagSpec as unknown as FlagSpec) };
const runFlags: FlagSpec = { ...baseFlags, wait: { type: 'boolean', default: true } };
const RUN_STATUSES: readonly CronRunStatus[] = ['queued', 'running', 'succeeded', 'failed', 'timeout', 'cancelled', 'skipped'];

const subcommands: Record<string, (argv: string[]) => Promise<void>> = {
	list: listSchedules,
	ls: listSchedules,
	info: showSchedule,
	show: showSchedule,
	get: showSchedule,
	create: createSchedule,
	add: createSchedule,
	update: updateSchedule,
	edit: updateSchedule,
	run: (argv) => startRun(argv, 'run'),
	test: (argv) => startRun(argv, 'test'),
	runs: listRuns,
	history: listRuns,
	'run-info': showRun,
	cancel: cancelRun,
	pause: (argv) => scheduleAction(argv, 'pause'),
	resume: (argv) => scheduleAction(argv, 'resume'),
	'rotate-secret': (argv) => scheduleAction(argv, 'rotate-secret'),
	delete: deleteSchedule,
	rm: deleteSchedule,
	preview: previewSchedule,
	all: listAll,
};

export async function cronCommand(argv: string[]): Promise<void> {
	const first = argv[0];
	if (first === '--help' || first === '-h' || first === 'help') {
		console.log(usage);
		return;
	}
	if (!first || first.startsWith('-')) return listSchedules(argv);
	const handler = subcommands[first];
	if (!handler) throw new UsageError(`Unknown cron command "${first}".\n\n${usage}`);
	await handler(argv.slice(1));
}

function readText(path: string): string {
	try {
		return readFileSync(path, 'utf8');
	} catch (error) {
		throw new UsageError(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Parse `<name>` plus flags; null when --help was printed. */
function parseNamed(argv: string[], spec: FlagSpec, command: string, what = 'name') {
	const args = parseArgs(argv, spec);
	if (args.boolean('help')) {
		console.log(usage);
		return null;
	}
	const line = `Usage: yoal cron ${command} <${what}>`;
	rejectExtraPositionals(args, 1, line);
	return { args, value: requirePositional(args, 0, `${what}.\n\n${line}`) };
}

// ---------------------------------------------------------------- schedules

async function listSchedules(argv: string[]): Promise<void> {
	const args = parseArgs(argv, baseFlags);
	if (args.boolean('help')) return void console.log(usage);
	rejectExtraPositionals(args, 0, 'Usage: yoal cron list [--json]');
	const { schedules, raw } = await (await authenticatedClient()).listCronSchedules();
	if (args.boolean('json')) return printJson(raw);
	if (schedules.length === 0) {
		console.log(`No cron schedules yet. Create one with: yoal cron create <name> --schedule '*/15 * * * *' --http <url>`);
		return;
	}
	console.log(scheduleTable(schedules));
}

async function showSchedule(argv: string[]): Promise<void> {
	const parsed = parseNamed(argv, baseFlags, 'info');
	if (!parsed) return;
	const { schedule, raw } = await (await authenticatedClient()).getCronSchedule(parsed.value);
	if (parsed.args.boolean('json')) return printJson(raw);
	console.log(scheduleDetails(schedule).join('\n'));
}

function printSecret(schedule: CronScheduleView): void {
	if (!schedule.signingSecret) return;
	console.log('');
	console.log(`Signing secret: ${schedule.signingSecret}`);
	console.log('Store it now: it is shown only this once. Receivers verify X-Yoal-Signature with it');
	console.log(`(t=<unix>,v1=HMAC-SHA256(secret, "<t>.<body>")). Rotate with: yoal cron rotate-secret ${schedule.name}`);
}

async function createSchedule(argv: string[]): Promise<void> {
	const args = parseArgs(argv, definitionFlags);
	if (args.boolean('help')) return void console.log(usage);
	rejectExtraPositionals(args, 1, `Usage: yoal cron create <name> --schedule '<expr>' <target> [options]. Quote the schedule.`);
	const body = createBody(args.positionals[0], args, { readFile: readText });
	const { schedule, raw } = await (await authenticatedClient()).createCronSchedule(body);
	if (args.boolean('json')) return printJson(raw);
	console.log(`Created cron schedule ${schedule.name}.`);
	console.log(indent(scheduleDetails(schedule)));
	printSecret(schedule);
	console.log(`\nTry it now without counting it: yoal cron test ${schedule.name}`);
}

async function updateSchedule(argv: string[]): Promise<void> {
	const parsed = parseNamed(argv, definitionFlags, 'update');
	if (!parsed) return;
	const body = updateBody(parsed.args, { readFile: readText });
	const { schedule, raw } = await (await authenticatedClient()).updateCronSchedule(parsed.value, body);
	if (parsed.args.boolean('json')) return printJson(raw);
	console.log(`Updated ${schedule.name}.`);
	console.log(indent(scheduleDetails(schedule)));
	printSecret(schedule);
}

async function scheduleAction(argv: string[], action: 'pause' | 'resume' | 'rotate-secret'): Promise<void> {
	const parsed = parseNamed(argv, baseFlags, action);
	if (!parsed) return;
	const { schedule, raw } = await (await authenticatedClient()).cronScheduleAction(parsed.value, action);
	if (parsed.args.boolean('json')) return printJson(raw);
	if (action === 'pause') console.log(`Paused ${schedule.name}; it can still be run by hand.`);
	else if (action === 'resume') console.log(`Resumed ${schedule.name}; next run ${schedule.nextRunAt ?? '-'}.`);
	else {
		console.log(`Rotated the signing secret of ${schedule.name}.`);
		printSecret(schedule);
	}
}

async function deleteSchedule(argv: string[]): Promise<void> {
	const parsed = parseNamed(argv, { ...baseFlags, yes: { type: 'boolean', short: 'y' } }, 'delete');
	if (!parsed) return;
	const confirmed = await confirmOrRefuse(`Delete cron schedule ${parsed.value} and its run history? [y/N] `, {
		yes: parsed.args.boolean('yes'),
		refusal: `Refusing to delete ${parsed.value} without confirmation. Pass --yes.`,
	});
	if (!confirmed) return void console.log('Cancelled.');
	const raw = await (await authenticatedClient()).deleteCronSchedule(parsed.value);
	if (parsed.args.boolean('json')) return printJson(raw);
	console.log(`Deleted ${parsed.value}.`);
}

async function previewSchedule(argv: string[]): Promise<void> {
	const args = parseArgs(argv, { ...baseFlags, tz: { type: 'string' }, timezone: { type: 'string' }, count: { type: 'string', short: 'n' } });
	if (args.boolean('help')) return void console.log(usage);
	const line = `Usage: yoal cron preview '<expr>' [--tz <zone>] [-n <count>]`;
	if (args.positionals.length > 1) throw new UsageError(`Quote the expression so the shell passes it as one argument.\n\n${line}`);
	const schedule = requirePositional(args, 0, `expression. ${line}`);
	const count = args.string('count');
	const parsedCount = count === undefined ? undefined : Number(count);
	if (parsedCount !== undefined && (!Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > 20)) throw new UsageError('-n must be from 1 to 20.');
	const timezone = args.string('tz') ?? args.string('timezone');
	const { preview, raw } = await (await authenticatedClient()).previewCronSchedule({
		schedule,
		...(timezone ? { timezone } : {}),
		...(parsedCount ? { count: parsedCount } : {}),
	});
	if (args.boolean('json')) return printJson(raw);
	console.log(previewLines(preview).join('\n'));
}

async function listAll(argv: string[]): Promise<void> {
	const args = parseArgs(argv, baseFlags);
	if (args.boolean('help')) return void console.log(usage);
	rejectExtraPositionals(args, 0, 'Usage: yoal cron all [--json]');
	const { schedules, raw } = await (await authenticatedClient()).allSchedules();
	if (args.boolean('json')) return printJson(raw);
	if (schedules.length === 0) return void console.log('Nothing runs on a timetable in this organisation yet.');
	console.log(overviewTable(schedules));
}

// ---------------------------------------------------------------- runs

async function startRun(argv: string[], kind: 'run' | 'test'): Promise<void> {
	const parsed = parseNamed(argv, runFlags, kind);
	if (!parsed) return;
	const client = await authenticatedClient();
	const { run } = await client.startCronRun(parsed.value, kind);
	if (!parsed.args.boolean('wait')) {
		if (parsed.args.boolean('json')) return printJson({ run });
		console.log(run.id);
		console.error(`Started. Check it with: yoal cron run-info ${run.id}`);
		return;
	}
	const done = await waitForRun(client, run);
	if (parsed.args.boolean('json')) printJson({ run: done });
	else printOutcome(done);
	process.exitCode = runExitCode(done);
}

/** Poll with `?wait=25` until the run finishes. */
export async function waitForRun(client: Pick<ApiClient, 'getCronRun'>, run: CronRunView, notify: (message: string) => void = (message) => console.error(message)): Promise<CronRunView> {
	let current = run;
	let announced = false;
	while (!cronRunDone(current.status)) {
		if (!announced && current.nodeTaskId) {
			notify(`Waiting for the node to run ${current.id}…`);
			announced = true;
		}
		current = (await client.getCronRun(run.id, { waitSeconds: 25 })).run;
	}
	return current;
}

function printOutcome(run: CronRunView): void {
	console.log(runSummary(run));
	const preview = resultPreview(run.result);
	if (preview !== null) console.log(indent(preview.split('\n')));
}

async function listRuns(argv: string[]): Promise<void> {
	const parsed = parseNamed(argv, { ...baseFlags, limit: { type: 'string', short: 'n' }, status: { type: 'string' } }, 'runs');
	if (!parsed) return;
	const limit = parsed.args.string('limit') ? Number(parsed.args.string('limit')) : 20;
	if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new UsageError('--limit must be from 1 to 200.');
	const status = parsed.args.string('status');
	if (status && !(RUN_STATUSES as readonly string[]).includes(status)) throw new UsageError(`--status must be one of ${RUN_STATUSES.join(', ')}.`);
	const { runs, raw } = await (await authenticatedClient()).listCronRuns(parsed.value, { limit, ...(status ? { status } : {}) });
	if (parsed.args.boolean('json')) return printJson(raw);
	if (runs.length === 0) return void console.log(`No runs yet. Run it now with: yoal cron run ${parsed.value}`);
	console.log(runTable(runs));
}

async function showRun(argv: string[]): Promise<void> {
	const parsed = parseNamed(argv, baseFlags, 'run-info', 'run id');
	if (!parsed) return;
	const { run, raw } = await (await authenticatedClient()).getCronRun(parsed.value);
	if (parsed.args.boolean('json')) return printJson(raw);
	console.log(runDetails(run).join('\n'));
}

async function cancelRun(argv: string[]): Promise<void> {
	const parsed = parseNamed(argv, baseFlags, 'cancel', 'run id');
	if (!parsed) return;
	const { run, raw } = await (await authenticatedClient()).cancelCronRun(parsed.value);
	if (parsed.args.boolean('json')) return printJson(raw);
	console.log(cronRunDone(run.status) ? `Run ${run.id} is ${run.status}.` : `Cancelling ${run.id}; a call already on a node finishes and its result is ignored.`);
}
