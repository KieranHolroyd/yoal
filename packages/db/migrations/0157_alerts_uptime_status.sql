-- Outside-in monitoring and alert routing (docs/ALERTS.md §8–§12, D420–D428). Additive only.
--
-- `alert_silences.recurrence_json`: a recurring maintenance window (D420) as
-- `{ schedule, durationMinutes, timeZone }`. `starts_at`/`ends_at` then bound the whole series;
-- occurrences are computed from the schedule each evaluation.
ALTER TABLE alert_silences ADD COLUMN recurrence_json TEXT;

-- Per-org notification channels (D422). `config_sealed` is the channel's JSON config sealed with the
-- org's data key (`SecretService.seal`); `target` is a masked destination for display only.
CREATE TABLE IF NOT EXISTS alert_channels (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	name TEXT NOT NULL,
	kind TEXT NOT NULL,
	config_sealed TEXT NOT NULL,
	target TEXT NOT NULL DEFAULT '',
	enabled INTEGER NOT NULL DEFAULT 1,
	last_used_at INTEGER,
	last_result TEXT,
	created_by TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS alert_channels_org ON alert_channels (org_id, name);

-- Uptime check results (D423): one row per probe and location, kept 14 days, plus a daily rollup
-- per location kept 400 days for uptime percentages and the status page's 90-day bars.
CREATE TABLE IF NOT EXISTS check_results (
	rule_id TEXT NOT NULL,
	location TEXT NOT NULL,
	at INTEGER NOT NULL,
	ok INTEGER NOT NULL,
	status INTEGER,
	latency_ms INTEGER,
	error TEXT,
	PRIMARY KEY (rule_id, location, at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS check_results_at ON check_results (at);

CREATE TABLE IF NOT EXISTS check_daily (
	rule_id TEXT NOT NULL,
	location TEXT NOT NULL,
	day TEXT NOT NULL,
	total INTEGER NOT NULL DEFAULT 0,
	up INTEGER NOT NULL DEFAULT 0,
	latency_sum INTEGER NOT NULL DEFAULT 0,
	latency_n INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (rule_id, location, day)
) WITHOUT ROWID;

-- Recommended alerts (D421): a person's answer per project (`enabled` or `dismissed`). No row and a
-- production deployment means the offer is shown; rules are only ever created on request.
CREATE TABLE IF NOT EXISTS alert_recommendations (
	org_id TEXT NOT NULL,
	project_id TEXT NOT NULL,
	state TEXT NOT NULL,
	decided_by TEXT,
	decided_at INTEGER NOT NULL,
	PRIMARY KEY (org_id, project_id)
);

-- Status pages (D425): what to show; the page itself is a static release of `project_id`, a static
-- project the service creates. `published_hash` is the rendered content's hash, so a sweep that
-- renders the same page publishes nothing.
CREATE TABLE IF NOT EXISTS status_pages (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	slug TEXT NOT NULL,
	title TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	visibility TEXT NOT NULL DEFAULT 'public',
	components_json TEXT NOT NULL DEFAULT '[]',
	project_id TEXT,
	published_hash TEXT,
	published_at INTEGER,
	publish_error TEXT,
	created_by TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS status_pages_org_slug ON status_pages (org_id, slug);
