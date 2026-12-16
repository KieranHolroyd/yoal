-- Data services (D410–D419). Additive only.

-- Studio saved queries (D412): one row per person, database and name. The input is the person's
-- own text, readable only by them; history stays in the browser.
CREATE TABLE IF NOT EXISTS studio_saved_queries (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  input TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS studio_saved_queries_name_idx ON studio_saved_queries (database_id, user_id, name);

-- Scheduled backup verification (D414). `verify_interval_days` 0 turns it off. While a run is in
-- flight the source names its scratch copy (`verify_scratch_id`), and the scratch names its source
-- (`verify_source_id`) so it never takes backups of its own and is purged when the run ends.
ALTER TABLE databases ADD COLUMN verify_interval_days INTEGER NOT NULL DEFAULT 7;
ALTER TABLE databases ADD COLUMN next_verify_at INTEGER;
ALTER TABLE databases ADD COLUMN verify_scratch_id TEXT;
ALTER TABLE databases ADD COLUMN verify_backup_id TEXT;
ALTER TABLE databases ADD COLUMN verify_started_at INTEGER;
ALTER TABLE databases ADD COLUMN last_verify_at INTEGER;
ALTER TABLE databases ADD COLUMN last_verify_status TEXT;
ALTER TABLE databases ADD COLUMN last_verify_error TEXT;
ALTER TABLE databases ADD COLUMN verify_source_id TEXT;
CREATE INDEX IF NOT EXISTS databases_next_verify_idx ON databases (next_verify_at);

-- Per-stream broker backlog alerts (D416): fire when pending + ack-pending stays above
-- `threshold` for `for_minutes`, evaluated on each stream snapshot the node reports.
CREATE TABLE IF NOT EXISTS broker_backlog_alerts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  broker_id TEXT NOT NULL,
  stream TEXT NOT NULL,
  threshold INTEGER NOT NULL,
  for_minutes INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  breach_since INTEGER,
  firing_since INTEGER,
  last_value INTEGER,
  last_evaluated_at INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS broker_backlog_alerts_stream_idx ON broker_backlog_alerts (broker_id, stream);

-- Staged DMARC ramp (D418): NULL is off; 0..3 index the stages in `dmarcRampStages`.
ALTER TABLE email_domains ADD COLUMN dmarc_ramp_stage INTEGER;
ALTER TABLE email_domains ADD COLUMN dmarc_ramp_stage_at INTEGER;
ALTER TABLE email_domains ADD COLUMN dmarc_ramp_days INTEGER NOT NULL DEFAULT 7;
