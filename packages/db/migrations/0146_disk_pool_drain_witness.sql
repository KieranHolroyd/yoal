-- Disk pools, second step (docs/POOLFS.md §3.4.1, §5, §7; D269). Additive only.
--
-- `disk_pool_branches.draining`: the disk is leaving the pool. The daemon places nothing new on
-- it and moves its files to the member's other disks; `PoolService` drops the row once the daemon
-- reports it empty.
-- `disk_pools.witness_name` / `witness_host`: a witness that is not a Yoal node (a Raspberry Pi,
-- a small VPS), dialled at `witness_host` on the pool's port.
-- `disk_pools.acting_node_id`: the member whose daemon holds the lease after a failover; the
-- pool's disk row follows it.
ALTER TABLE disk_pool_branches ADD COLUMN draining INTEGER NOT NULL DEFAULT 0;
ALTER TABLE disk_pools ADD COLUMN witness_name TEXT;
ALTER TABLE disk_pools ADD COLUMN witness_host TEXT;
ALTER TABLE disk_pools ADD COLUMN acting_node_id TEXT;
