-- Backups on network shares (docs/BACKUPS.md §1.1, D291–D293). Additive only.
--
-- `shares.encrypt`: SMB 3 encryption on the wire (the `seal` mount option), for a share reached over
-- the internet such as a Hetzner Storage Box. Changing it needs an unmount, like the mode.
ALTER TABLE shares ADD COLUMN encrypt INTEGER NOT NULL DEFAULT 0;

-- `backup_targets.share_id`: a `share` target is a `local` row (the 0019 CHECK allows only
-- 'local'/'s3') whose `path` is the share's mount point and whose `path_prefix` is the folder in it.
-- A control plane from before 0150 sees an ordinary local directory there, which is the same place.
ALTER TABLE backup_targets ADD COLUMN share_id TEXT;
CREATE INDEX IF NOT EXISTS backup_targets_share_idx ON backup_targets (share_id);
