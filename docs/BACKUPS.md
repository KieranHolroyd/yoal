# Backups: targets and where each service's backups go

Status: **targets implemented** (plan 05, D133); **per-service and per-resource locations
implemented 2026-11-27** (D255, migration 0144); **network-share targets and PITR on shares built
2026-12-06** (D291–D293, migration 0150). Code: `packages/core/src/backup-targets.ts`,
contracts in `packages/contracts/src/backup-target.ts`.

This page is the design of backup *locations*. What each service backs up and how it restores is
in its own doc: database dumps in [DATABASES.md](./DATABASES.md) §9, PITR in [PITR.md](./PITR.md),
app-volume snapshots in [VOLUMES.md](./VOLUMES.md) and [SCALING.md](./SCALING.md) §7, Kubernetes
snapshots in [KUBERNETES.md](./KUBERNETES.md) K14. The control plane's own database is replicated
by Litestream ([platform backups](../packages/docs/content/self-hosting/platform-backups.md)) and
is not a backup target.

## 1. Targets

A backup target (`backup_targets`, `bt_…`) is a local directory on the control-plane host, a folder
on a network share (§1.1) or an object store (S3-compatible, Azure Blob, GCS). `org_id` NULL is a platform target, visible to every
org and changed only by a platform admin. Credentials are sealed with the org key (the platform key
for a platform target) and never returned after create or rotation. `writeOnly` keys cannot delete;
`objectLock` marks a write-once bucket.

### 1.1 Targets on network shares (D291–D293)

A `share` target is a folder on a share from **System → Disks & shares → Network shares** (D143): a NAS, or a
Hetzner Storage Box over SMB. It is stored as a `local` row with `share_id` set (0150): `path` is
the share's mount point, `/mnt/yoal-shares/<share>`, and `path_prefix` is the folder in it
(default `yoal/backups`). A control plane from before 0150 reads it as an ordinary local directory
at the same place.

- **Where it must be mounted.** The control plane writes every dump and snapshot itself (nodes
  upload through signed `/api/backup-targets/<id>/objects/` URLs, as for any local target), so the
  share must be mounted on the control plane's node. With a standby control plane, mount it on
  both. PITR also needs it on each database's node (§2).
