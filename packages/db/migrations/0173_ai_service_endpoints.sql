-- Cross-node AI model server service endpoints (docs/AI.md §7.1).
-- 0043 created `service_endpoints.service_kind` with CHECK (service_kind IN ('database', 'storage')).
-- SQLite cannot alter a CHECK constraint, so `service_endpoints` is rebuilt with the same columns
-- and indexes and no CHECK on `service_kind` (the `@yoal/contracts` enum is the source of truth);
-- rows are copied unchanged so ingress nodes can reach AI servers on other nodes over the mTLS overlay.

CREATE TABLE service_endpoints_new (
  id TEXT PRIMARY KEY,
  consumer_node_id TEXT NOT NULL,
  service_kind TEXT NOT NULL,
  service_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'primary',
  local_port INTEGER NOT NULL,
  upstream_node_id TEXT NOT NULL,
  upstream_port INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  upstreams_key TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO service_endpoints_new (
  id, consumer_node_id, service_kind, service_id, role, local_port,
  upstream_node_id, upstream_port, version, upstreams_key, created_at, updated_at
)
SELECT
  id, consumer_node_id, service_kind, service_id, role, local_port,
  upstream_node_id, upstream_port, version, upstreams_key, created_at, updated_at
FROM service_endpoints;

DROP TABLE service_endpoints;
ALTER TABLE service_endpoints_new RENAME TO service_endpoints;

CREATE UNIQUE INDEX IF NOT EXISTS service_endpoints_consumer_port_idx
  ON service_endpoints (consumer_node_id, local_port);
CREATE UNIQUE INDEX IF NOT EXISTS service_endpoints_pair_idx
  ON service_endpoints (consumer_node_id, service_kind, service_id, role);
CREATE INDEX IF NOT EXISTS service_endpoints_upstream_idx
  ON service_endpoints (upstream_node_id);
