-- The endpoint gateway on per-organisation networks (D522). Additive only.
--
-- The container networks a node last said it can serve endpoints on, as a JSON array of network
-- names. NULL until an agent with `endpoints-gateway-networks` has looked, which means none: a
-- container app keeps the direct route to a database on its own node until its network is listed.
ALTER TABLE nodes ADD COLUMN gateway_networks_json TEXT;
