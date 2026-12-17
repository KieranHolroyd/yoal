-- Index tuning (perf db-indexes, O038/O170/O074/O082/O122/O217/O237 and extra IDX on email_recipients).
-- Drops single-column indexes whose leading column is already served by a wider index, and adds the
-- org/created and status/created indexes that real queries filter and order on. Additive or
-- index-only: no row data changes.

-- Leftmost-prefix duplicates (the wider index on the same table starts with the same column).
DROP INDEX IF EXISTS audit_org_idx;            -- covered by audit_org_created_idx (org_id, created_at, id) from 0171
DROP INDEX IF EXISTS deployments_project_idx;  -- covered by deployments_project_created_idx from 0171
DROP INDEX IF EXISTS builds_project_idx;       -- covered by builds_project_created_idx from 0171
DROP INDEX IF EXISTS storage_instances_node_idx; -- covered by storage_instances_node_port_idx (node_id, host_port)
DROP INDEX IF EXISTS brokers_node_idx;         -- covered by brokers_node_port_idx (node_id, host_port)
DROP INDEX IF EXISTS k8s_clusters_node_idx;    -- covered by k8s_clusters_node_api_port_idx (node_id, api_port)
DROP INDEX IF EXISTS sso_providers_org_idx;    -- covered by sso_providers_org_issuer_idx (org_id, issuer)
DROP INDEX IF EXISTS storage_keys_storage_idx; -- covered by storage_keys_name_idx (storage_id, name)

-- Nothing filters log_records by org_id and seq together: the unified reads AND org_id into a
-- (scope_kind, scope_id) arm and walk the seq rowid, and org listings use log_records_org_ts_idx.
-- Dropping it removes a per-line write from the highest-volume ingest path.
DROP INDEX IF EXISTS log_records_org_seq_idx;

-- recentRuns (pipelines.ts): WHERE org_id = ? ORDER BY created_at DESC LIMIT n.
CREATE INDEX IF NOT EXISTS pipeline_runs_org_created_idx ON pipeline_runs (org_id, created_at);

-- listReviews: WHERE org_id = ? ORDER BY created_at, id.
CREATE INDEX IF NOT EXISTS access_review_items_org_idx ON access_review_items (org_id, created_at, id);

-- #appliedSince (failover-service.ts): kind IN (...) AND applied_at >= ? on every controller tick.
CREATE INDEX IF NOT EXISTS failover_events_kind_applied_idx ON failover_events (kind, applied_at);

-- expireProfiles (disks.ts): status IN (queued, running) AND created_at < ? AND finished_at IS NULL.
CREATE INDEX IF NOT EXISTS volume_profiles_status_created_idx ON volume_profiles (status, created_at);

-- Recipient filter in email.ts listMessages: org_id = ? AND lower(address) = ?.
CREATE INDEX IF NOT EXISTS email_recipients_org_lower_address_idx ON email_recipients (org_id, lower(address));
