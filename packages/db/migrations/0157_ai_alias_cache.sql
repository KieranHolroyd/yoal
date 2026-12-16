-- Opt-in exact-match response cache per AI alias and cache-hit counter on hourly usage (docs/AI.md §7.4.2, D506).

ALTER TABLE ai_aliases ADD COLUMN cache_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_aliases ADD COLUMN cache_ttl_seconds INTEGER NOT NULL DEFAULT 300;
ALTER TABLE ai_usage_hourly ADD COLUMN cache_hits INTEGER NOT NULL DEFAULT 0;
