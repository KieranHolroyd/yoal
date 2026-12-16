-- Deploy runtime UX (D380–D386). Additive only.
--
-- Per-environment variable overrides (D384). `environments.env_overrides_json` holds a named
-- environment's overrides; `projects.preview_env_overrides_json` the overrides every preview
-- (a deployment created without moving an environment pointer) gets. NULL means "no overrides":
-- the environment inherits the project's base variables. `deployments.env_scope` records which
-- scope's overrides a deployment was created with (`production`, `preview` or an environment
-- slug); NULL on older rows reads as the base.
ALTER TABLE environments ADD COLUMN env_overrides_json TEXT;
ALTER TABLE projects ADD COLUMN preview_env_overrides_json TEXT;
ALTER TABLE deployments ADD COLUMN env_scope TEXT;

-- Deploy hooks (D383): `POST /api/hooks/deploy/<token>` builds or redeploys one project. Only the
-- sha256 of the token is stored; `token_hint` is its last four characters, for the list. A
-- rotation replaces the hash in place; a revoked hook keeps its row for the audit trail.
CREATE TABLE IF NOT EXISTS deploy_hooks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  ref TEXT,
  token_hash TEXT NOT NULL,
  token_hint TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  rotated_at INTEGER,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS deploy_hooks_token_idx ON deploy_hooks (token_hash);
CREATE INDEX IF NOT EXISTS deploy_hooks_project_idx ON deploy_hooks (project_id);
