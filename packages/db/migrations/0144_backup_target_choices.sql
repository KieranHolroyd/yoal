-- Configurable backup locations for every service (D255, docs/BACKUPS.md). Additive only.
--
-- Before this migration every backup went to the org's OLDEST target (else the platform's oldest,
-- else the platform object store), app-volume snapshots could name a target per snapshot, and PITR
-- used the one repository in yoal.env. Now a target is chosen per service and per resource:
--
--   explicit request → the resource's own target → the org's default for that service → the org's
--   default for every service → the org's oldest target → the same three at platform level →
--   the platform object store.
--
-- `backup_target_defaults`: one row per (scope, service). `org_id` NULL is the platform default,
-- set by a platform admin. `service` is 'all' or one service kind; there is no CHECK so a new kind
-- needs no table rebuild (0028), the service validates it. With no rows, resolution is exactly what
-- it was (the oldest-target rule stays as the last org/platform step).
CREATE TABLE IF NOT EXISTS backup_target_defaults (
  org_id TEXT,
  service TEXT NOT NULL,
  target_id TEXT NOT NULL,
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS backup_target_defaults_org_idx
  ON backup_target_defaults (org_id, service) WHERE org_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS backup_target_defaults_platform_idx
  ON backup_target_defaults (service) WHERE org_id IS NULL;
CREATE INDEX IF NOT EXISTS backup_target_defaults_target_idx ON backup_target_defaults (target_id);

-- Per-resource choice. NULL follows the defaults above. Existing backups never move: each backup row
-- keeps recording the target it was written to (0053).
ALTER TABLE databases ADD COLUMN backup_target_id TEXT;
ALTER TABLE app_volumes ADD COLUMN backup_target_id TEXT;
ALTER TABLE k8s_clusters ADD COLUMN backup_target_id TEXT;

-- The target a database's pgBackRest repository lives on, recorded when PITR is turned on (a stanza
-- cannot change repository while it is in use). NULL is the yoal.env repository, as before.
ALTER TABLE database_pitr ADD COLUMN target_id TEXT;
ALTER TABLE database_pitr ADD COLUMN target_name TEXT;
