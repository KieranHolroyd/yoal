---
title: Cron
description: Call a URL, a database function, a queue, a Function, an app endpoint or a job on a schedule, in any time zone, with retries and a run history.
---

A cron schedule calls one target on a timetable: an HTTPS URL, a function in a managed database, a queue, a [Function](/compute/functions), an endpoint in your own app, or an existing [job](/compute/scheduled-jobs). Every call is a **run** you can inspect afterwards, with its status, timing and what came back. Use cron when the work already lives somewhere and only needs calling; use a [job](/compute/scheduled-jobs) when you want Yoal to run a command inside your app.

> [!NOTE]
> Cron is on unless a platform admin sets `YOAL_FEATURE_CRON=0` (see [configuration](/self-hosting/configuration)). Database and app targets run on the node that hosts them, so that node needs a current agent.

## Create a schedule

In the dashboard, open **Scheduled jobs** and choose **New schedule**. Pick a target, write the timetable (the form shows the next five times), and press **Test** to call it once before you save.

From the CLI:

```sh
yoal cron create nightly-report --schedule '0 6 * * *' --tz Europe/London \
  --http https://example.com/hooks/report -H 'Authorization: Bearer …' --sign
```

The schedule above calls the URL at 06:00 London time every day, winter and summer. The `Authorization` header is stored encrypted and is never shown again; `--sign` adds an `X-Yoal-Signature` header and prints its signing secret once.

## Timetables

| You write | It runs |
|---|---|
| `*/15 * * * *` | Every 15 minutes (minute, hour, day of month, month, day of week) |
| `0 9 * * 1-5` | 09:00 on weekdays, in the schedule's time zone |
| `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly` | At the start of each hour, day (midnight), week (Sunday), month or year |
| `@every 90m` | Every 90 minutes from when you saved it (1 minute to 24 hours); time zones don't apply |
| `@at 2026-12-24T09:00` | Once, then the schedule is marked finished. Add `Z` or `+01:00` to fix the zone |

The time zone is any IANA name, such as `UTC` (the default), `Europe/London` or `America/New_York`. When clocks go forward, a time that doesn't exist that night runs at the first minute after the jump; when clocks go back, a repeated time runs once, the first time it occurs. If Yoal was down when a run was due, it runs once when it comes back, not once per missed time; set **catch-up** to *skip* to drop late runs instead.

## Targets

### A URL

Yoal sends the request from the control plane, to public addresses only. The address the hostname resolves to is checked and then used for the connection, so a DNS answer can't point the request at your private network. Up to three redirects are followed, each checked the same way. A platform admin can let a schedule reach a private network (and plain `http://`) from the dashboard.

Every request carries `Yoal-Cron-Schedule`, `Yoal-Cron-Run-Id`, `Yoal-Cron-Attempt` and `Yoal-Cron-Scheduled-Time` headers. A retried run keeps the same scheduled time but gets a new run id, so use the scheduled time to ignore a duplicate. In the body you can use `{{scheduledTime}}`, `{{runId}}`, `{{attempt}}` and `{{scheduleName}}`.

By default any `2xx` answer is a success. You can accept `2xx–3xx` or list exact codes instead.

### A database function

```sh
yoal cron create refresh-stats --schedule '*/30 * * * *' \
  --database app-db --function public.refresh_stats --arg 30 --arg daily
```

Yoal runs `SELECT public.refresh_stats($1, $2)` on the database's primary as its owner, with your arguments sent as parameters (never pasted into the SQL). Use `--call` for a procedure (`CALL …`). On PostgreSQL, `--role reporting` runs the call as a role the owner belongs to, so a schedule can have fewer rights than the owner. The run keeps the first row of the result. This works on PostgreSQL, MySQL and MariaDB; raw SQL statements are not supported (on PostgreSQL, the `pg_cron` extension does that).

### A queue, a Function, an app or a job

| Target | CLI | What happens |
|---|---|---|
| Queue | `--queue events/rollups --body '{"kind":"daily"}'` | Publishes one message to a [function queue](/compute/functions); the run id is the message id, so a retried publish isn't delivered twice |
| Function | `--function-project my-fn --path /tasks/rollup` or `--cron '0 * * * *'` | Sends a request to the Function, or runs one of its own cron triggers now. No public route is needed |
| App | `--app api --path /internal/cron/rollup` | Sends a request straight to the app on its node, the way Yoal's proxy would. The endpoint doesn't need a public domain or access rule |
| Job | `--job api/send-digests` | Runs the job; the cron run finishes when the job does |

## Who a schedule runs as

A schedule acts with the permissions of the person who created it, checked again on every run against their current role. If they leave the organisation or lose access to the target, runs fail with the reason. To keep a schedule independent of one person, have it run as a [service account](/cli/identity-and-access) instead (`--run-as <account>`); the account needs the same access to the target.

| Target | Permission needed |
|---|---|
| URL | none beyond `cron:create` / `cron:update` |
| Database function | `database:update` on the database |
| Queue | `broker:update` on the broker |
| Function, app, job | `deployment:create` on the project |

Viewers can see schedules and runs; deployers can create, change, pause and run them; deleting one needs `cron:delete` (admins).

## Runs, retries and failures

Each run is `queued`, `running`, then `succeeded`, `failed`, `timeout`, `cancelled` or `skipped`. A schedule keeps its newest 100 runs.

| Option | CLI flag | Default | Meaning |
|---|---|---|---|
| Timeout | `--timeout <s>` | 30 s | Up to 5 minutes, or 15 for a database call |
| Retries | `--retries <n>` | 0 | Extra attempts after a failure: 30 s, 1 min, 2 min…, or what the receiver's `Retry-After` asks for |
| Retry on | `--retry-on any` | transient | By default only network errors, timeouts, 408, 425, 429 and 5xx are retried |
| Concurrency | `--concurrency` | forbid | If the last run is still going: `forbid` skips the new one, `allow` runs both, `replace` cancels the old one |
| Pause after | `--pause-after <n>` | off | Pause the schedule after this many failed runs in a row |
| Keep responses | `--no-store-response` | on | Keep up to 16 KiB of what came back on each run |

`yoal cron run <name>` calls the target now and counts like a scheduled run; `yoal cron test <name>` does the same but never counts towards quotas, failures or auto-pause.

When a run fails for good (after its retries), Yoal records a `cron` event you can [send to a queue](/compute/functions), and after three failures in a row the **Cron schedule failing** system alert fires (platform admins can change the threshold in **Alerts → System alerts**). The next success clears it. Prometheus metrics are at `/metrics/cron`.

## All schedules

**Cron → All schedules** (or `yoal cron all`) lists every timetable in the organisation in one place: cron schedules, app jobs, Function cron triggers, pipeline schedules and database backups, sorted by when they run next.

## Limits

An organisation can have up to 200 cron schedules; platform admins can set lower `cronSchedules` and `cronRunsPerDay` [quotas](/self-hosting/quotas-and-limits). A scheduled run over the daily quota is recorded as skipped.
