-- Safe fleet operations (D450–D455): node taints and maintenance mode, labels and taints carried
-- by a join token, a hold on fleet rollouts, the one-click platform rollback and the HA
-- post-apply smoke test. Every column is nullable and every table is new, so an older release
-- run against this database (a rollback with --keep-db) ignores them.

ALTER TABLE nodes ADD COLUMN taints_json TEXT;
ALTER TABLE nodes ADD COLUMN maintenance_reason TEXT;
ALTER TABLE nodes ADD COLUMN maintenance_since INTEGER;
ALTER TABLE nodes ADD COLUMN maintenance_until INTEGER;
ALTER TABLE nodes ADD COLUMN maintenance_by TEXT;

ALTER TABLE node_join_tokens ADD COLUMN labels_json TEXT;
ALTER TABLE node_join_tokens ADD COLUMN taints_json TEXT;

-- Set by a platform rollback (or an operator): the rollout finishes the wave in flight, then pauses.
ALTER TABLE node_rollouts ADD COLUMN hold_reason TEXT;

CREATE TABLE IF NOT EXISTS platform_rollbacks (
  id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  from_version TEXT NOT NULL,
  to_version TEXT NOT NULL,
  database_mode TEXT NOT NULL DEFAULT 'keep' CHECK (database_mode IN ('keep','restore')),
  state TEXT NOT NULL DEFAULT 'requested' CHECK (state IN ('requested','started','failed','done','superseded')),
  error TEXT,
  paused_rollout_id TEXT,
  requested_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_rollbacks_state_idx ON platform_rollbacks (state, created_at);

CREATE TABLE IF NOT EXISTS ha_verifications (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('flags','profile')),
  state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running','passed','failed','reverted')),
  -- The desired-state version every online node must report applying (the reconcile check).
  baseline_state_version INTEGER NOT NULL,
  -- What a revert writes back: settings for `profile`, YOAL_FEATURE_* set/unset for `flags`.
  revert_json TEXT NOT NULL,
  checks_json TEXT,
  started_by TEXT,
  started_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  finished_at INTEGER,
  reverted_by TEXT
);
CREATE INDEX IF NOT EXISTS ha_verifications_started_idx ON ha_verifications (started_at);
