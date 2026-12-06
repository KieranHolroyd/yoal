-- Phase N3: AI BYOK provider connections (`aipc_`, AI30) and routing aliases (`aia_`, AI14).

CREATE TABLE IF NOT EXISTS ai_providers (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	name TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('openai-compatible', 'anthropic')),
	base_url TEXT NOT NULL,
	api_key_sealed TEXT NOT NULL,
	models_json TEXT NOT NULL DEFAULT '[]',
	headers_json TEXT NOT NULL DEFAULT '{}',
	enabled INTEGER NOT NULL DEFAULT 1,
	created_by TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_providers_org_name_idx ON ai_providers (org_id, name);
CREATE INDEX IF NOT EXISTS ai_providers_org_idx ON ai_providers (org_id);

CREATE TABLE IF NOT EXISTS ai_aliases (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	name TEXT NOT NULL,
	targets_json TEXT NOT NULL DEFAULT '[]',
	fallback_on_json TEXT NOT NULL DEFAULT '["unavailable","overloaded","timeout","rate_limited"]',
	timeout_ms INTEGER,
	created_by TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_aliases_org_name_idx ON ai_aliases (org_id, name);
CREATE INDEX IF NOT EXISTS ai_aliases_org_idx ON ai_aliases (org_id);
