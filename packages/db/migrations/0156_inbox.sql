-- The notification centre (docs/NOTIFICATIONS.md, D307–D314). Additive only.
--
-- `activities`: the uniform mirror of every piece of long-running work. The owning service keeps
-- its own domain tables (operations, flow_runs, builds, …) and upserts this row at each
-- transition, keyed by (source, source_id), so a retry of the same transition is harmless.
-- `org_id` is NULL for platform work. `visibility` picks who may read it: `org` (members of the
-- org), `platform` (platform admins) or `private` (the actor only). Status, source and visibility
-- keep CHECKs out on purpose (the lesson of 0028): contracts validate them.
CREATE TABLE IF NOT EXISTS activities (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  visibility TEXT NOT NULL DEFAULT 'org',
  message TEXT,
  progress_done INTEGER,
  progress_total INTEGER,
  progress_failed INTEGER,
  steps_json TEXT,
  subject_kind TEXT,
  subject_id TEXT,
  subject_label TEXT,
  actor_type TEXT NOT NULL DEFAULT 'system',
  actor_id TEXT,
  actor_name TEXT,
  href TEXT,
  cancellable INTEGER NOT NULL DEFAULT 0,
  has_log INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  notify TEXT NOT NULL DEFAULT 'default',
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  -- Whether the finish notification went out (so a restart never sends it twice).
  notified_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS activities_source_idx ON activities (source, source_id);
CREATE INDEX IF NOT EXISTS activities_org_updated_idx ON activities (org_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS activities_active_idx ON activities (finished_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS activities_subject_idx ON activities (subject_kind, subject_id, updated_at DESC);

-- Who hears when an activity finishes. The actor is added on start unless their preferences say
-- otherwise; anyone who can read the activity can follow it ("Notify me when done").
CREATE TABLE IF NOT EXISTS activity_followers (
  activity_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (activity_id, user_id)
);
CREATE INDEX IF NOT EXISTS activity_followers_user_idx ON activity_followers (user_id);

-- `notifications`: one row per message, addressed to an audience rather than fanned out per
-- person. `audience_type` is `user` (audience_id = user id), `org` (audience_id = org id,
-- `audience_permission` optional) or `platform` (`audience_permission` = an optional platform
-- capability). Repeats with the same group key and audience inside the group window bump `count`
-- and `updated_at` instead of inserting (the receipts of people who had read it are cleared).
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  title TEXT NOT NULL,
  body TEXT,
  org_id TEXT,
  audience_type TEXT NOT NULL,
  audience_id TEXT,
  audience_permission TEXT,
  href TEXT,
  actions_json TEXT,
  subject_kind TEXT,
  subject_id TEXT,
  subject_label TEXT,
  activity_id TEXT,
  group_key TEXT,
  actor_user_id TEXT,
  notify_actor INTEGER NOT NULL DEFAULT 0,
  count INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_audience_idx ON notifications (audience_type, audience_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS notifications_group_idx ON notifications (group_key, audience_type, audience_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS notifications_updated_idx ON notifications (updated_at DESC);

-- A person's state for one notification. No row means unread and in the inbox. Notices dismissed
-- until their condition changes use `notice:<id>` as the notification id and the notice's
-- version in `notice_version`.
CREATE TABLE IF NOT EXISTS notification_receipts (
  notification_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  read_at INTEGER,
  archived_at INTEGER,
  snoozed_until INTEGER,
  notice_version TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (notification_id, user_id)
);
CREATE INDEX IF NOT EXISTS notification_receipts_user_idx ON notification_receipts (user_id, updated_at DESC);

-- A person's channel choices per topic, quiet hours and desktop setting (one JSON document,
-- validated by `notificationPreferencesSchema`).
CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id TEXT PRIMARY KEY,
  preferences_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
