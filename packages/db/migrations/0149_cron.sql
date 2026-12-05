-- The cron service (docs/CRON.md, D282–D289). Additive only.
--
-- `cron_schedules`: an org-owned schedule that calls a typed target. `target_json` never holds a
-- secret: header values and the signing secret are sealed with the org key in `headers_sealed` and
-- `signing_secret_sealed`. `next_run_at` is the claim: the dispatcher moves it with a conditional
-- UPDATE, so two control planes fire an occurrence once. `run_as_json` is the stored principal a
-- run executes as, re-checked against the person's current role on every run (D285).
-- `target_type`, `status`, `trigger` and the policies keep CHECKs out on purpose (the lesson of 0028).
CREATE TABLE IF NOT EXISTS cron_schedules (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  expression TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  -- `@every` counts from here (epoch ms, minute-aligned).
  anchor_at INTEGER NOT NULL,
  target_type TEXT NOT NULL,
  target_json TEXT NOT NULL,
  headers_sealed TEXT,
  signing_secret_sealed TEXT,
  timeout_seconds INTEGER NOT NULL DEFAULT 30,
  max_retries INTEGER NOT NULL DEFAULT 0,
  retry_on TEXT NOT NULL DEFAULT 'transient',
  concurrency TEXT NOT NULL DEFAULT 'forbid',
  catch_up TEXT NOT NULL DEFAULT 'none',
  pause_after_failures INTEGER,
  store_response INTEGER NOT NULL DEFAULT 1,
  allow_private_network INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER,
  run_as_json TEXT NOT NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  paused_reason TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cron_schedules_org_name_idx ON cron_schedules (org_id, name);
CREATE INDEX IF NOT EXISTS cron_schedules_due_idx ON cron_schedules (enabled, next_run_at);

-- `cron_runs`: one call. A scheduled occurrence (and each of its retries) is unique per
-- `(schedule_id, scheduled_for, attempt)`, so a second control plane cannot insert it twice.
-- `lease_owner`/`lease_until` hold a running HTTP run on one control plane; node targets keep the
-- `node_task_id` (or `job_run_id`) they settle from. Rows are trimmed to the newest 100 per schedule.
CREATE TABLE IF NOT EXISTS cron_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  schedule_name TEXT NOT NULL,
  trigger TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  retry_of TEXT,
  status TEXT NOT NULL,
  scheduled_for INTEGER NOT NULL,
  run_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  node_task_id TEXT,
  job_run_id TEXT,
  status_code INTEGER,
  result_json TEXT,
  error TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS cron_runs_occurrence_idx ON cron_runs (schedule_id, scheduled_for, attempt) WHERE trigger IN ('schedule', 'retry');
CREATE INDEX IF NOT EXISTS cron_runs_due_idx ON cron_runs (status, run_at);
CREATE INDEX IF NOT EXISTS cron_runs_schedule_idx ON cron_runs (schedule_id, created_at);
CREATE INDEX IF NOT EXISTS cron_runs_org_idx ON cron_runs (org_id, created_at);
CREATE INDEX IF NOT EXISTS cron_runs_node_task_idx ON cron_runs (node_task_id);

-- Quotas (docs/QUOTAS.md): org-wide schedule count and runs per rolling day.
ALTER TABLE org_quotas ADD COLUMN cron_schedules INTEGER DEFAULT -1;
ALTER TABLE org_quotas ADD COLUMN cron_runs_per_day INTEGER DEFAULT -1;
ALTER TABLE project_quotas ADD COLUMN cron_schedules INTEGER;
ALTER TABLE project_quotas ADD COLUMN cron_runs_per_day INTEGER;

-- Node tasks queued by cron (D288) count against their own budget, so a busy schedule never locks
-- people out of the dashboard's queue and function tools. NULL is an interactive task.
ALTER TABLE node_tasks ADD COLUMN origin TEXT;
