-- Maintenance cleanup, revocation, join-settlement, GC and quota hot-path indexes (D510, D511).
CREATE INDEX IF NOT EXISTS deployments_deleted_idx ON deployments (deleted_at);
CREATE INDEX IF NOT EXISTS deployments_release_idx ON deployments (release_id);
CREATE INDEX IF NOT EXISTS deployments_config_snapshot_idx ON deployments (config_snapshot_id);
CREATE INDEX IF NOT EXISTS config_snapshots_created_idx ON config_snapshots (created_at);
CREATE INDEX IF NOT EXISTS share_redemptions_expires_idx ON share_redemptions (expires_at);
CREATE INDEX IF NOT EXISTS share_links_revoked_idx ON share_links (revoked_at);
CREATE INDEX IF NOT EXISTS node_join_tokens_used_by_node_idx ON node_join_tokens (used_by_node_id);
CREATE INDEX IF NOT EXISTS job_runs_org_created_idx ON job_runs (org_id, created_at);
CREATE INDEX IF NOT EXISTS pipeline_triggers_org_created_idx ON pipeline_triggers (org_id, created_at);
CREATE INDEX IF NOT EXISTS event_deliveries_created_idx ON event_deliveries (created_at);
CREATE INDEX IF NOT EXISTS server_error_issues_last_seen_idx ON server_error_issues (last_seen_at);
CREATE INDEX IF NOT EXISTS check_daily_day_idx ON check_daily (day);
CREATE INDEX IF NOT EXISTS access_requests_status_created_idx ON access_requests (status, created_at);
