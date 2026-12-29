# Yoal — Managed object storage (RustFS)

Status: **built 2026-11-05.** Storage reuses the managed-database runtime profile, sealed
credentials, attachments, stats path and soft delete ([DATABASES.md](./DATABASES.md), D55–D61).
The decisions below are recorded as **D62–D71** in [DECISIONS.md](./DECISIONS.md) (S1→D62,
S2→D63, … S10→D71); the `S` labels are kept here because the code refers to them. The ROADMAP
section tracks what is still open (notably the Debian 13 end-to-end run and backups).

A **storage instance** is an org-owned [RustFS](https://github.com/rustfs/rustfs) server that Yoal
provisions, runs, observes and connects to apps. It serves an S3-compatible API and holds
**buckets**. Like a database it is not a project: it has no releases or deployments. It runs as a
tier-3 container on one node, inside `yoal-workloads.slice`, admitted against the node's memory
budget (D41, D42).

Why RustFS: Apache-2.0 (MinIO is AGPLv3 and has stripped its community edition), single static
binary and image, S3 API on one port, and 1.0 GA in September 2026. Garage stays the fallback
engine if RustFS fails a spike (§9); the engine registry keeps that a data change.

Everything goes through `packages/core` (`StorageService`); REST, MCP, CLI and the dashboard stay
thin surfaces.

---

## 1. Model

| Table | Purpose |
|---|---|
| `storage_instances` | Org, name, engine/version, resolved node, host port, memory/CPU, storage budget, `public` flag + `public_host`, status, sealed root credentials, latest usage snapshot, soft-delete columns. |
| `storage_buckets` | Instance, bucket name, anonymous access (`private` \| `public-read`), latest size/object count, soft-delete columns. |
| `storage_attachments` | Instance ↔ project, env prefix, bucket grants (`[{bucket, mode: read \| read-write}]`), sealed access key pair for that project. |

- **Names** follow the database rules (3–40, `[a-z0-9-]`, no `--`), unique per org. Bucket names
  follow S3 rules (3–63, lowercase, digits, `-`, no `.` so path-style and TLS stay simple), unique
  per instance.
- **Ids** are `st_<32 hex>`; the id doubles as the workload id on the node (helper, journal, logs,
  heartbeat), as with databases.
- **Status** uses the workload vocabulary and is driven by heartbeats.

**S1.** Storage instances are org resources run as tier-3 containers, a sibling of databases, not
a project runtime. One RustFS server per instance, never a shared server with a bucket per tenant
(same reasoning as D55: per-instance limits, one noisy tenant can't starve others).

## 2. Runtime (helper `storage` profile)

The control plane sends the instance as a container `WorkloadDesired` entry. At build time the
`database` field generalises into a managed-service profile, `service: { kind, engine, version }`
(`kind` is `database` or `storage`). The D61 engine registry becomes one registry with RustFS as
its first `storage` engine. The helper derives everything from that triple and never takes an
image, user or mount from the wire:

- Image: a pinned `docker.io/rustfs/rustfs:<version>` (by digest in the helper's copy of the
  registry; tags are not trusted).
- Single-drive mode: `RUSTFS_VOLUMES=/data`, `RUSTFS_ADDRESS=:9000`, `RUSTFS_CONSOLE_ENABLE=false`.
  The root key pair arrives as 0400 files under `/run/yoal-workloads/<id>/` (D43), not as env in
  the unit.
- Runs as the image's unprivileged user (uid confirmed in spike 1); the helper creates and `chown`s
  the data dir. `DropCapability=all`, `NoNewPrivileges`, `ReadOnly=true`, `Tmpfs=/tmp`.
- `PublishPort=127.0.0.1:<hostPort>:9000` only. `Network=yoal-workloads.network` with
  `NetworkAlias=s3-<id hex>`.
- `MemoryMax`, `CPUQuota`, `Slice=yoal-workloads.slice`; counts toward admission (default 512 MB,
  minimum set by spike 1).
- Health probe: HTTP `GET /health` on the loopback port (falls back to TCP connect if the endpoint
  differs by version).

Host ports per node come from `19000–19999`, lowest free first, including soft-deleted instances.
This range doesn't overlap the database range (`15432–16431`).

**S2.** The built-in RustFS web console is **off**. Bucket and key management happens through
Yoal (§4), so Yoal stays the source of truth and nothing else needs exposing. An on-demand
console can follow the D60 pattern later if people ask for it.

## 3. Access: private by default, public per instance (S3)

Each instance has a **`public` toggle**, off by default.

**Private (default).** Same rules as databases (D56): listens only on `127.0.0.1` and the
`yoal-workloads` network. Attached projects are placed on the instance's node.

**Public.** The control plane adds a route `<name>--s3.<contentDomain>` (covered by the existing
wildcard certificate, D44). Edge Caddy serves it; for worker-placed instances it forwards over
WireGuard exactly like worker apps. The route is a dedicated **storage route kind**, not a site:

- **No `forward_auth`.** S3 clients don't carry cookies, so the SigV4 signature *is* the access
  control. `password`/`platform` access modes don't apply.
- **Byte-for-byte proxying.** No `encode`, no `_headers`/site-config, `Host` preserved across both
  hops (SigV4 signs it), `flush_interval -1`, no request-body size limit at Caddy (RustFS enforces
  S3 limits), long read/write timeouts for multipart uploads.
- Requests show up in the traffic pipeline under the instance (access logs are already collected).
- Path-style only (`https://<name>--s3.<contentDomain>/<bucket>/<key>`); virtual-hosted style would
  need a second wildcard level (D44).
- **Hostname safety.** `public_host` has a global unique index. Environment names `s3` and
  `console` are reserved, so `<slug>--s3` can never be an environment URL too.

Turning public on or off is an `update`. It changes routes only; the container doesn't restart.

**Bandwidth warning.** All public traffic goes through the edge VPS, and through the WireGuard link
for worker-placed instances. The dashboard says so when the toggle is turned on.

**S3.** Exposure is a per-instance toggle: private (loopback + Podman network) by default, public
via a dedicated storage route on `<name>--s3.<contentDomain>` that authenticates with S3
signatures only.

**Control-plane object access (D82).** Browsing and managing contents goes through an internal
gateway, never the public endpoint: the edge Caddy listens on `127.0.0.1:8081`, a worker exposes
host-matched routes on its WireGuard-only app port, and the control plane signs requests for
`s3-<id>.storage.internal`. Caddy preserves `Host`, so RustFS verifies the SigV4 signature. The
root key stays in the control plane; uploads are capped at 100 MiB by default, mutations are
audited, and presigned links are offered only for public instances.

**Large dashboard uploads (D415).** A file over the gateway cap goes from the browser straight
to the bucket instead, so the control plane never buffers it. This needs a public instance (the
browser must reach the S3 endpoint) and a bucket CORS rule that allows `PUT` from the dashboard's
origin; the start call says up front when CORS will refuse it. `POST
/api/v1/storage/:name/objects/direct` takes `{ bucket, action }`:

- `start` `{ key, sizeBytes, contentType? }` checks `storage:update`, a writable bucket and the
  bucket quota, records `storage.object.direct-upload`, and returns either one presigned `PUT`
  (up to 100 MiB) or a multipart plan (`uploadId`, part size of at least 16 MiB, at most 10,000
  parts, objects up to 5 TiB).
- `parts` `{ key, uploadId, partNumbers }` signs up to 50 part URLs at a time.
- `complete` `{ key, uploadId, partCount }` reads the ETags from `ListParts` (the browser
  cannot read them without an `ExposeHeaders` rule) and refuses a short upload.
- `abort` drops an unfinished upload; the dashboard aborts on cancel or failure.

The dashboard uploads parts one at a time with one retry each and shows progress. On a private
instance an oversized file fails with the reason and points to the CLI.

## 4. Buckets, keys and attachments

**Buckets are desired state.** Creating a bucket in Yoal writes a row; the instance's desired
entry lists its buckets (name + anonymous policy). The agent converges them over the loopback port
with the root key: `CreateBucket`, `PutBucketPolicy` for `public-read`, and removal (only when the
bucket is empty, unless it's a purge). The root key is fetched at activation and **kept in agent
memory only**, the same pattern as the D57 monitor credentials.

**Attachments get scoped keys (S4).** `attach` links an instance to a project with an env prefix
and a list of bucket grants. The control plane generates a dedicated access key pair for that
attachment and seals it with the org key. The agent creates a matching RustFS IAM user and a
policy limited to the granted buckets and modes (spike 2). Detach deletes the user. Apps never see
the root key.

At activation the consumer receives (prefix `P`, default `S3`):

| Var | Value |
|---|---|
| `<P>_ENDPOINT_URL` | Same node: process → `http://127.0.0.1:<hostPort>`, container → `http://s3-<id hex>:9000`. Other node (public instances only): the public URL. |
| `<P>_PUBLIC_ENDPOINT_URL` | Public URL when `public` is on, so apps can presign browser URLs against the host clients will actually hit. Absent when private. |
| `<P>_ACCESS_KEY_ID`, `<P>_SECRET_ACCESS_KEY` | The attachment's scoped key. |
| `<P>_REGION` | `us-east-1` (RustFS accepts any region; SDKs insist on one). |
| `<P>_BUCKET` | Only when exactly one bucket is granted. |
| `<P>_FORCE_PATH_STYLE` | `true`. |

Using prefix `AWS` produces the AWS SDKs' own variable names (`AWS_ENDPOINT_URL`,
`AWS_ACCESS_KEY_ID`, …), so most SDKs work with zero config. The docs call this out; it isn't the
default because it would shadow real AWS credentials.

**Suggestions and one-click linking.** The runtime editor suggests `<P>_ENDPOINT_URL`,
`<P>_ACCESS_KEY_ID` and the rest for attached instances, plus names detected in the deployment's
`.env*` files and source. When the code references something like `S3_BUCKET` or
`AWS_ACCESS_KEY_ID`, the editor offers to link an unattached instance with the inferred prefix
(default `S3`) and read-write grants on its ready buckets. Attaching restarts the app with the
scoped key at its next activation; no redeploy is needed.

**Placement (S5).** Attachments to a **private** instance are same-node today, enforced at deploy
time as for databases, until cross-node service endpoints ship
([CLUSTERING.md](./CLUSTERING.md) §4.3). Attachments to a **public** instance work from any node through the public
URL. That is the first cross-node managed resource, and it's safe because the traffic is
TLS-authenticated S3, not a raw database port.

Values are injected at activation only (D18, D43); the consumer's activation version includes an
attachments hash, so attach, detach or grant changes restart the app without a redeploy.

## 5. Credentials (S6)

- The **root key** is sealed with the org key. `GET /api/v1/storage/:name/credentials` reveals the
  endpoint and root key to humans with `storage:credentials` (never pre-ticked for agents; every
  read audited), for tools like `rclone`, `aws s3` or a desktop S3 client.
- **MCP never returns keys**, as in D58. Agents attach instances to apps instead; MCP can list,
  create and revoke named keys (§11) but never reveal one.
- Attachment keys aren't revealable; they belong to the app. They are listed with the named keys
  (§11), but reveal and revoke refuse them: detaching is what revokes an attachment's key, and
  detach + attach rotates it. Named keys (§11) cover humans and outside services.
- **Root key rotation is staged.** RustFS reads its root pair from the environment only (the admin
  API cannot change it), so `POST /api/v1/storage/:name/rotate-root` (`storage:credentials`) seals a
  pending pair (`root_pending_*`) and the instance's activation switches to it, which restarts the
  container. The agent's reconciler proves the key with its first call of every round (ListBuckets
  over loopback) and reports `storageRootKeys` on the heartbeat: `accepted` on success, `rejected`
  after three consecutive auth failures (401/403) spread over at least two minutes, so the old
  container's refusals right after the new activation do not count. `accepted` for the pending key
  promotes it; promotion changes no activation input, so nothing restarts again. `rejected`, no
  confirmation within 10 minutes (`ROOT_ROTATION_TIMEOUT_MS`, checked on the heartbeat), or
  `DELETE …/rotate-root` rolls back to the current pair (one more restart). Until promotion, humans
  still read the current key. Scoped keys, buckets and objects are untouched, and attached apps never
  see the root key, so none of them restart. Audited as `storage.root-key.rotate`, `.rotated`,
  `.rollback` and `.cancel`.

## 6. Observability (S7)

The telemetry batch gets an additive `storage` field, sent once a minute per running instance:

| Kind | Fields |
|---|---|
| Gauges | `disk_bytes` (data dir, from a fixed helper `usage` verb), `buckets`, `objects`, `memory_bytes` (container), `up` |
| Counters | requests and bytes in/out from RustFS's metrics endpoint if spike 3 finds one usable; otherwise public-endpoint traffic only, from access logs |

These land in DuckDB as `storage_metrics_1m`, rolled up into `storage_metrics_1h` with traffic's
retention.

RustFS container output is drained from the unit journal by the agent like every other workload
and stored in `service_log_events` (7-day retention), with lifecycle breadcrumbs such as a
requested restart in the same stream. The dashboard has a live tail at `/storage/:name/logs`; the
REST endpoint is `GET /storage/:name/logs` and the CLI `yoal storage logs <name> --follow`.

Per-bucket size and object count (from RustFS's data-usage info, spike 3) are sampled
every five minutes into `storage_buckets` as a latest-only snapshot, like the database table
snapshot.

Surfaces: `GET /api/v1/storage/:name/metrics`, dashboard charts and a bucket list,
`yoal_storage_*` on `/metrics`, and a live log tail (`GET /api/v1/storage/:name/logs`). One alert: disk above 85% of the storage budget.

## 7. Lifecycle (S8)

Mirrors databases (D59):

- **Create** resolves placement once (`auto` → most free budget), allocates the port, and creates
  any buckets given on create.
- **Update**: memory, CPUs, storage budget (admission re-checked), `public`. Engine version bumps
  within the pinned list restart the container.
- **Restart**: an explicit restart bumps the instance's restart generation, which changes its
  activation version; the node re-applies the unit and systemd restarts RustFS. Buckets, objects,
  access keys and the data dir are untouched (D82).
- **Delete** is soft for 7 days and is refused while projects are attached. The container stops,
  the route is removed and the data dir stays, so **restore** is lossless (the public host is held
  for the 7 days).
- **Purge** goes through desired state (`storagePurges`) to the helper's fixed `purge` verb, which
  removes only `<stateDir>/<id>`. The row is deleted on the agent's report.
- **Bucket delete**: refused if the bucket isn't empty, unless `--force` (a human with
  `storage:delete`, typed confirmation in the dashboard; never over MCP).

**Data location.** An instance goes on the storage target its create request names (`storage`:
`system`, `fast`, `bulk` or a disk name; CLI `--disk`), else the `object-storage` default in
System → Disks & shares, else the system disk, where the data dir lives under the helper's state root.
On a disk its data lives at `<mount>/yoal/<id>` (D169, D78). The node verifies the mount before
every start and refuses to run if it is gone (D76). See [STORAGE.md](./STORAGE.md).

## 8. Surfaces

| Surface | What |
|---|---|
| Permissions | New `storage` resource: `create`, `read`, `update`, `delete`, `credentials`. Deployer gets everything except `delete`; viewer gets `read`; agents get the deployer set minus `credentials`. |
| REST | `GET/POST /api/v1/storage`, `GET/PATCH/DELETE /api/v1/storage/:name`, `POST …/:name/restore`, `GET …/:name/credentials`, `POST/DELETE …/:name/rotate-root`, `GET/POST …/:name/keys`, `DELETE …/:name/keys/:id`, `POST …/:name/keys/:id/reveal`, `POST …/:name/move`, `GET/POST …/:name/replicas`, `DELETE …/:name/replicas/:id`, `GET …/:name/metrics`, `GET/POST …/:name/buckets`, `PATCH/DELETE …/:name/buckets/:bucket`, `GET/PATCH …/:name/buckets/:bucket/config`, `POST …/:name/buckets/:bucket/sign`, `GET/POST /api/v1/projects/:slug/storage`, `PATCH/DELETE …/storage/:name`; object endpoints under `…/:name/objects` (list, item GET/HEAD/PUT/DELETE, bulk delete, folder, presign) |
| MCP | `list_storage`, `get_storage`, `create_storage`, `create_bucket`, `get_bucket_config`, `update_bucket_config`, `attach_storage`, `detach_storage`, `delete_storage` (confirmed, soft), `list_objects`, `presign_object`, `create_object_folder`, `restart_storage`, `get_storage_logs`, `list_storage_keys`, `create_storage_key`, `revoke_storage_key` (confirmed). No bucket force-delete, object delete, key reveal, root rotation or purge. |
| CLI | `yoal storage list\|create\|info\|update\|restart\|delete\|restore\|credentials\|rotate-root [--cancel]\|move --node`, `yoal storage keys list\|create\|reveal\|revoke`, `yoal storage bucket list\|create\|config\|update\|delete`, `yoal storage attach\|detach`, `yoal storage objects ls\|get\|put\|rm\|mkdir\|presign\|share` |
| Dashboard | Storage list + create, detail (status, endpoint, public toggle, buckets, per-bucket settings, attached projects, charts), attach from a project with bucket grants, and an object browser (folder navigation, upload, download, delete, signed share links) |

### Bucket configuration

A bucket's desired state is `access`, `versioning`, `lifecycle`, `cors`, `quotaBytes`,
`objectLock` and `notifications` (on while an event rule watches the bucket, D122,
[EVENTS.md](./EVENTS.md) §5). The control plane stores it on `storage_buckets` and increments `config_version` on
every change; the node's agent converges it over the S3 and RustFS admin APIs and reports
`configStatus` (`pending`, `converged`, `error`, `unsupported`) on its heartbeat.

- **Object lock** is create-only, requires versioning, and is irreversible. It is rejected by the
  update schema; the service also refuses to suspend versioning on a locked bucket.
- **Quota** is a hard byte cap through `/rustfs/admin/v3/quota/<bucket>`; a missing endpoint is
  reported as `unsupported`, never silently ignored. RustFS logs a quota degradation itself when
  enforcement cannot read its config.
- **CORS** uses the S3 bucket CORS API. RustFS's own documentation only describes a server-wide
  `RUSTFS_CORS_ALLOWED_ORIGINS` allowlist, so a 1.0 build that lacks `PUT ?cors` reports
  `unsupported` on the bucket instead of pretending the rule was applied.
- **Repair**: a changed `config_version` re-applies immediately; every 15 minutes the agent
  re-asserts all buckets, so out-of-band edits are repaired.
- **Share links** are signed server-side with the instance root key. Public GET/PUT links go
  straight to S3; a limit or a private instance goes through `/share/storage/<token>`, which
  enforces the GET download count atomically. That route is on the platform origin, so it always
  answers as a sandboxed attachment (`content-disposition: attachment`, CSP `sandbox`), and only
  the content type, length, etag and last-modified headers pass through. An uploaded HTML or SVG
  file never renders as a document next to the dashboard session. Only a hash of the token is
  stored; a key is never returned. All creation and configuration changes are audited.
  Presigning a PUT URL needs `storage:update`, the same permission as minting a PUT share link.

New bucket-configuration and share mutations are gated by `YOAL_FEATURE_OBJECT_BROWSER`.

**Restart and bulk actions.** `POST /storage/:name/restart` (and `yoal storage restart <name>`)
bumps the instance's restart generation; the node re-applies the unit and RustFS restarts with its
data, buckets and keys intact. The per-row **Restart** action on the Storage list uses the same
call. The Storage page also has **Restart all services** (storage and
databases) and **Restart all storage**; these call `POST /services/restart` with the matching scope
and report per-item skips.

## 9. Spikes before building

1. **Container profile**: the image's uid, whether it runs with `ReadOnly=true` plus a
   `/data`/`/tmp` mount, idle memory, the health endpoint, and the env/file names for the root
   key on the pinned version.
2. **IAM**: create a user, attach a bucket-scoped policy and delete it through RustFS's admin API
   (MinIO-compatible `admin/v3` or RustFS's own). This decides S4. Fallback if it's missing or
   immature: one non-root service key per instance shared by all attachments, documented as a
   known gap.
3. **Usage and metrics**: data-usage per bucket and a metrics endpoint the agent can poll on
   loopback (Prometheus text or OTLP).
4. **Proxy fidelity**: SigV4 through edge Caddy → WireGuard → worker Caddy → container, a 5 GB
   multipart upload, presigned GET/PUT against the public host, and range requests.
5. **Anonymous read**: a `public-read` bucket policy serves unsigned GETs through the public route.

## 10. Follow-ups

- **Backups (S9)**: bucket replication or a scheduled sync to the platform `ObjectStore` (R2),
  with retention, sharing the scheduler planned for database `pg_dump` backups.
- **Yoal's own `ObjectStore` on RustFS (S10)**: an `S3ObjectStore` (generalising the R2 client to
  any endpoint) can point at a managed instance. It's allowed as a **replication target only**:
  canonical platform artifacts can't live on a workload whose own deploys need those artifacts.
  This covers part of the roadmap's "Garage/MinIO" item.
- Per-bucket quotas; lifecycle
  rules (expire after N days); CORS config per bucket; custom domains for public instances; Garage
  as a second engine; bulk actions and prune for storage; share-link revocation and view history in
  the dashboard (the API records and counts, but no UI to revoke yet).

## 11. Named keys and per-org networks (plan 04b)

`storage_keys` adds named human/service keys alongside project attachments. Each key has bucket
grants, an optional purpose and expiry, `lastUsedAt`, and independent revocation. The existing agent
IAM reconciler consumes keys and attachments together through `objectStorage.users`; a key change
moves `keysVersion`, so the agent re-fetches activation without restarting the container. An
attachment also gets a credential row (purpose `Project attachment`), and detaching or deleting the
project removes it from desired state.

Revealing a key needs `storage:credentials`, an interactive user session (MCP/API keys never receive
secrets) and writes `storage.key.reveal` to the audit log. Key create/revoke are audited as
`storage.key.create` / `storage.key.revoke`.

With `YOAL_FEATURE_ORG_NETWORKS` on, the storage container joins `yoal-org-<orgId>.network` and is
not resolvable from another org. Caddy keeps using the loopback endpoint, so public routes and the
internal gateway are unchanged.

**Rollback / existing installs:** `0022_org_networks.sql` is additive and adds `credential_id` as a
nullable column; pre-existing attachments keep their current key and secret. Named keys are new
rows, so turning the feature off leaves existing data untouched. Reverting the release is a
snapshot/rollback, never a destructive migration.

## 12. Bucket replication

A replication rule (`storage_replication`, created with `POST /api/v1/storage/:name/replicas`)
copies every bucket of a source instance to a private **passive target** instance on another node.
RustFS's own bucket replication is not used: its remote target is dialled from inside the source
container, which cannot reach a private instance on another node (D56). One node's agent copies the
objects instead ([CLUSTERING.md](./CLUSTERING.md) §10.2):

- **Runner.** The source's node pushes, unless the target is on the edge, whose gateway listens on
  loopback only; then the edge pulls from the source's worker gateway. Both on edge nodes is refused.
- **Keys.** The runner reads or writes its local instance over loopback with that instance's root
  key. The peer is reached through its node's internal gateway (D82): the request goes to
  `http://<peer node address>`, is SigV4-signed for `s3-<id>.storage.internal` and sends that as
  `Host`, with a key minted for the rule (`storage_replication.access_key_id`/`secret_sealed`), never
  the peer's root key. The peer gets that key as an ordinary scoped user (`objectStorage.users`):
  read on a source peer, read-write on a target peer, granted on the replicated buckets only (at most
  20). The runner receives the secret in its activation (`storageAdmin.replication`); adding or
  removing a link moves `keysVersion`, so neither container restarts.
- **Buckets.** The target's copy of each source bucket is created as an ordinary bucket row
  (`createdBy: system:replication`, private, same versioning), so the target node converges it like
  any other. A bucket created on the source later joins on the next progress report. A bucket deleted
  on the target is left alone.
- **Passes.** Every `storage.syncIntervalMinutes` (cluster config, default 15) the runner walks both
  listings in UTF-8 key order. It copies an object when it is missing on the target, its size
  differs, its ETag differs (compared only when neither side has a multipart ETag), or otherwise the
  source is newer. Objects up to 16 MiB are one GET and PUT; larger ones are a multipart upload fed by
  16 MiB ranged GETs pinned with `If-Match` to the source ETag, so an overwrite during the copy aborts
  it rather than mixing versions. Content type, `cache-control`, `content-disposition`,
  `content-encoding`, `content-language`, `expires` and `x-amz-meta-*` are carried. Object bytes are
  sent with a signed payload hash.
- **Deletes.** Objects only on the target are deleted, but only after that bucket's source listing
  completed without an error: a failed or partial listing never looks like an empty bucket. Turn
  versioning on for the target's buckets to keep replicated deletes and overwrites recoverable.
- **Resume.** Progress is checkpointed to `<agent data dir>/storage-replication.json` (the pass start,
  finished buckets, and the last source key handled in the current bucket), at least every 500
  objects or 30 s, so a restarted agent continues mid-bucket with `start-after`. A failed pass retries
  after 1, 2, 4 … minutes, capped at the interval.
- **Status.** The heartbeat's `storageReplication` carries, per link, the pass status, the start of
  the last pass that finished with every bucket in sync, objects and bytes copied since the previous
  report (the control plane keeps the totals), objects still failing, an error and per-bucket detail.
  The rule is `syncing` until the first complete pass (`initial_sync_at`), then `protected` while that
  pass is no older than two intervals, `lagging` once it is, and `failed` while the runner reports an
  error with no complete pass inside that window. Reports from a node that does not run the link are
  dropped.

What it is not: no RustFS replication queue, so the RPO is the interval plus the pass time, not a
streaming lag; no promotion (the target is passive and failover is manual); no IAM, bucket
configuration or row replication (those live in the control plane); and, like any replica, not a
backup: a delete on the source is a delete on the target within one pass. Rules created before
migration 0059 get their key minted by the maintenance sweep (`backfillKeys`).