- **Never the disk underneath.** Every read, write and listing first checks that the mount point
  is a mount (its device differs from its parent's), and fails with "not mounted on this control
  plane's node" otherwise. The mount root is root-owned 0755 and an unmounted share's directory is
  removed, so nothing can be written there anyway.
- **Ownership.** SMB shares are mounted as the agent's user (`uid=`/`gid=` of `yoal`, mode 0770),
  so the control plane can write them. The control-plane unit may write under `/mnt/yoal-shares`
  (`ReadWritePaths=-/mnt/yoal-shares`). NFS ownership is the server's: export it writable by the
  `yoal` uid.
- **Encryption.** A share can be marked *encrypted* (SMB 3 `seal`), for a share reached over the
  internet. The helper reports whether the kernel really sealed the mount; the agent unmounts a
  mount that should be encrypted but is not (an older helper ignores the option), so it never stays
  mounted in the clear.
- **Who may use it.** A platform admin may put a platform target on any read-write share. An org
  target needs one of the org's read-write grants (`share_grants`) whose path prefix covers the
  folder. A grant cannot be withdrawn, a share cannot become read-only and cannot be deleted while
  a target sits on it.
- **Write-only** cannot be enforced on a directory, as for local targets.

## 2. Services

| Service (`backupServices`) | What goes there | Recorded on |
|---|---|---|
| `databases` | Logical dumps, scheduled and manual, and the final dump of a database move (D97) | `database_backups` |
| `pitr` | The pgBackRest repository of a PostgreSQL 18 database, under `<prefix>/pitr` (an object store or a network share, D292) | `database_pitr.target_id` |
| `app-volumes` | Volume snapshots and the copies a relocation makes (D221) | `app_volume_snapshots` |
| `kubernetes` | Cluster datastore snapshots (D230) | `k8s_backups` |

## 3. Choosing a location

Each backup resolves its target once, when it is queued (`BackupTargetService.resolveTarget`):

1. **request**: a target the call names (`yoal volume snapshot --target`).
2. **resource**: the resource's own choice, `backup_target_id` on `databases`, `app_volumes` or
   `k8s_clusters`. Set with the database backup policy (`target`), the volume update
   (`backupTarget`) or the cluster update (`backupTarget`); `null` clears it.
3. **org-service**: the org's default for this service (`backup_target_defaults`).
4. **org-default**: the org's default for every service (`service = 'all'`).
5. **org**: the org's oldest target, the rule before D255, so installs without defaults are unchanged.
6. **platform-service**, **platform-default**, **platform**: the same three for platform targets.
7. **local**: the platform object store.

PITR differs in three ways. It skips steps 5 and 6's "oldest" rule, because before D255 it used
the yoal.env repository (`YOAL_PITR_REPO_*`), which stays the step-7 fallback; it skips any target
it cannot use (a local directory the node cannot reach, a write-only key, an immutable bucket:
pgBackRest expires old backups and WAL); and its choice is fixed when PITR is turned on. The node
activation builds the repository from the recorded target, never from today's default, and
`setPitrPolicy` refuses a different `target` while PITR is on. Turning it off and on again may
start a new repository elsewhere.

A choice is validated when it is set: the target must be the org's or a platform target, and usable
by the service. Platform defaults must name platform targets.

**PITR on a network share (D292).** pgBackRest runs inside the database's container on its node, so
the share must be mounted there and the node's agent must declare `pitr-share-repos`; both are
checked when PITR is turned on and on every activation. The activation carries the share and folder
but no `repo`, so an older agent fails its parse instead of writing an S3 config. The database's
desired state names the share (`database.pitr.repoShare`) only while the node reports it mounted,
and it is part of the activation version: when the share appears the database re-renders with
`<mount>/<prefix>/pitr/<stanza>` bind-mounted at `/var/lib/pgbackrest-repo` and the share's group
added; when it goes, the database re-renders without it and archiving fails closed (WAL is kept in
`pg_wal` and the status shows the archive failing). pgBackRest writes it as `repo-type=cifs` (SMB)
or `posix` (NFS). A restore's one-shot containers mount the same folder. Each database sees only
its own stanza folder.

## 4. Changing a choice never moves a backup

Every backup row records the target it was written to and a credential-free snapshot of its
location (`target_id`, `target_name`, `location_json`, 0053). Restore, retention and purge open
that record (`openRecorded`). A new default or resource choice only affects backups queued after
it. Renaming a target updates the recorded names on all four tables.

## 5. Deleting or re-pointing a target

- Refused while PITR is on with its repository there, forced or not.
- Refused while it holds retained database dumps, volume snapshots or Kubernetes snapshots
  (pending, running or ok), unless forced; forced, those backups stay listed as unavailable.
- Refused while a default or a resource names it, unless forced; forced, those choices are cleared
  and the resources follow the defaults again.
- Its path, endpoint, bucket or prefix cannot change while it holds retained backups.
- A new target with the same location as a deleted one reconnects the backups left behind (all
  three backup tables).

## 6. Surfaces

| Surface | Read | Change |
|---|---|---|
| REST | `GET /api/v1/backup-targets/defaults` | `PUT /api/v1/backup-targets/defaults` `{ service, target \| null, platform? }` |
| CLI | `yoal backup-target defaults`; `yoal backup-target add <name> --kind share --share <share> [--prefix <folder>]` | `yoal backup-target default <service> <target\|none> [--platform]`; `yoal db backup-policy --target`, `yoal db pitr --enable --target`, `yoal volume update --backup-target`, `yoal k8s update --backup-target` (`default` clears) |
| MCP | `get_backup_locations` | `set_backup_target_default`; `set_database_backup_policy` and `set_database_pitr` take `target`, `update_k8s_cluster` takes `backupTarget` |
| Dashboard | Settings → Backup locations, "Where backups go" | Same page (org and platform defaults); the database backup dialog picks a database's own target |

Views carry the effective choice: a database's `backup.target`, a volume's `backupTarget`, a
cluster's `backup.target` and PITR status `target`.

Databases also check their own backups: a scheduled restore into a scratch copy, weekly by
default ([DATABASES.md](./DATABASES.md) §8, D414). Volumes and clusters do not yet.

## 7. Not covered

- Managed object storage has no backups yet (D70); bucket replication is its redundancy path.
- The control plane's SQLite (Litestream) is configured in System → System backups and `yoal.env`. It
  replicates to an S3-compatible bucket only: the standby control plane restores and follows that
  bucket, which a share cannot serve. A share as a second Litestream replica is not built.
- PITR on a share does not follow a replica promotion (`PITR_REWIND`): a replica unit gets no
  share mount.
- SELinux hosts need `virt_use_samba` (SMB) or `virt_use_nfs` (NFS) for the database container to
  use a share repository; the mount cannot be relabelled.
