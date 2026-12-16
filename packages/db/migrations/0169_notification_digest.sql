-- Held quiet-hours email and the daily digest (docs/NOTIFICATIONS.md §3.5, D437).
-- One row per person and notification waiting to go out by email: `quiet` rows go when the
-- person's quiet hours end, `digest` rows in their next daily digest.
CREATE TABLE IF NOT EXISTS notification_digest_queue (
  user_id TEXT NOT NULL,
  notification_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, notification_id)
);
CREATE INDEX IF NOT EXISTS notification_digest_queue_created_idx ON notification_digest_queue (created_at);

-- The local date of each person's last digest, so it goes at most once a day.
CREATE TABLE IF NOT EXISTS notification_digest_state (
  user_id TEXT PRIMARY KEY,
  last_date TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);
