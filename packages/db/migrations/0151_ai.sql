-- AI inference models, managed model servers, private attachments and node weight cache (docs/AI.md N1).
-- Extensible enum columns deliberately omit CHECK constraints so new engines/tasks never need a rebuild.

CREATE TABLE IF NOT EXISTS ai_models (
  id TEXT PRIMARY KEY,
  catalogue_id TEXT,
  scope TEXT NOT NULL,
  org_id TEXT,
  name TEXT NOT NULL,
  tasks_json TEXT NOT NULL,
  engine TEXT NOT NULL,
  source_json TEXT NOT NULL,
  format TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  manifest_hash TEXT NOT NULL,
  profile_json TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '{}',
  licence_json TEXT NOT NULL,
  task_manifest_json TEXT,
  trust_remote_code INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ready',
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_models_platform_name_idx
  ON ai_models (name) WHERE scope = 'platform';
CREATE UNIQUE INDEX IF NOT EXISTS ai_models_org_name_idx
  ON ai_models (org_id, name) WHERE scope = 'org';
CREATE UNIQUE INDEX IF NOT EXISTS ai_models_catalogue_idx
  ON ai_models (catalogue_id) WHERE catalogue_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ai_models_org_idx ON ai_models (org_id);

CREATE TABLE IF NOT EXISTS ai_servers (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL DEFAULT 'dedicated',
  org_id TEXT,
  project_id TEXT,
  name TEXT NOT NULL,
  model_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  node_id TEXT,
  host_port INTEGER,
  memory_mb INTEGER NOT NULL,
  cpus REAL NOT NULL DEFAULT 2,
  device_json TEXT NOT NULL,
  copies INTEGER NOT NULL DEFAULT 1,
  idle_json TEXT NOT NULL,
  limits_json TEXT NOT NULL,
  direct_json TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '{}',
  restart_generation INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending',
  status_reason TEXT,
  deleted_at INTEGER,
  purge_at INTEGER,
  purge_requested_at INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_servers_org_name_idx
  ON ai_servers (org_id, name) WHERE deleted_at IS NULL AND org_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ai_servers_shared_name_idx
  ON ai_servers (name) WHERE deleted_at IS NULL AND scope = 'shared';
CREATE UNIQUE INDEX IF NOT EXISTS ai_servers_node_port_idx
  ON ai_servers (node_id, host_port) WHERE deleted_at IS NULL AND node_id IS NOT NULL AND host_port IS NOT NULL;
CREATE INDEX IF NOT EXISTS ai_servers_node_idx ON ai_servers (node_id);
CREATE INDEX IF NOT EXISTS ai_servers_deleted_idx ON ai_servers (deleted_at);

CREATE TABLE IF NOT EXISTS ai_server_attachments (
  id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  env_prefix TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_server_attachments_server_project_idx
  ON ai_server_attachments (server_id, project_id);
CREATE UNIQUE INDEX IF NOT EXISTS ai_server_attachments_project_prefix_idx
  ON ai_server_attachments (project_id, env_prefix);
CREATE INDEX IF NOT EXISTS ai_server_attachments_project_idx
  ON ai_server_attachments (project_id);

CREATE TABLE IF NOT EXISTS ai_node_model_cache (
  node_id TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (node_id, manifest_hash)
);

CREATE INDEX IF NOT EXISTS ai_node_model_cache_hash_idx
  ON ai_node_model_cache (manifest_hash);
