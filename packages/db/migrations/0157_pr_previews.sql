-- Pull request preview environments (docs/GITHUB.md §8, docs/FORGES.md §8, D400–D409). Additive only.
--
-- `preview_settings`: one row per project that has touched "Preview pull requests". No row means
-- previews are off. `watch_paths_json` is a JSON array of path globs (the pipeline `paths` syntax).
CREATE TABLE IF NOT EXISTS preview_settings (
  project_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  watch_paths_json TEXT NOT NULL DEFAULT '[]',
  allow_bots INTEGER NOT NULL DEFAULT 0,
  allow_forks INTEGER NOT NULL DEFAULT 0,
  branch_databases INTEGER NOT NULL DEFAULT 0,
  max_branch_databases INTEGER NOT NULL DEFAULT 3,
  idle_stop_seconds INTEGER NOT NULL DEFAULT 900,
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS preview_settings_org_idx ON preview_settings (org_id);

-- One row per pull request (or merge request) a project has previewed. `project_id` is the parent
-- project; `preview_project_id` is the hidden preview app for process and container projects (D401).
-- `comment_id` and `forge_deployment_id` are the forge's own ids, kept so one comment is edited in
-- place and the deployment is marked inactive on close. `database_ids_json` lists branch databases.
-- State has no CHECK on purpose (the lesson of 0028): contracts validate it.
CREATE TABLE IF NOT EXISTS pull_request_previews (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  repo_url TEXT NOT NULL,
  full_name TEXT,
  number INTEGER NOT NULL,
  title TEXT,
  pull_request_url TEXT,
  head_ref TEXT,
  base_ref TEXT,
  head_sha TEXT NOT NULL,
  author TEXT,
  trusted INTEGER NOT NULL DEFAULT 0,
  strategy TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  message TEXT,
  environment_id TEXT,
  preview_project_id TEXT,
  database_ids_json TEXT NOT NULL DEFAULT '[]',
  build_id TEXT,
  deployment_id TEXT,
  preview_url TEXT,
  comment_id TEXT,
  forge_deployment_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS pull_request_previews_number_idx ON pull_request_previews (project_id, number);
CREATE INDEX IF NOT EXISTS pull_request_previews_org_idx ON pull_request_previews (org_id, state);
CREATE INDEX IF NOT EXISTS pull_request_previews_app_idx ON pull_request_previews (preview_project_id);

-- A build started for a preview deploys into it (its environment or preview app) instead of
-- production, and reports through the preview's comment and status.
ALTER TABLE builds ADD COLUMN preview_id TEXT;
