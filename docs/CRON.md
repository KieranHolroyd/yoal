# Yoal — Cron service

Status: **built 2026-12-01** (D282–D289, migration `0149_cron.sql`). Covered by unit tests in
contracts, core, the agent, the CLI and the control plane. The agent's `database.call` was run
against real PostgreSQL 17, MySQL 8.4 and MariaDB 11.8 containers; neither node target has run
through a real agent on a Debian/Podman node yet.

A **cron schedule** is an org-owned resource that calls something on a timetable: a URL, a database
function, a queue, a function, an app endpoint or a job. Each call is a **run** with a status,
timing, result and retries, kept in a history. This is one place for "every five minutes, do X",
whatever X is.

Everything goes through `packages/core` (`CronService`); REST, MCP, the CLI and the dashboard
(**Scheduled jobs** in the sidebar) are thin surfaces.

---

## 1. Where it fits

| Existing | What it does | Why the cron service is separate |
|---|---|---|
| **Jobs** ([SCHEDULER.md](./SCHEDULER.md#jobs)) | A cron *command* inside one process/container app | Only commands, only in that app's runtime. The cron service can **target** a job (§3.6). |
| **Function crons** (FN9) | `scheduled()` from `wrangler.jsonc` | Needs a code change and a redeploy. The cron service can run a declared cron or call a path (§3.4). |
| **`pg_cron`** ([DATABASES.md](./DATABASES.md)) | SQL inside Postgres 18 | Postgres only; no history, retries or alerts in Yoal. |
| **Pipeline `schedule`** ([PIPELINES.md](./PIPELINES.md)) | Starts CI | CI, not app work. |
| **`scheduled_tasks`**, **Flows** | Internal primitives | Not something users see. A run is one step plus retries; the Jobs pattern fits it better than a flow. |

The dashboard's **All schedules** view lists cron schedules next to jobs, function crons, pipeline
schedules and database backup policies (read-only for the others), so "what runs when" has one
answer.

---

## 2. Model (migration 0149)

| Table | Holds |
|---|---|
| `cron_schedules` | `cron_<hex>` id, org, `name` (unique per org), `description`, `expression`, `timezone`, `target_type` + `target_json` (no secrets), `secrets_sealed` (header values and the signing secret, sealed with the org key), `timeout_seconds`, `max_retries`, `retry_on`, `concurrency`, `catch_up`, `pause_after_failures`, `store_response`, `enabled`, `next_run_at`, `run_as_json` (the stored principal, §5), `consecutive_failures`, `paused_reason`, timestamps. |
| `cron_runs` | `cronr_<hex>` id, org, schedule, `scheduled_for`, `trigger` (`schedule`/`manual`/`retry`/`test`), `attempt`, `retry_of`, `status`, lease (`lease_owner`, `lease_until`), `node_task_id`, `run_at`, `started_at`, `finished_at`, `status_code`, `result_json` (cut to 16 KiB), `error`. |

- **Ids** are `cron_…` (schedules) and `cronr_…` (runs).
- **Statuses**: `queued → running → succeeded | failed | timeout | cancelled | skipped`.
- **One dispatch per occurrence.** `(schedule_id, scheduled_for, attempt)` is unique for scheduled
  runs, and a schedule is claimed with `UPDATE … SET next_run_at = <next> WHERE id = ? AND
  next_run_at = <due>`, so two control planes fire an occurrence once.
- **At-least-once delivery.** A control plane that dies mid-request loses the run's lease, and the
  run is retried. HTTP, function and app calls carry the run id in `Yoal-Cron-Run-Id`, and a queue
  message uses it as its `Nats-Msg-Id`, so receivers can drop duplicates. A database call gets no
  extra argument; make the function idempotent.
- **History.** Each schedule keeps its newest 100 finished runs.

### 2.1 Limits (`cronLimits`)

| Limit | Value |
|---|---|
| Schedules per org | 200 (and the `cronSchedules` quota) |
| Runs per org per day | the `cronRunsPerDay` quota (skipped and test runs do not count) |
| Minimum interval | 1 minute |
| Timeout | 1 s – 15 min (HTTP, function, app, queue: 5 min max; database: 15 min) |
| Retries | 0 – 10, backoff 30 s doubling to 1 h, or the receiver's `Retry-After` (capped at 1 h) |
| In-flight HTTP runs | 10 per org, 100 per control plane |
| Open node tasks from cron | 50 per org, a budget separate from interactive tools (D124's 50) |
| Request body | 64 KiB; headers: 30, 8 KiB each |
| Stored response | 16 KiB of body, or nothing when `storeResponse` is off |

---

## 3. Targets

Every target has `type` and its own fields. A target never stores a secret in `target_json`:
header values and the signing secret go into `secrets_sealed` and are write-only.

### 3.1 `http`

```json
{ "type": "http", "url": "https://example.com/cron/cleanup", "method": "POST",
  "headers": { "Authorization": "Bearer …" }, "body": "{\"at\":\"{{scheduledTime}}\"}",
  "successStatuses": "2xx", "sign": true }
```

- Sent **from the control plane**. Public addresses only (D284): the host is resolved, every
  address must be public, and the request connects to the checked IP with the original host as
  TLS server name and `Host` header, so DNS cannot change between the check and the connect. Names
  under `.localhost`, `.local` and `.internal` are refused. Up to 3 redirects are followed, each
  checked the same way. Only `https://`, unless a platform admin allowed private networks for this
  schedule from the dashboard (as with log drains); that flag is not on MCP.
- `successStatuses`: `2xx` (default), `2xx-3xx`, or a list of codes.
- `sign: true` adds `X-Yoal-Signature` (`webhook-signature.ts`, Stripe's scheme) with a per-schedule
  secret returned once at create (and on rotate).
- Every request carries `User-Agent: Yoal-Cron/<version>`, `Yoal-Cron-Schedule`,
  `Yoal-Cron-Run-Id`, `Yoal-Cron-Attempt` and `Yoal-Cron-Scheduled-Time`.
- Body templating replaces exactly `{{scheduledTime}}`, `{{runId}}`, `{{attempt}}` and
  `{{scheduleName}}`; nothing else is evaluated.
- Retries happen on network errors, timeouts, `408`, `425`, `429` and `5xx`. `retryOn: "any"`
  retries every failure.

### 3.2 `database` (D286)

```json
{ "type": "database", "database": "app-db", "function": "public.refresh_stats",
  "args": [30, "daily"], "mode": "select", "role": "reporting" }
```

- **Calls only**: `SELECT schema.fn($1, $2, …)` (`mode: "select"`, default) or `CALL
  schema.proc(…)` (`mode: "call"`). The name is validated as one or two identifiers
  (`[A-Za-z_][A-Za-z0-9_$]{0,62}`), quoted per engine; arguments are JSON scalars (string, number,
  boolean, null; at most 20) bound as **parameters**, never pasted into SQL. Raw SQL is not offered;
  use `pg_cron` for that. A JSON result comes back as JSON, a bigint as a string.
- Engines: **PostgreSQL, MySQL, MariaDB**. MongoDB, Valkey and Redis are deferred.
- Runs on the **primary's node** as the node task `database.call` (§4): the agent fetches the
  database's activation, connects over loopback as the owner with Bun's SQL client, and runs the
  call with a statement timeout: Postgres in one transaction with `SET LOCAL statement_timeout`;
  MySQL with `max_execution_time` (it bounds `SELECT` only); MariaDB with `max_statement_time` (it
  bounds `CALL` too). The client timeout closes the connection whatever the engine. MySQL 8's
  `caching_sha2_password` makes a plaintext client fetch the server's RSA key on the first login
  after a restart; the agent allows that, as the studio's client does, because the connection
  never leaves node loopback.
- `role` (Postgres only): `SET LOCAL ROLE` to a role the owner is a member of, so a schedule can
  run with less than owner rights.
- The result is the first row, cut to 16 KiB, plus the row count.
- Needs `database:update` on the database.

### 3.3 `queue`

```json
{ "type": "queue", "broker": "events", "queue": "nightly", "body": "{\"kind\":\"rollup\"}",
  "contentType": "json", "delaySeconds": 0 }
```

The existing `broker.queue.send` node task (D124). The run id is the `Nats-Msg-Id`, so JetStream
drops a duplicate publish inside its dedupe window. Needs `broker:update`.

### 3.4 `function`

```json
{ "type": "function", "project": "my-fn", "path": "/tasks/rollup", "method": "POST", "body": "…" }
{ "type": "function", "project": "my-fn", "cron": "0 * * * *" }
```

Either a request to the function's host socket (`function.invoke`) or one of its declared crons
(`function.scheduled`). No public route needed. Needs `deployment:create`.

### 3.5 `app` (D287)

```json
{ "type": "app", "project": "api", "path": "/internal/cron/rollup", "method": "POST" }
```

Process and container projects. The new typed node task `workload.invoke` sends one request to
replica 0's loopback upstream on its node, the way Caddy would, so an internal endpoint never needs
a public route or an access bypass. Paths under `/__yoal/` are refused. Needs `deployment:create`.

### 3.6 `job`

```json
{ "type": "job", "project": "api", "job": "send-digests" }
```

Runs an existing job (`JobService.run`). The cron run links to the job run and settles when it
does. Needs `deployment:create`.

---

## 4. Running

- **Dispatcher.** Every 5 s on the active control plane (and from the 60 s maintenance sweep):
  1. *Fire*: claim each due schedule, compute the next time from **now**, and insert a `queued`
     run (or a `skipped` one, with the reason: concurrency, quota or catch-up). A suspended org's
     schedules move on without a run.
  2. *Start*: lease due `queued` runs (conditional update, 5 min lease plus the timeout), check the
     run-as principal (§5), then start the target. HTTP runs execute in-process; node targets
     insert a node task and keep its id.
  3. *Settle*: node-task runs settle when their task finishes (polled each tick); job runs when
     their job run finishes.
  4. *Recover*: a `running` run whose lease passed is failed (and retried) as "the control plane
     stopped while this run was in flight".
- **Missed occurrences.** `catchUp: "none"` (default) runs a missed occurrence once after an outage,
  as Jobs do. `catchUp: "skip"` skips anything more than one minute late and records it `skipped`.
- **Concurrency**: `forbid` (default) records a `skipped` run; `allow` runs both; `replace` cancels
  the queued one and aborts the running HTTP request (node tasks cannot be aborted, so they are
  left to finish and their result is ignored).
- **Retries** create a new run (`trigger: retry`, `attempt + 1`, `retry_of`) at the backoff time.
- **Auto-pause.** With `pauseAfterFailures: N`, the Nth consecutive failed occurrence (after its
  retries) pauses the schedule with a reason and emits `cron.schedule-paused`.
- **Test runs** (`POST …/test`) run the target once, now, with `trigger: test`; they do not count
  towards quotas, failures or auto-pause.
- **Standby.** A standby control plane (`YOAL_STANDBY=1`) dispatches nothing.

### 4.1 Node tasks (D288)

Two new kinds, both typed verbs, never a generic request:

| Kind | Target | What the agent does |
|---|---|---|
| `database.call` | a database (`db_…`) on its primary node | Fetch the activation, connect over loopback as the owner, run the call (§3.2). |
| `workload.invoke` | replica 0 of a process/container app | One HTTP request to the workload's loopback upstream (TCP or unix socket). |

- Agents advertise `cron-db` and `workload-invoke`; older agents are refused with "update the node
  first".
- Cron's tasks count against their own budget (`cronLimits.openNodeTasksPerOrg`), so a busy cron
  setup never locks people out of the dashboard's queue and function tools.
- A task carrying its own timeout gets a lease of `timeout + 30 s` instead of the fixed 90 s.
- The agent runs leased tasks side by side and reports each one as it finishes, so a ten-minute
  database call never holds up a queue peek.

---

## 5. Identity and permissions (D285)

- A schedule **runs as** a principal: the person who created it (default) or a service account
  (`runAs: { serviceAccount: "<id or name>" }`). For a person, the grant stored at create is capped
  by their **current** role in the schedule's org on every run, the Operations pattern
  (docs/OPERATIONS.md); it is built as a token principal, so no interactive step-up applies. A
  service account's bindings are compiled on every run, with the creator recorded as `actingFor`.
- Choosing a service account needs `serviceAccount:read`, and the account itself must hold the
  target's permission.
- Someone who left the org, a disabled or deleted service account, or a lost target permission
  makes each run **fail** with the reason (no retry), so the failure count, the `cron.run-failed`
  event and the `cron_failing` alert all notice.
- The target's permission (§3) is checked at create, at update and on every run.
- New permissions (`cron` resource, org scope): `cron:read` (viewer), `cron:create`,
  `cron:update` (deployer; also run now, test, pause, resume, cancel), `cron:delete` (admin,
  destructive). Agents get read/create/update by default, never delete.
- Suspended or deleting orgs dispatch nothing (`orgs.isActive`).
- Audit: `cron.create|update|pause|resume|run|test|delete|rotate_secret`, with target type, names
  and header names, never header values, bodies or arguments.

---

## 6. Operations

- **Events** (`cron` source, [EVENTS.md](./EVENTS.md)): `run-failed` (after the last retry),
  `run-recovered` (first success after a failure) and `schedule-paused`. Rules can filter one
  schedule.
- **System alert** `cron_failing` (Alerts → System alerts): any schedule with at least
  `cronFailingAlertRuns` consecutive failed occurrences (default 3).
- **Metrics**: `/metrics/cron` per schedule (runs, failures, consecutive failures, last duration,
  next run).
- **Config export/import** includes schedules; sealed values come back as `"<sealed>"` and must be
  entered again.
- **Org purge** removes schedules and runs (purge manifest). **Moving a project** pauses the
  schedules in the old org that target it, or the databases and brokers that move with it, with a
  reason; the transfer plan lists them before you confirm.
- **Config import** creates schedules paused when they need header values again, and skips ones
  that reach a private network or carry a credential in the URL (manual steps say what to do).
- **Feature flag** `YOAL_FEATURE_CRON` (default on). Off hides the nav entry, refuses writes and
  stops the dispatcher; schedules are kept.

---

## 7. Surfaces

- **REST** (`/api/v1/cron`):

  | Method | Path | Permission |
  |---|---|---|
  | GET / POST | `/cron` | `cron:read` / `cron:create` |
  | GET / PATCH / DELETE | `/cron/:name` | `cron:read` / `cron:update` / `cron:delete` |
  | POST | `/cron/:name/run`, `/test`, `/pause`, `/resume`, `/rotate-secret` | `cron:update` |
  | GET | `/cron/:name/runs` | `cron:read` |
  | GET | `/cron/runs/:id` (`?wait=<s≤25>`) | `cron:read` |
  | POST | `/cron/runs/:id/cancel` | `cron:update` |
  | POST | `/cron/preview` `{ expression, timezone }` → next 5 times | any member |
  | GET | `/cron/all` | the All schedules view |

- **MCP**: `list_cron_schedules`, `get_cron_schedule`, `get_cron_runs`, `create_cron_schedule`,
  `update_cron_schedule`, `pause_cron_schedule`, `resume_cron_schedule`, `run_cron_schedule`,
  `delete_cron_schedule`. The assistant asks before `run_cron_schedule` and
  `delete_cron_schedule`. Header values and the signing secret are write-only; private-network
  egress is dashboard-only.
- **CLI**: `yoal cron list|info|create|update|pause|resume|run|test|runs|run-info|cancel|delete|preview`.
- **Dashboard**: **Scheduled jobs** in the sidebar: list (status, next run, last result), create/edit with a
  form per target type (a refused save shows each REST `issues` entry under its field and keeps
  only unplaced messages in the alert, D374), a next-five-times preview and **Test**, a detail page with run history and
  the stored response, and **All schedules**.

---

## 8. Schedule expressions (D283)

The shared parser in `@yoal/contracts` (`cron.ts`), extended:

- Five fields as before, plus nicknames `@hourly`, `@daily` (`@midnight`), `@weekly`, `@monthly`,
  `@yearly` (`@annually`).
- `@every <n>m|h` (1 m to 24 h), counted from the minute the schedule was saved (anchored, so a
  restart never shifts it).
- One-shot `@at <ISO-8601 time>`: runs once, then the schedule is disabled.
- **Time zones**: an IANA name (default `UTC`). Fields are matched against the local wall clock.
  On a **spring-forward** gap a local time that does not exist runs at the first minute after the
  gap; on a **fall-back** overlap a matching local time runs once, at its first occurrence. A
  `@every` schedule ignores the time zone.

Jobs keep their UTC-only schedules; the parser change is backward compatible.

---

## 9. Not built

- MongoDB, Valkey and Redis database targets.
- Raw SQL targets (decided against for v1; `pg_cron` covers Postgres).
- Pipeline dispatch as a target.
- Per-run log lines in the Logs Explorer (the run table is the history).
