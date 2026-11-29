-- Multiple organisations (docs/ORGANISATIONS.md §3, O3/O4). Additive only.
--
-- `org_state`: Yoal's lifecycle for a Better Auth `organization` row. A missing row means the org is
-- `active`, so orgs made before 0148 need no backfill. `deleting` orgs are purged once `purge_at`
-- passes; `suspended` and `deleting` orgs are both refused (O10). A purge keeps the row as a
-- `purged` tombstone with the old slug, which stays reserved: the registry namespace is the slug,
-- so a new org must never inherit images stored under it (O9, O14).
CREATE TABLE IF NOT EXISTS org_state (
  org_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','deleting','purged')),
  name TEXT,
  slug TEXT,
  created_by TEXT,
  created_via TEXT,
  suspended_at INTEGER,
  suspended_by TEXT,
  suspended_reason TEXT,
  delete_requested_at INTEGER,
  delete_requested_by TEXT,
  purge_at INTEGER,
  -- Set when the purge has started tearing down node-backed resources; it finishes once they are gone.
  purge_started_at INTEGER,
  purged_at INTEGER,
  -- What the purge is waiting for and any step that failed, for the platform Organisations page.
  purge_report_json TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS org_state_purge_idx ON org_state (status, purge_at);
CREATE INDEX IF NOT EXISTS org_state_slug_idx ON org_state (slug);

-- `mcp_grant_orgs`: the org an MCP consent was given for, per user and OAuth client. A token
-- resolves in that org and never moves when its user joins another one (O3).
CREATE TABLE IF NOT EXISTS mcp_grant_orgs (
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, client_id)
);
