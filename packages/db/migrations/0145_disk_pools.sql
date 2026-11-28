-- Disk pools (docs/POOLFS.md §7, D268). Additive only; nothing reads these while the opt-in
-- `DISK_POOLS` flag is off. Roles, modes, networks and states have no CHECK, so a new value needs
-- no table rebuild (0028); `PoolService` validates them.
--
-- A pool joins disks on one or more nodes into one `yoal-pool` filesystem. `disk_pool_members` is
-- each node's part (the primary, replicas, a witness); `disk_pool_branches` the disks, each in at
-- most one pool; `disk_pool_benches` the speed tests. `disk_id` is the disk row the mounted pool is
-- registered as on its primary node, so it can be a storage target like any other disk.
CREATE TABLE IF NOT EXISTS disk_pools (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'fast',
  state TEXT NOT NULL DEFAULT 'pending',
  message TEXT,
  version TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  tiering_json TEXT NOT NULL,
  min_free_gb INTEGER NOT NULL DEFAULT 10,
  lease_seconds INTEGER NOT NULL DEFAULT 10,
  sync_timeout_seconds INTEGER NOT NULL DEFAULT 5,
  port INTEGER NOT NULL,
  token_sealed TEXT,
  disk_id TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS disk_pools_name_idx ON disk_pools (name);
CREATE UNIQUE INDEX IF NOT EXISTS disk_pools_port_idx ON disk_pools (port);

CREATE TABLE IF NOT EXISTS disk_pool_members (
  pool_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  role TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'async',
  network TEXT NOT NULL DEFAULT 'overlay',
  status_json TEXT,
  status_at INTEGER,
  PRIMARY KEY (pool_id, node_id)
);
CREATE INDEX IF NOT EXISTS disk_pool_members_node_idx ON disk_pool_members (node_id);

CREATE TABLE IF NOT EXISTS disk_pool_branches (
  disk_id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL,
  node_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS disk_pool_branches_pool_idx ON disk_pool_branches (pool_id);

CREATE TABLE IF NOT EXISTS disk_pool_benches (
  id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  from_node_id TEXT NOT NULL,
  to_node_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  serve_status TEXT,
  result_json TEXT,
  error TEXT,
  requested_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS disk_pool_benches_pool_idx ON disk_pool_benches (pool_id, created_at);
