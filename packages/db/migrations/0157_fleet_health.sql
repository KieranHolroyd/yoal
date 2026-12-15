-- One view of fleet health (D442, D446). Additive only.
--
-- `nodes.edge_status_json` is the last `edge` block a node's heartbeat carried (`EdgeStatus`:
-- Caddy's verdict on the current config, the last reload, whether Caddy runs in the agent's group,
-- the served certificates with issuer and expiry, the last shared-certificate fetch), and
-- `edge_status_at` when it arrived. NULL for agents that predate the report.
ALTER TABLE nodes ADD COLUMN edge_status_json TEXT;
ALTER TABLE nodes ADD COLUMN edge_status_at INTEGER;

-- Mesh mode (CLUSTERING §4.7, D240): why a pair last fell back to its hub, and when. Kept after the
-- pair recovers, so "it went relayed an hour ago" stays readable; NULL until a probe first fails.
ALTER TABLE overlay_mesh_pairs ADD COLUMN last_error TEXT;
ALTER TABLE overlay_mesh_pairs ADD COLUMN last_error_at INTEGER;
