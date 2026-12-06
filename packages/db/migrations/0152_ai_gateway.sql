-- AI Gateway keys, limits, hourly usage ledger, project gateway attachments and shared model overrides (docs/AI.md N2).

CREATE TABLE IF NOT EXISTS ai_key_limits (
  key_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT,
  models_json TEXT NOT NULL DEFAULT '["*"]',
  rpm INTEGER NOT NULL DEFAULT 60,
  tpm INTEGER NOT NULL DEFAULT 100000,
  max_concurrency INTEGER NOT NULL DEFAULT 10,
  daily_token_budget INTEGER,
  monthly_token_budget INTEGER,
  daily_request_budget INTEGER,
  max_request_bytes INTEGER NOT NULL DEFAULT 20971520,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ai_key_limits_org_idx ON ai_key_limits (org_id);
CREATE INDEX IF NOT EXISTS ai_key_limits_project_idx ON ai_key_limits (project_id);

CREATE TABLE IF NOT EXISTS ai_project_attachments (
  project_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  key_sealed TEXT NOT NULL,
  inject_openai_env INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ai_project_attachments_org_idx ON ai_project_attachments (org_id);

CREATE TABLE IF NOT EXISTS ai_usage_hourly (
  hour INTEGER NOT NULL,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  key_id TEXT NOT NULL DEFAULT '',
  route TEXT NOT NULL,
  task TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  images INTEGER NOT NULL DEFAULT 0,
  pages INTEGER NOT NULL DEFAULT 0,
  audio_seconds REAL NOT NULL DEFAULT 0,
  latency_ms_sum REAL NOT NULL DEFAULT 0,
  ttft_ms_sum REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (hour, org_id, project_id, key_id, route, task)
);

CREATE INDEX IF NOT EXISTS ai_usage_hourly_org_hour_idx ON ai_usage_hourly (org_id, hour);
CREATE INDEX IF NOT EXISTS ai_usage_hourly_key_hour_idx ON ai_usage_hourly (key_id, hour);

CREATE TABLE IF NOT EXISTS ai_shared_org_settings (
  server_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, org_id)
);

-- Track last active timestamp on ai_servers so the N2 idle reaper knows when to stop idle servers.
ALTER TABLE ai_servers ADD COLUMN last_active_at INTEGER;
