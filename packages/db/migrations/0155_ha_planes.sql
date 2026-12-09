-- Three-plane HA (docs/HA-PLANES.md H30, H31, H34): persist each node's latest agent-plane
-- dataplane/watchdog/cache report so preflight, doctor and the dashboard show Agent HA health.

ALTER TABLE nodes ADD COLUMN agent_plane_json TEXT;
