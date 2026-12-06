-- Phase N4: AI moderation/logging policies (`aip_`, AI17), async batch jobs (`aij_`, AI23),
-- and storage-event AI upload rules & runs (`aiur_`, AI24).

CREATE TABLE IF NOT EXISTS ai_policies (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	name TEXT NOT NULL,
	scope TEXT NOT NULL CHECK (scope IN ('org', 'project', 'key')),
	target_id TEXT,
	moderation_json TEXT NOT NULL DEFAULT '{"input":"off","output":"off","model":"yoal/nsfw","threshold":0.7}',
	logging TEXT NOT NULL DEFAULT 'off' CHECK (logging IN ('off', 'metadata', 'full')),
	max_request_bytes INTEGER NOT NULL DEFAULT 20971520,
	max_images INTEGER NOT NULL DEFAULT 10,
	max_pdf_pages INTEGER NOT NULL DEFAULT 50,
	created_by TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ai_policies_org_scope_idx ON ai_policies (org_id, scope, target_id);

CREATE TABLE IF NOT EXISTS ai_jobs (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	project_id TEXT,
	task TEXT NOT NULL CHECK (task IN ('moderate', 'read', 'detect', 'transcribe')),
	model TEXT NOT NULL,
	inputs_json TEXT NOT NULL,
	options_json TEXT NOT NULL DEFAULT '{}',
	output_prefix TEXT,
	status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
	total_items INTEGER NOT NULL DEFAULT 0,
	completed_items INTEGER NOT NULL DEFAULT 0,
	failed_items INTEGER NOT NULL DEFAULT 0,
	results_jsonl TEXT,
	error TEXT,
	created_by TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	started_at INTEGER,
	finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS ai_jobs_org_created_idx ON ai_jobs (org_id, created_at);
CREATE INDEX IF NOT EXISTS ai_jobs_status_idx ON ai_jobs (status, created_at);

CREATE TABLE IF NOT EXISTS ai_upload_rules (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	name TEXT NOT NULL,
	storage_id TEXT NOT NULL,
	storage_name TEXT NOT NULL,
	bucket TEXT NOT NULL,
	prefix TEXT,
	suffix TEXT,
	action TEXT NOT NULL CHECK (action IN ('moderate', 'read', 'detect')),
	model TEXT NOT NULL,
	write_sidecar INTEGER NOT NULL DEFAULT 1,
	write_tags INTEGER NOT NULL DEFAULT 1,
	quarantine_prefix TEXT,
	approve_prefix TEXT,
	threshold REAL NOT NULL DEFAULT 0.7,
	enabled INTEGER NOT NULL DEFAULT 1,
	created_by TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_upload_rules_org_name_idx ON ai_upload_rules (org_id, name);
CREATE INDEX IF NOT EXISTS ai_upload_rules_storage_idx ON ai_upload_rules (storage_id, bucket);

CREATE TABLE IF NOT EXISTS ai_upload_runs (
	id TEXT PRIMARY KEY,
	rule_id TEXT NOT NULL,
	org_id TEXT NOT NULL,
	bucket TEXT NOT NULL,
	object_key TEXT NOT NULL,
	etag TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'completed', 'failed')),
	flagged INTEGER,
	sidecar_key TEXT,
	moved_to_key TEXT,
	result_json TEXT,
	error TEXT,
	created_at INTEGER NOT NULL,
	finished_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_upload_runs_dedupe_idx ON ai_upload_runs (rule_id, object_key, etag);
CREATE INDEX IF NOT EXISTS ai_upload_runs_org_idx ON ai_upload_runs (org_id, created_at);
