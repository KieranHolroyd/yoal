-- Release object-key GC, app-error retention, revocation partial indexes and sorted list/log hot-path indexes (D514).
CREATE INDEX IF NOT EXISTS releases_object_key_idx ON releases (object_key);
CREATE INDEX IF NOT EXISTS app_error_issues_last_seen_idx ON app_error_issues (last_seen_at);
CREATE INDEX IF NOT EXISTS share_redemptions_revoked_expires_idx ON share_redemptions (expires_at) WHERE revoked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS share_links_revoked_active_idx ON share_links (revoked_at) WHERE revoked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS log_records_org_ts_idx ON log_records (org_id, ts DESC, seq DESC);
CREATE INDEX IF NOT EXISTS audit_org_created_idx ON audit_log (org_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS deployments_project_created_idx ON deployments (project_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS builds_project_created_idx ON builds (project_id, created_at DESC, id DESC);
