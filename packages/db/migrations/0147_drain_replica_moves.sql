-- Node drain moves database read replicas (docs/CLUSTERING.md §3.9, D271). Additive only.
--
-- `database_replicas.replaces_id`: this replica was added by a drain to take over from the replica
-- with that id, which sits on a draining node. The old replica is removed once this one streams.
ALTER TABLE database_replicas ADD COLUMN replaces_id TEXT;
