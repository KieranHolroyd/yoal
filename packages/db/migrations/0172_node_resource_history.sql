-- Server resource history (D518). Additive only.
--
-- One row per node per bucket, built from heartbeat `stats` (every ~10 s). `resolution` is `m`
-- (one-minute buckets, kept 48 h) or `h` (one-hour buckets, kept 90 days); `at` is the bucket
-- start in ms. CPU, memory and load are averaged (sum / samples) with the peak kept beside them;
-- disk is the last value seen in the bucket. No CHECKs on purpose (the lesson of 0028).
CREATE TABLE IF NOT EXISTS node_resource_history (
  node_id TEXT NOT NULL,
  resolution TEXT NOT NULL,
  at INTEGER NOT NULL,
  samples INTEGER NOT NULL DEFAULT 0,
  cpu_sum REAL NOT NULL DEFAULT 0,
  cpu_max REAL,
  memory_sum REAL NOT NULL DEFAULT 0,
  memory_max INTEGER,
  memory_total_bytes INTEGER,
  load_sum REAL NOT NULL DEFAULT 0,
  load_max REAL,
  disk_used_bytes INTEGER,
  disk_total_bytes INTEGER,
  PRIMARY KEY (node_id, resolution, at)
);
CREATE INDEX IF NOT EXISTS node_resource_history_at ON node_resource_history (resolution, at);
