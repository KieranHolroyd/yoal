-- Dashboard snapshots (D433, docs/LOGS.md §9.2 and ALERTS.md): frozen panel data behind an
-- expiring, revocable, token-protected link. Additive only.
--
-- `token_hash` is the SHA-256 of the link's token (the token itself is never stored).
-- `data_json` is a DashboardSnapshotView (contracts) without timestamps: the panels as they were
-- and their query results, capped at 4 MiB. Rows are deleted 7 days after they expire or are revoked.
CREATE TABLE IF NOT EXISTS observability_dashboard_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  org_id TEXT NOT NULL,
  dashboard_id TEXT NOT NULL,
  title TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  data_json TEXT NOT NULL,
  panel_count INTEGER NOT NULL DEFAULT 0,
  range_from INTEGER NOT NULL,
  range_to INTEGER NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_by TEXT,
  views INTEGER NOT NULL DEFAULT 0,
  last_viewed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS observability_dashboard_snapshots_token_idx ON observability_dashboard_snapshots (token_hash);
CREATE INDEX IF NOT EXISTS observability_dashboard_snapshots_dashboard_idx ON observability_dashboard_snapshots (org_id, dashboard_id, created_at);
CREATE INDEX IF NOT EXISTS observability_dashboard_snapshots_expiry_idx ON observability_dashboard_snapshots (expires_at);
