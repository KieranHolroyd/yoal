-- App error issue assignee (D434, docs/APP-ERRORS.md §7). Additive only.
--
-- `assignee_id` is a Better Auth user id (an org member); null when nobody is assigned.
-- `assigned_at` is when it was last set. Deleting the user leaves the id; the list shows it as unknown.
ALTER TABLE app_error_issues ADD COLUMN assignee_id TEXT;
ALTER TABLE app_error_issues ADD COLUMN assigned_at INTEGER;
CREATE INDEX IF NOT EXISTS app_error_issues_assignee_idx ON app_error_issues (assignee_id, status);
