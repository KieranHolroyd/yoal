# Backups: targets and where each service's backups go

Status: **targets implemented** (plan 05, D133); **per-service and per-resource locations
implemented 2026-11-27** (D255, migration 0144). Code: `packages/core/src/backup-targets.ts`,
contracts in `packages/contracts/src/backup-target.ts`.

This page is the design of backup *locations*. What each service backs up and how it restores is
in its own doc: database dumps in [DATABASES.md](./DATABASES.md) §9, PITR in [PITR.md](./PITR.md),
app-volume snapshots in [VOLUMES.md](./VOLUMES.md) and [SCALING.md](./SCALING.md) §7, Kubernetes
snapshots in [KUBERNETES.md](./KUBERNETES.md) K14. The control plane's own database is replicated
by Litestream ([platform backups](../packages/docs/content/self-hosting/platform-backups.md)) and
is not a backup target.

## 1. Targets

A backup target (`backup_targets`, `bt_…`) is a local directory on the control-plane host or an
object store (S3-compatible, Azure Blob, GCS). `org_id` NULL is a platform target, visible to every
org and changed only by a platform admin. Credentials are sealed with the org key (the platform key
for a platform target) and never returned after create or rotation. `writeOnly` keys cannot delete;
`objectLock` marks a write-once bucket.

## 2. Services

| Service (`backupServices`) | What goes there | Recorded on |
|---|---|---|
| `databases` | Logical dumps, scheduled and manual, and the final dump of a database move (D97) | `database_backups` |
| `pitr` | The pgBackRest repository of a PostgreSQL 18 database, under `<prefix>/pitr` | `database_pitr.target_id` |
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
| CLI | `yoal backup-target defaults` | `yoal backup-target default <service> <target\|none> [--platform]`; `yoal db backup-policy --target`, `yoal db pitr --enable --target`, `yoal volume update --backup-target`, `yoal k8s update --backup-target` (`default` clears) |
| MCP | `get_backup_locations` | `set_backup_target_default`; `set_database_backup_policy` and `set_database_pitr` take `target`, `update_k8s_cluster` takes `backupTarget` |
| Dashboard | Settings → Backup targets, "Where backups go" | Same page (org and platform defaults); the database backup dialog picks a database's own target |

Views carry the effective choice: a database's `backup.target`, a volume's `backupTarget`, a
cluster's `backup.target` and PITR status `target`.

## 7. Not covered

- Managed object storage has no backups yet (D70); bucket replication is its redundancy path.
- The control plane's SQLite (Litestream) is configured in Settings → Backups and `yoal.env`.
