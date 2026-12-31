# Yoal REST API (v1)

Base URL: `https://<platformOrigin>/api/v1`. "Platform admin" means a `platform-admin` binding at
platform scope (seeded from the Better Auth admin-plugin `user.role = admin`, D187), never an org
owner/admin. Authentication is either the Better Auth session cookie (dashboard) or
`Authorization: Bearer yoal_…` (API key, CLI). Every mutation also sends `Origin: <platformOrigin>`
(CSRF policy). Errors share one envelope (§Errors), long lists page with a cursor (§Pagination),
and the core routes are described by an OpenAPI 3.1 document (§OpenAPI).

App-error ingest is the one public, unversioned API (docs/APP-ERRORS.md): Sentry SDKs post to
`https://<platformOrigin>/ingest/api/<numeric-dsn-id>/{envelope,store}/`, authenticated by the
project's public DSN key (`X-Sentry-Auth` or `?sentry_key=`), never a session cookie.

## Errors

Every `/api/v1` error is JSON in one envelope (D340), defined as `apiErrorSchema` in
`packages/contracts/src/api-error.ts`:

```json
{ "error": "conflict", "message": "\"blog\" is already taken.", "suggestions": ["blog-app"], "requestId": "req_5f0c…" }
```

- `error` (always): a stable string code. `internal` is the only code for an unexpected failure;
  the OAuth spelling `server_error` is folded into it. Common codes: `bad_request`, `invalid_json`,
  `invalid_cursor`, `unauthorized`, `forbidden`, `step_up_required`, `not_found`,
  `method_not_allowed`, `conflict`, `quota_exceeded`, `validation`, `rate_limited`, `internal`.
- `message` (always): one sentence for a person. A `validation` message summarises the first three
  issues (`Invalid request: name: Too short; …`).
- `issues` (422 `validation`): `[{ path, message }]`, one per field.
- `requestId`: the request's id, also sent as the `x-request-id` header on **every** response. A
  caller's own `x-request-id` (8–128 of `[A-Za-z0-9._:-]`) is kept, otherwise it is `req_<24 hex>`.
  It is recorded on Errors → Server errors events as `context.requestId`.
- `errorId` (unexpected 5xx): the Errors → Server errors issue, kept for existing clients.
- `details`: optional structured detail. Route-specific fields that clients already read
  (`permission`, `level`, `suggestions`, `path`, `task`) stay at the top level.

Routes build errors with `apiError` / `errorResponse` / `methodNotAllowed` / `notFound` /
`validationError` (`#lib/server/api.js`). `hooks.server.ts` normalises any other error answer on
`/api/v1` (a hook's 401/403, SvelteKit `error()`, a plain-text CSRF refusal, an empty 404) into the
same envelope with `normalizeApiError`, so a client never has to special-case a shape. Other
`/api/*` prefixes keep their protocol's own errors (S3 XML on `/api/objects`, OCI on the registry,
OAuth on `/api/iam/token`).

## Pagination

Lists that can grow page with an opaque cursor (D341; `packages/contracts/src/pagination.ts`).
Pass `?limit=` and read `nextCursor`; send it back as `?cursor=` for the next (older) page.
`nextCursor` is null on the last page. The list keeps its existing key (`deployments`, `builds`,
`runs`, `entries`, `items`), so adding `nextCursor` broke no client. A cursor is a base64url
keyset position (`(createdAt, id)`, `(created_at, rowid)`, a log `seq`) scoped to its list: a page
is stable while new rows arrive, and a cursor from another list, or a malformed one, is a 400
`invalid_cursor`.

| Route | Limit (default / max) | Notes |
|---|---|---|
| `GET /projects/:slug/deployments` | 50 / 200 | `{ deployments, nextCursor }` |
| `GET /projects/:slug/builds` | 50 / 200 | `{ builds, nextCursor }` |
| `GET /projects/:slug/logs` | 200 / 2,000 | first page newest; `nextCursor` reads older, or newer after `?after=`. `after` and the tail `cursor` number are unchanged |
| `GET /logs/search` | 200 / 1,000 | `nextCursor` = `cursor.older` for `order=desc`, `cursor.newer` for `asc` |
| `GET /cron/:name/runs` | 50 / 200 | `{ runs, nextCursor }` |
| `GET /projects/:slug/jobs/runs`, `/projects/:slug/jobs/:name/runs` | 50 / 200 | `{ runs, nextCursor }` |
| `GET /audit` | 50 / 200 | `{ entries, nextCursor }` (its cursor predates D341 and keeps its own encoding) |
| `GET /ha/timeline` | 100 / 500 | `{ generatedAt, items, nextCursor }` |
| `GET /nodes/rollouts` | 20 / 100 | `{ active, rollouts, nextCursor }` |

Core services expose the same pages (`deployments.page`, `builds.page`, `cron.runsPage`,
`jobs.runsPage`, `nodeRollouts.page`, `slos.timeline`); the older `list`/`runs` methods return the
first page's items.

## OpenAPI

`GET /api/openapi.json` (public, cached 5 minutes) serves an OpenAPI 3.1 document generated from the
route registry in `packages/contracts/src/api-routes.ts` (D342). Each registry entry names the
method, path (`{param}` named after the SvelteKit route directory), tag, summary, permission
(`x-yoal-permission`; `platform-admin` or null for any caller), path/query/body Zod schemas, the
response schema, the success status, `paginated` and extra error codes. `generateOpenApiDocument()`
(`openapi.ts`) converts the Zod schemas with Zod 4's own `z.toJSONSchema` (request bodies as input
types, responses as output types with open objects), puts the resource views (`Project`,
`Deployment`, `Build`, `Environment`, `Domain`, `Secret`, `Database`, `Storage`, `CronSchedule`,
`CronRun`, `JobRun`, `LogEvent`, `ApiError`) under `components.schemas`, and adds every operation's
error responses (`401`, `403` with a permission, `422` with a body, `400 invalid_cursor` when
paginated, `500`, plus its own codes) with the `x-request-id` header.

It covers projects, deployments, builds, environments, domains, secrets, databases, storage, cron,
jobs, logs, audit and the HA timeline; the table below stays the full reference. The snapshot is
committed at `docs/openapi.json`:

- `packages/contracts/src/openapi.test.ts` fails when the generated document differs from the
  snapshot; `bun run openapi:snapshot` rewrites it after an intended change.
- The view schemas are type-checked against the service views (`BuildView`, `DatabaseView`, …, and
  core's `ProjectView`, `DeploymentView`, `SecretView`): a renamed or retyped field fails `tsc`.
- `apps/control-plane/src/lib/server/openapi-routes.test.ts` checks that every registry path has a
  route file exporting the method, or a branch in the `[...path]` catch-all.

## Routes

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/whoami` | — | user, org, role, effective permissions |
| GET | `/install/node.sh` | — | public POSIX installer: takes `--token`, `--name` and optional `--endpoint`; joins a managed-overlay node, first running `install.sh --join` (the control plane's repo and channel) when `yoal-agent` is missing |
| GET | `/status` | `project:read` | fleet + deployment summary |
| GET | `/metrics[/<section>[/<name>]]` | `metrics:read` (+ section read) | Prometheus text for the caller's org; sections `usage`, `apps`, `traffic`, `databases`, `storage`, `volumes`, `platform` (platform admin). Same as `/metrics/...` on the platform origin, which also serves an unauthenticated fleet summary at `/metrics`. docs/METRICS.md |
| GET | `/projects` | `project:read` | `?trash=1` lists the trash (with `deletedAt`, `purgeAt`) |
| POST | `/projects` | `project:create` | `{ name?, slug?, runtime?, placement?, placementSpec?, productionAccess?, previewAccess? }`; `placementSpec` is the constraint spec (node, zone, roles, labels, volumeClass, volumeId, spread, near) |
| GET | `/projects/:slug` | `project:read` | |
| PATCH | `/projects/:slug` | `project:update` | rename via `slug` (old slug 301s 30 days); `placementSpec` (null clears) |
| DELETE | `/projects/:slug` | `project:delete` | soft delete, restorable 7 days |
| POST | `/projects/:slug/restore` | `project:update` | re-checks the project quota |
| GET | `/operations/actions` | — | mass actions the caller can run (docs/OPERATIONS.md) |
| POST | `/operations` | per action | `{ action, targets?, scope?, categories?, stage: plan\|apply }`; `Idempotency-Key` header; `?wait=<s≤25>` → `202 { operation }`. Prune must be planned first |
| GET | `/operations` | `project:read` | `?kind&status&limit`; `?scope=platform` for platform admins |
| GET | `/operations/:id` | creator or `project:read` | `?items=1&after&limit&status&verdict&category`, `?wait` |
| GET | `/operations/:id/stream` | same | SSE: `progress`, `items` (`id: <seq>`, resume with `Last-Event-ID`), `done`; `?until=done` follows an applied plan to the end |
| POST | `/operations/:id/apply` | per action, planner only | from `planned`; `{ categories? }` narrows a prune |
| POST | `/operations/:id/cancel` | creator or `project:delete` | stops after the current item |
| GET | `/operations/flows` | the run's read permission | flows (docs/FLOWS.md): `?kind&status&subjectKind&subjectId&limit` → `{ flows }` |
| GET | `/operations/flw_…` | the run's read permission (else 404) | `{ flow }`; `?wait=<s≤25>` until terminal; `?steps=1` adds the step log. `/stream` emits `progress` then `done` |
| POST | `/operations/flw_…/cancel` | the run's cancel permission | `{ flow }`; `409` with the reason when the current step cannot be cancelled (a database move after its cut-over) |
| POST | `/blueprints/validate` | `project:read` | `{ document }` (YAML/JSON text or object) → `{ validation }`; no live state read. All blueprint routes need `YOAL_FEATURE_BLUEPRINTS` (docs/OPERATIONS.md §12) |
| POST | `/blueprints/plan` | `project:read` + every step's permission | `{ document, prune? }` → `{ plan }` (steps, `planHash`, `operationId`); stored as a planned `blueprint.apply` operation (1 h); problems → `422` with every issue's path |
| POST | `/blueprints/apply` | planner only, each step's permission | `{ planHash, confirm? }` (`confirm` = stack name when the plan deletes) → `202 { run }`; `?wait=<s≤25>`; live state moved → `409`; same hash again returns the same run |
| GET | `/blueprints/apply/:operationId` | creator or `project:read` | `{ run }` with every step's status |
| GET | `/blueprints` | `project:read` | `{ stacks }`: managed keys, last status, applied hash |
| GET | `/blueprints/:name` | `project:read` | `{ stack, lastRun }` |
| POST | `/import/plan` | each step's own permission | `{ document (export text or object), only?, skip?, projects?, secrets? }` → `{ import }`: steps (`create`/`exists`/`skip`), `manual`, `warnings`, `summary`; reads only (docs/OPERATIONS.md §14) |
| POST | `/import/apply` | each step's own permission | same body → `{ import }` with each step `done`/`exists`/`skipped`/`failed`; create-only, a failed step skips its dependants; audited as `config.import` |
| GET | `/export` | each section's own read permission | `{ export }`: the org's configuration (docs/OPERATIONS.md §13), secrets by name only; `?project=<slug>` (repeatable or comma-separated) limits projects; unreadable sections are listed in `skipped`; audited as `config.export` |
| POST | `/projects/:slug/access` | `project:update` | `{ scope: production\|previews, mode: public\|password\|platform\|access, password?, policyId? }`; each scope has its own password. `password` is required to switch a scope to `password` and may be omitted to keep the current one; leaving password mode clears only that scope's. `policyId` is required for `access` (Yoal Access) |
| POST | `/projects/:slug/deploy` | `deployment:create` | inline files (`deploy_files`); the URL slug is the target (`project` in the body is optional and must match); `environment` selects a named environment. Process/container projects run one workload, so only the latest deployment is active |
| GET | `/projects/:slug/deployments` | `deployment:read` | `?limit&cursor` → `{ deployments, nextCursor }` (§Pagination) |
| GET | `/projects/:slug/deployments/:id` | `deployment:read` | id or short id |
| DELETE | `/projects/:slug/deployments/:id` | `deployment:delete` | |
| POST | `/projects/:slug/deployments/:id/pin` | `deployment:promote` | `{ pinned }` |
| POST | `/projects/:slug/promote` | `deployment:promote` | `{ project, deploymentId }` |
| POST | `/projects/:slug/rollback` | `deployment:rollback` | previous deployment |
| GET | `/projects/:slug/shares` | `shareLink:read` | clear URL only on creation |
| POST | `/projects/:slug/shares` | `shareLink:create` | expiry, caps, emails, note |
| DELETE | `/projects/:slug/shares/:id` | `shareLink:revoke` | pushes revocation to agents |
| GET | `/projects/:slug/sessions` | `shareLink:read` | live share-link sessions, newest first, max 500: `{ sessions: [{ id, kind: share, shareLinkId, note, host, email, startedAt, expiresAt }] }`. Password and platform sessions are stateless and not listed |
| DELETE | `/projects/:slug/sessions` | `project:update` | sign out everyone: bumps the project's session epoch (rotates its site key), ending password, platform and share sessions on every scope → `{ ok, epoch, signedOutAt, shareSessions }`. Share links keep working |
| DELETE | `/projects/:slug/sessions/:id` | `shareLink:revoke` | end one share-link session (`red_…`) → `{ ok, sessionId }` |
| GET | `/projects/:slug/logs` | `logs:read` | `?after&limit&cursor&source&buildId&deploymentId&level&q`; ordered events plus a `cursor` (number) for tailing and an opaque `nextCursor` (§Pagination) |
| GET | `/projects/:slug/errors` | `project:read` | App errors (docs/APP-ERRORS.md): `?status=unresolved\|resolved\|ignored\|all&level=&environment=&release=&range=24h\|7d\|30d\|all&sort=last_seen\|first_seen\|events&assigned=me\|unassigned&q=&before=&offset=&limit=` |
| PATCH | `/projects/:slug/errors` | `project:update` | `{ ids, status }` bulk resolve/ignore/reopen |
| GET/DELETE | `/projects/:slug/errors/:id` | read / `project:update` | one issue with its events, hourly/daily counts; delete removes its events and counts |
| POST | `/projects/:slug/errors/:id/assign` | `project:update` | `{ assigneeId }` (an org member's user id, or null) → `{ issue }`; notifies the new assignee (D434). The issue view carries `assigneeId`/`assigneeName`; the detail adds `releaseLinks` (first/last release matched to deployments) and `assignees` (members, for people who can assign) |
| GET/PATCH | `/projects/:slug/errors/settings` | read / `project:update` | enable/disable, sample rate, notification toggle; the view carries the DSN |
| POST | `/projects/:slug/errors/key/rotate` | `project:update` | new public key; the old key works for 24 hours |
| POST | `/projects/:slug/errors/test` | `project:update` | send a synthetic event through the real store |
| POST | `/uploads` | `deployment:create` | `{ project, fileCount?, totalBytes? }` → presigned PUT |
| POST | `/uploads/:id/finalize` | `deployment:create` | `{ project, uploadId?, promote?, message? }`; `uploadId` must match `:id`, and the upload must belong to `project` |
| POST | `/projects/:slug/move` | `project:update` | `{ node }`; moves a deployed process/container app to another node and pins its placement there (D97). 409 for static sites, apps pinned by an attached database or private storage (move the database instead), app volumes or a persistent data dir; 422 when the target lacks budget or is not online |
| POST | `/databases/:name/move` | `database:update` | `{ node, storage?, from? }` → 202 `{ move }`; `storage` is `system`, `fast`, `bulk` or a disk on the target (default: the database's current tier, docs/STORAGE.md §2.2); stop attached apps → final backup → restore on the target → purge the old copy (D97). `from` is `dump` (default), or for a database that cannot be dumped `latest-backup` (newest good backup) or `empty` (start fresh, data discarded; the only choice for engines without backups). 409 for PITR on, a busy backup/rotation/credential task, a dump of a database or node that is down, a non-dump move of a running database with backups, or attached apps with app volumes or a data dir. Services attached apps also use that stay behind come back in `move.warnings`. `move.operationId` is the flow driving it (docs/FLOWS.md §6): follow it with `GET /operations/<id>?wait=…`, cancel it before the cut-over with `POST /operations/<id>/cancel` |
| POST | `/storage/:name/move` | `storage:update` | `{ node, storage?, from: "empty" }` → 202 `{ storage, from, to, projects, warnings }`; `storage` is a storage target on the target node as for databases; objects are not copied, so `from` must be `empty`. The target starts a fresh instance with the same buckets, keys and attachments; private-storage apps follow unless another service they use stays behind (listed in `warnings`); the old copy is purged (D97) |
| GET | `/databases/:name/move` | `database:read` | `{ move: DatabaseMoveView \| null }`: phase (`quiescing`, `dumping`, `restoring`, `purging`, `done`, `failed`), outcome (`moved`, `rolled_back`), source/target, attached projects, error, `operationId` (its flow run) |
| GET | `/nodes` | platform admin | any surface (session, API key, MCP) of a platform-admin user |
| GET | `/nodes/capacity` | platform admin | workload-slice budget per node (`sliceMemoryMb`, reserved, free) |
| GET | `/nodes/resources` | platform admin | server resource history (D518): `?range=1h\|24h\|7d\|30d` (default `1h`; minute buckets up to 24 h, hourly beyond) and `?node=<id>` (repeatable). Returns `{ range, history }`; `history` has `{ from, to, interval, step, nodes: [{ nodeId, name, status, cpus, points }], fleet }`, each point `{ at, cpuPercent, cpuMaxPercent, memoryUsedBytes, memoryMaxBytes, memoryTotalBytes, load1, load1Max, diskUsedBytes, diskTotalBytes }` (bucket averages and peaks; disk is the bucket's last value). Buckets without a heartbeat are absent |
| PATCH | `/nodes/:id` | platform admin **session** | any of `{ name, publicAddress (host[:port] or null), sliceMemoryMb (32–65536, ≥ reserved), sliceCpuWeight (1–10000), canBuild, dataDir, buildDir, zone, roles, labels, lanEndpoint, cpuBudgetMillis }`; agents apply it on their next pull. `zone` is the failure domain; `roles` is the set the node may run (removing a role in use is 409); `labels` are operator `key=value` pairs (`yoal.io/*` reserved); `cpuBudgetMillis` is the CPU admission ceiling (null = uncapped). `dataDir`/`buildDir` (absolute paths, `null` = default) move node storage (D48); progress is in `storage.status` on the node. Where new services go is set per kind in System → Disks & shares, not per node (docs/STORAGE.md) |
| DELETE | `/nodes/:id` | platform admin **session** | removes a worker node: its token is revoked, its disk registrations and studio sessions are dropped, and builds it claimed are requeued (`{ ok, requeuedBuilds }`). History keeps the node id. 409 for the edge node, or while projects are placed on it or workloads, databases, storage instances or app volumes still live there. Nothing on the machine changes; uninstall the agent there |
| POST | `/nodes/:id/builder` | platform admin **session** | `{ builder: boolean }`; lets the node claim git builds |
| POST | `/nodes/join-token` | platform admin **session** | `{ name?, roles? }`; single-use, 1 h; 403 for API keys / OAuth tokens. `roles` (0135) are the roles a join with it may request: the join may ask for a subset and gets 403 for more; none allows none (the node joins with its default roles). Returns `{ token, expiresAt, roles }` |
| POST | `/nodes/:id/drain` \| `/resume` | platform admin **session** | cordons the node (or uncordons it); audited as `node.drain` / `node.resume`. The failover controller then moves app copies and database replicas off it and switches primaries over (D271) |
| GET | `/nodes/:id/drain` | platform admin | `NodeDrainReport`: `{ nodeId, draining, clear, items: [{ kind, name, state: "moving"\|"waiting"\|"blocked", detail }] }`, what is still on the node and what the drain is doing about each |
| POST | `/nodes/:id/update` | platform admin **session** | asks one node to install the control plane's signed release (D99). 409 when it already runs it or its agent predates dashboard updates |
| GET | `/nodes/rollouts` | platform admin | `{ active, rollouts }`: the running or paused fleet update and the newest rollouts (`?limit`, default 20; `?cursor` → `nextCursor`) as `NodeRolloutView` (CLUSTERING §3.11, D217) |
| POST | `/nodes/rollouts/plan` | platform admin | body as below; previews the waves (`NodeRolloutPlanView`: waves with each node's groups, skipped nodes with reasons, nodes already current, warnings). Changes nothing |
| POST | `/nodes/rollouts` | platform admin **session** | starts a fleet update to the control plane's version. Body `{ strategy?: "availability"\|"rolling"\|"parallel", batchSize?, canary?, drain?, soakSeconds?, maxFailures?, nodeIds? }`; defaults from `updates` in the cluster configuration. 201 with the view; 409 when a rollout is already active or no node can be updated |
| GET | `/nodes/rollouts/:id` | platform admin | one `NodeRolloutView`; `flowId` is also readable at `/operations/flw_…` with its step log |
| POST | `/nodes/rollouts/:id/resume` | platform admin **session** | a paused rollout continues. Body `{ retryFailed?: boolean }` (default true: the failed nodes run again as the next wave; false leaves them failed). 409 unless paused |
| POST | `/nodes/rollouts/:id/cancel` | platform admin **session** | stops further waves and lifts the cordons the rollout set. Nodes already installing finish on their own. 409 once finished |
| POST | `/nodes/:id/rotate-token` | platform admin **session** | |
| POST | `/nodes/:id/edge` | platform admin **session** | makes this online node the edge; the old edge becomes a worker (D98). 409 while `YOAL_EDGE_NODE_ID` is set, for a node that is not online, or when the old edge hosts apps or data but has no public address |
| POST | `/nodes/:id/overlay` | platform admin **session** | moves a node that joined with host networking onto the managed WireGuard overlay (CLUSTERING §4.1, C1). Body `{ endpoint?: "host[:port]" }` is the underlay address other nodes dial (port defaults to the overlay listen port). Allocates an overlay address; the node's helper creates its key pair on the next reconcile and the heartbeat stores the public key. 409 when already on the overlay or the CIDR is full |
| GET | `/storage/:name/replicas` | `storage:read` | bucket replication targets and status (C9) |
| POST | `/storage/:name/replicas` | `storage:update` | `{ target }`; another node, private target |
| DELETE | `/storage/:name/replicas/:id` | `storage:update` | remove the replication intent |
| GET | `/databases/:name/replicas` | `database:read` | `{ primaryGeneration, replicas, failovers }`: streaming replicas with node, status, LSN and lag, and the promotion history (C7) |
| POST | `/databases/:name/replicas` | `database:update` | `{ node, mode?: async, storage? }` (201); `storage` is `system`, `fast`, `bulk` or a disk on that node (default: the primary's tier); Postgres only, `sync` refused; same node allowed (reads only), another node needs both on the overlay |
| DELETE | `/databases/:name/replicas/:id` | `database:update` | 202; stops it, its node purges the copy and the primary drops the slot, then the row goes |
| POST | `/databases/:name/replicas/:id/promote` | `database:update` | `{ confirm: true, acceptDataLoss? }` + `If-Match: <primaryGeneration>` (412 when stale); 202 with the failover (fencing → promoting → repointing → completed). Never MCP |
| GET | `/platform/storage` | platform admin | storage overview: `{ onboarding, defaults, tiers, nodes }`; each node lists its system disk, its disks and the candidates it reports, usable ones under **Add a disk** and the rest with a reason (docs/STORAGE.md) |
| POST | `/platform/storage/disks` | platform admin **session** | `{ node, candidate, name?, tier? }`; `candidate` is a key from the listing (`mount:<sourceKey>` or `uuid:<fs UUID>`). A mounted filesystem is registered `ready` at once; an unmounted one is mounted by UUID at `/mnt/yoal-disks/<name>` (agent capability `disk-mounts`) and turns `ready` when the node reports it. Yoal never formats |
| PATCH | `/platform/storage/disks/:id` | platform admin **session** | `{ name?, tier? }` (`fast`\|`bulk`); a tier change affects new services only |
| DELETE | `/platform/storage/disks/:id` | platform admin **session** | unregister a disk; 409 while anything is stored on it, or for a share's disk (unmount the share instead). A disk Yoal mounted is unmounted by its node; its files stay |
| POST | `/platform/storage/disks/:id/profile` | platform admin **session** | benchmark the disk (seq MB/s, 4 KiB IOPS, sync-write latency) → 202; the result lands on the disk (`profile`) |
| GET | `/platform/storage/pools` | platform admin | disk pools (docs/POOLFS.md §7, D268): `{ enabled, pools, candidates }`; each pool with members (role, mode, network, address, disks, last status), state, version, `upgradeTo` and the last speed tests |
| POST | `/platform/storage/pools` | platform admin **session** | `{ name, tier?, tiering?, minFreeGb?, members: [{ nodeId, role: primary\|replica\|witness, mode?: sync\|async, network?: overlay\|private, diskIds }], externalWitness?: { name, host } }` → 201. 409 while `DISK_POOLS` is off. One primary, at most one witness (a member or an external one, which needs two storage members); `sync` needs a private network shared with the primary |
| GET | `/platform/storage/pools/:id` | platform admin | one pool (id or name) |
| PATCH | `/platform/storage/pools/:id` | platform admin **session** | `{ tier?, tiering?, minFreeGb?, members?, externalWitness?: { name, host } \| null, upgrade? }`; the primary node never changes; a disk left out of a member that stays is **drained** first (`draining`, progress under the member's `disks[].drain`) and leaves once empty; a real change restarts each member's daemon |
| DELETE | `/platform/storage/pools/:id` | platform admin **session** | stop the pool on every member; 409 while anything is stored on it. Files stay on each disk under `yoal/pool/<id>/` |
| GET | `/platform/storage/pools/:id/witness` | platform admin **session** | the external witness's setup: `{ name, listen, version, downloads: [{ arch, url }], token, unit, script }`. Carries the pool token; audited (`storage.pool.witness.setup`). 409 without an external witness |
| POST | `/platform/storage/pools/:id/follow` | platform admin **session** | after a failover: move the pool's disk and what is stored on it (databases, object storage, queues, app volumes, their apps) to the member that holds the lease; `{ from, to, databases, storage, queues, volumes, workloads, skipped }`. 409 when nothing needs moving or something on it is mid-move (POOLFS §7.6) |
| POST | `/platform/storage/pools/:id/bench` | platform admin **session** | `{ kind: 'disk' }` or `{ kind: 'net', fromNodeId, toNodeId }` → 202; one test per pool at a time, results under `benches` |
| PUT | `/platform/storage/defaults` | platform admin **session** | `{ defaults: [{ kind: databases\|object-storage\|brokers\|app-volumes\|builds\|site-data, target: system\|fast\|bulk }] }`. The target each create form preselects (and the API uses when `storage` is omitted); a kind with no default uses the system disk. Never moves existing services |
| POST | `/platform/storage/onboarding` | platform admin **session** | `{ state: done\|skipped }` |
| GET/PATCH | `/platform/errors` | platform admin | Server errors (docs/SERVER-ERRORS.md): GET lists issues (`?status=unresolved\|resolved\|ignored\|all&source=&q=&before=&limit=`) with a summary and 24 hourly counts; PATCH `{ ids, status }` changes several at once (platform maintenance) |
| GET/PATCH/DELETE | `/platform/errors/:id` | platform admin | one issue with its newest 50 events and hourly/daily counts; PATCH `{ status }`; DELETE removes it with its events (platform maintenance) |
| GET/PATCH | `/platform/sentry` | platform admin | optional Sentry forwarding (docs/SERVER-ERRORS.md §6): GET returns the settings (never the auth token) and live runtime status; PATCH saves them and applies the change immediately (platform settings or maintenance) |
| GET/PATCH/POST | `/platform/direct-uploads` | GET platform viewer; PATCH and POST platform admin **session** | DNS-only hosts for large uploads (docs/EDGE.md "Direct uploads", D521). PATCH `{ registry?, storage?, uploads? }` (booleans) saves and writes the DNS records before answering; POST checks and repairs them now. All return `{ directUploads: { services, automatic, uploadHost, uploadsActive, uploadsBlocked, hosts: [{ host, service, status: direct\|proxied\|missing\|conflict\|error\|pending, managed, detail }], checkedAt } }` |
| GET | `/shares` | platform admin | cluster share registry (C3) |
| POST | `/shares` | platform admin **session** | `{ name, protocol: nfs\|smb, server, exportPath, zone?, readOnly?, credentials?: { username, password, domain? } }`; SMB credentials are sealed and never returned |
| GET/PATCH/DELETE | `/shares/:name` | platform admin **session** | read (with `mounts`), update or remove a share; server/export/mode changes and delete are refused while mounted; `credentials` rotates |
| PUT | `/shares/:name/grants` | platform admin **session** | `{ grants: [{ orgId, mode: ro\|rw, pathPrefix? }] }`; replaces the set |
| POST | `/shares/:name/mounts` | platform admin **session** | `{ node, diskName? }`: mount at `/mnt/yoal-shares/<name>` on that node. A read-write share becomes a `bulk`, network disk named `diskName` (default: the share name) once mounted; a read-only share stays a plain mount (docs/STORAGE.md §3) |
| DELETE | `/shares/:name/mounts/:node` | platform admin **session** | remove the share's disk (refused while anything is stored on it), then unmount |
| PUT/DELETE | `/shares/:name/mounts/:node/disk` | platform admin **session** | `{ diskName }` uses a mounted share as a disk (**Use as disk**); DELETE stops using it as a disk (**Stop using as disk**; refused while anything is stored on it; the share stays mounted) |
| GET | `/cluster/config` | platform admin | cluster tunables: overlay, endpoints, replicas, database/storage limits, lease, failover, scheduling, updates, ingress, steering, HA profile |
| GET | `/cluster/mesh` | platform admin | mesh mode's node pairs (CLUSTERING §4.7): mode, counts, and each pair's state (`probing`, `direct`, `relayed`), since, retry time, last handshake, and the last probe error with its time (`lastError`, `lastErrorAt`; D446) |
| PATCH | `/cluster/config` | platform admin **session** | section patches; only the keys sent change; an unknown section is rejected; keys nothing reads (HA-PLAN F6) are refused unless at their old default; the endpoint port range must have min < max and not overlap another platform range; `ha.profile` above `single` is refused while a platform dependency is a blocker (W12) |
| GET | `/ingress/status` | platform admin | ingress driver, hold-down policy and ingress-node readiness (C5) |
| GET | `/ha/status` | platform admin | the failover controller (`FailoverStatusView`): switch, lease epoch/holder, policy, per-node silence and copies, ingress record set, database promotion candidates, last 50 `failover_events` (C8) |
| GET | `/ha/preflight?profile=&steering=&certificates=` | `platform:ha` | `HaPreflightReport` (W14): every `HaCheck` (`id`, `title`, `status` pass/warn/fail/skip, `evidence`, `fix` {kind, value}, `subject`) against `profile` (default: the install's own), `ok` for its required checks, `counts`. Runs the arbiter's conditional-write probe first (cached 60 s; writes and deletes one object under `yoal/ha/preflight/`). Changes nothing. MCP `get_ha_checks`. **Changed in Wave 5:** the W12 platform view moved to `GET /ha/profile` |
| GET | `/ha/doctor` | `platform:ha` | `HaPreflightReport` with `mode: doctor`: the running install against its own profile, plus per node `nodes` (heartbeat, Caddy applied, drift), `node-capabilities` (agent version) and `headroom` (data disk). `ok` only when nothing fails |
| GET | `/doctor` | `platform:ha` | D440 `FleetDoctorReport`: `ok`, `counts`, `areas` (`nodes`, `ha`, `drain`, `updates`, `edge`, `certificates`, `backups`, `disk`, `mesh`, each with status, counts and dashboard `href`) and `checks` (`area`, `id`, `title`, `status`, `evidence`, `fix`, `href`, `subject`), worst first. Read-only |
| GET | `/ha/roles` | `platform:read` | D444 `HaRolesView`: `arbiter`, `controlStandby`, per node `control` (`primary`/`standby`/null), `databasePrimaries`, `databaseReplicas` and `changed` (moved in the last role change), `lastChangeAt` |
| GET | `/ha/init?profile=&steering=&certificates=&standbyRegion=` | `platform:ha` | `HaInitPlanView`: the plan (`flags` with exact `env` lines, `cluster` patch, `questions`, `notes`), `flagsToChange`, `settingsToChange`, `preflight`, `ready`, `blockers`. Default profile `ha`. MCP `get_ha_init_plan` |
| POST | `/ha/init` | plan: `platform:ha`; `apply: true`: platform admin **session** | `HaInitRequest` `{ profile, answers?, apply? }`. Without `apply` the same `HaInitPlanView`. With it, one `ClusterConfigService.update` (`ha.profile`, `ha.applied` and the profile's settings), audited `ha.init` → `HaInitApplyView` `{ profile, applied, auditId }`; `409` with every blocker (and the `yoal.env` lines) while a flag differs, a question is open or a required check fails. Flags are never written |
| POST | `/ha/apply-flags` | `platform:ha`, then the owner gate of every platform settings change (platform admin **session** under D129, owner of the current org) | D301. `{ profile?, planes?, answers? }` as `/ha/init`. Queues the System → Environment → Switches `configure` request for the plan's `flagsToChange` (the dashboard's HA Turn on step, same planner): the root helper writes `yoal.env`, restarts the control plane and reverts when it does not start → `202` `HaApplyFlagsView` `{ requestId, flags, set, unset, message }`. Refusals carry `error`: `not-owner` (403), `helper-unavailable` (not an installed release), `multiple-control-hosts`, `arbiter` (`CONTROL_STANDBY` before `arbiter-conditional-writes` passes), `restart-needed`, `in-flight` (409), `nothing-to-change` (400). `yoal ha init` calls it, then waits for `/readyz` and a re-plan with no `flagsToChange`. Not an MCP tool |
| GET | `/ha/verify` | `platform:ha` | D451. The last post-apply smoke test, evaluated now: `HaVerifyView` `{ id, kind (flags\|profile), state (running\|passed\|failed\|reverted), checks: [{ id, title, status, detail }], canRevert, revertSummary, startedAt, deadlineAt, finishedAt }`, or `null`. Not an MCP tool |
| POST | `/ha/verify` | profile: platform admin; flags: the owner gate of `/ha/apply-flags` | D451. `{ id }`: revert a failed run, exactly what its step changed (cluster settings, or yoal.env queued as it was, which restarts the control plane) → `202 { message }`. 409 when the run passed or was already reverted. Not an MCP tool |
| GET | `/ha/profile` | `platform:ha` | the W12 platform view (formerly `GET /ha/preflight`): the HA profile, its findings with a fix each, and the platform dependencies: store kind/bucket, registry storage mode and node, identity/mail node and movability, and each node's telemetry spool counters |
| PUT | `/ha/profile` | platform admin **session** | `{ profile: single \| ha \| ha-dr }`; a non-single profile is refused while the platform store is local, the registry's blobs are on one node, or another blocker remains (W12) |
| GET | `/ha/attachments` | `platform:ha` | every database attachment and, per node holding a copy, how it reaches the database: `mode` (`gateway`, `endpoint`, `direct`, `none`), host, port, `poolPort`, `readPort`, `upstreamNode`, `version`. No credentials. MCP `get_attachment_endpoints` |
| GET | `/ha/attachments/migrate?project=` | `platform:ha` | dry run of `yoal ha migrate attachments`: apps with attachments not on their endpoints yet, each `will-move` or `blocked` with the reason; `alreadyMoved` |
| POST | `/ha/attachments/migrate` | `platform:ha`; `apply` platform admin | `{ apply?: boolean, projects?: string[] }`; without `apply` the same dry run. With it (403 for a platform operator), each `will-move` app moves to its endpoints (`moved`) and restarts once; audited `ha.migrate-attachments` |
| GET | `/ha/ca` | `platform:ha` | the install CA: `inUse` (ENDPOINTS_GATEWAY), `authorities` (active, then a previous one still trusted), `leaves` (`issued`, `live`, `nodes`, `revoked`, `renewDue`, `onPreviousCa`, `nextExpiry`). Also in `/ha/status` as `nodeCa` while the flag is on |
| POST | `/ha/ca/rotate` | platform admin | rotate the install CA; the old one stays trusted while nodes renew. `409` while a node still holds a leaf the previous CA signed (`leaves.onPreviousCa > 0`). Audited `ha.ca.rotate` |
| GET | `/ha/drills` | `platform:ha` | node offline drills (D235): `{ running, recent, candidates, limits }`; each candidate says why it cannot be drilled, and `needsControlOptIn` when only `includeControlNode` is missing |
| POST | `/ha/drills` | platform admin **session** (`platform:settings`) | `{ node?, durationSeconds? (60–1800, default 300), includeControlNode?, confirm }`; without `node` a random eligible node. `confirm` is the node's name, or `random` without `node`; `422` without it (Wave 5 review). `201` with the `NodeDrillView`; `409` while one runs or when the node is ineligible |
| GET | `/ha/drills/:id` | `platform:ha` | one drill with `observations`: start → marked offline, end → first heartbeat, failover events in the window (≤ 50) |
| POST | `/ha/drills/:id/cancel` | `platform:ha` | ends a running drill; the agent sees it on its next poll (≤ 5 s) |
| GET | `/ha/drills/catalogue` | `platform:ha` | `HaDrillCatalogueView` `{ scenarios }`: every scenario with family, resource kind, `destructive`, `confirmation`, `availability` (fleet/lab) and why, flags, `minHaLevel`, `bound`, `recordsIn` |
| POST | `/ha/drills/run` | `platform:ha`; a destructive scenario needs a platform admin **session** | `HaDrillRunRequest` `{ scenario, resource, confirm?, durationSeconds?, drillDatabase?, includeControlNode? }`; the control plane's host is `409` without `includeControlNode`; a database is resolved in the caller's org → `201` `HaDrillRunView`. `409` for a lab-only scenario, a missing flag or a resource below its HA level (§10); `422` without the typed name. `node-offline`/`ingress-offline` start a D235 drill and `database-failover` a W11 drill (`recordId`); every run is a `ha_drills` row, audited `ha.drill` |
| POST | `/ha/drills/all` | `platform:ha` | `HaDrillAllRequest` `{ targets: [{ kind, resource, drillDatabase? }], confirm? }` → `HaDrillAllView` `{ runs, skipped: [{ scenario, reason }], passed }`. Runs only fleet, non-destructive, untyped scenarios, one at a time; a refusal becomes a skip with its reason |
| GET | `/ha/drills/runs?limit=` | `platform:ha` | `{ runs: HaDrillRunView[] }`, newest first (1–200, default 50); handed-off runs read their D235/W11 record live. MCP `list_ha_drills` |
| GET | `/ha/drills/runs/:id` | `platform:ha` | one `HaDrillRunView` |
| PATCH | `/ha/placement` | platform admin **session** | `{ identityNode?, mailNode? }` (node id/name, or `null` to clear the pin); moves identity or mail and re-renders desired state (W12) |
| GET | `/scheduling` | platform admin | fleet capacity (`SchedulingView`): per node the admission ceiling, reserved and live memory, CPU, copies and how many may move; every copy with the reason it is pinned, if any; and the moves a rebalance would make (D214) |
| POST | `/scheduling/rebalance` | platform admin; `apply: true` needs a dashboard session | body `{ apply?, strategy? }`. Previews by default; with `apply` it starts the moves and returns `{ applied, plan, moved, skipped }` |
| POST | `/projects/:slug/reschedule` | `project:update` | body `{ node? }`. Moves a single-copy app to the named node or the scheduler's choice, without pinning its placement; returns `{ project, from, to, mode: surge \| restart }`. `409` names what pins the app |
| GET | `/projects/:slug/scaling` | `deployment:read` | how the app is scaled (`ScalingView`): copies with node, status, release and usage, mode and what blocks scaling out, room on the fleet, a rollout, the autoscaling policy with its last decision, and scale events ([SCALING.md](./SCALING.md)) |
| POST | `/projects/:slug/scale` | `project:update` | body `{ replicas }`. Places or removes copies at once, with no deploy; returns `{ project, from, to, added, removed }`. `422` names each node and why it cannot take a copy |
| PUT | `/projects/:slug/scaling` | `project:update` | the autoscaling policy `{ enabled, min, max, metric: cpu \| memory \| requests, target, scaleDownMinutes }`; returns the `ScalingView` |
| POST | `/projects/:slug/rollout/resume` | `deployment:create` | retry a paused rollout |
| POST | `/projects/:slug/relocate` | `project:update` | body `{ node? }`. Move a single-copy app with its app volumes; the app is stopped for the copy. `202` with a `RelocationView` |
| GET | `/projects/:slug/relocation` | `deployment:read` | `{ relocation }`: the latest move with data, or null |
| POST | `/projects/:slug/relocation/cancel` | `project:update` | stop a move before its switch; the app starts again where it was |
| GET | `/links` | platform admin | every ordered pair of overlay nodes (`LinkMapView`): path, latest round trip and loss, and the last link test (D216) |
| POST | `/links/test` | platform admin, dashboard session | body `{ from?, to?, seconds?, streams? }`: one pair, one node against the rest, or every pair once. `202` with `{ queued, skipped }` |
| GET | `/topology` | platform admin | zones, nodes, roles, labels, hardware, disks (`{ id, name, tier, mountPath, sizeBytes, freeBytes, remote }`) and placement counts (C0) |
| GET | `/topology/blast-radius?node=<id>` or `?zone=<name>` | platform admin | what an outage of that node or zone would take down: items and summary counts (C0) |
| GET | `/audit/export` | `project:read` | `?format=ndjson\|csv` plus the filters above (no `limit`/`cursor`) → a download of every matching entry, newest first, streamed a page at a time, at most 100,000 (a cut-off export ends with a `truncated` line). CSV cells are quoted and guarded against formula injection. Audited as `audit.export` (D436) |
| GET | `/audit` | `project:read` | `?limit&action&resource&actor&from&to&cursor` → `{ entries, nextCursor }`; `actor` is a user id (D436); `from`/`to` are a date, ISO time or epoch ms (a date as `to` covers the whole UTC day); `cursor` is the previous `nextCursor`; ≤ 200 a page |
| GET/POST | `/log-drains` | `logs:read` / org owner or admin | list `{ drains, canEdit }`, or create (`logDrainCreateSchema`) → `{ drain, signingSecret }` (webhook secret returned once); `allowPrivateNetwork` needs a platform admin **session** (DESIGN §8) |
| GET/PATCH/DELETE | `/log-drains/:id` | `logs:read` / org owner or admin | read, update (`logDrainUpdateSchema`; `headers` replaces all, `null` clears; `rotateSigningSecret` → new secret once) or delete |
| POST | `/log-drains/:id/test` | org owner or admin | send one test line → `{ result: { ok, status, message } }`; counters and cursors untouched |
| GET | `/secrets` | `secret:read-metadata` | values never returned; every live version. `?projectId=<id>` lists one project's own secrets (permission checked on that project), `?scope=org` the organisation-wide ones (D333) |
| POST | `/secrets` | `secret:create` (new name) / `secret:update` (new version of a live name) | `{ name, value, projectId?, type? }`; versions count per scope, a project secret shadows the org's (D88); `projectId` must be in the org. Audited as `secret.create` / `secret.update`, never with the value |
| DELETE | `/secrets/:id` | `secret:delete` | |
| POST | `/cli/token` | `apiKey:create` | exchange a one-time CLI login code + PKCE verifier for an API key |
| GET/POST | `/projects/:slug/environments` | `project:read` / `project:update` | list or create a named environment |
| PATCH/DELETE | `/projects/:slug/environments/:env` | `project:update` | rename/access (`{ name?, access?, password? }`; the environment's own password, kept when omitted) or remove (production is built in) |
| POST | `/projects/:slug/environments/:env/promote` | `deployment:promote` | `{ deploymentId }`; moves only that environment's pointer (production also re-points a process/container workload) |
| GET/PATCH | `/projects/:slug/previews/settings` | `project:read` / `project:update` | "Preview pull requests" (D400): `{ enabled?, watchPaths?, allowBots?, allowForks?, branchDatabases?, maxBranchDatabases?, idleStopSeconds? }`; omitted fields keep their value. The view adds `strategy` (`environment` / `app` / `unsupported`), `unsupportedReason`, `hasGitSource` |
| GET | `/projects/:slug/previews` | `project:read` | `{ previews }`, newest first; `?closed=0` hides closed ones |
| GET/DELETE | `/projects/:slug/previews/:number` | `project:read` / `project:update` | one pull request preview; DELETE tears it down now (environment or preview app, deployments, branch databases); the next push builds it again (D406) |
| GET/PUT/DELETE | `/projects/:slug/workload` | `deployment:read` / `project:update` | tier 2/3 runtime spec for the project. `idleStopSeconds` (process only; needs `socketActivation`, HTTP ingress and one replica; 0 or absent = always on) scales the app to zero after that many seconds without a request (D121) | The view carries `image` and `imageDigest` (the digest the running deployment is pinned to, D145; null when it runs a tag)
| POST | `/projects/:slug/deploy-image` | `deployment:create` + `project:update` | `{ image, promote?, message?, environment? }` → `201 { deployment, workload }`. Container projects only: keeps the rest of the spec, sets `image`, deploys a one-file `yoal-image.json` release and pins the tag to its digest (D145) |
| GET/POST | `/registry/credentials` | `image:pull` / `image:credentials` | registry logins for external registries (D146). POST `{ name, registry, username, password }` → `201 { credential }`; one per registry host per org (Docker Hub aliases fold into `docker.io`); the password is write-only |
| PATCH/DELETE | `/registry/credentials/:name` | `image:credentials` | `{ registry?, username?, password? }`; delete leaves running containers alone |
| GET/PATCH | `/registry` | `image:pull` / platform admin **session** | the platform registry: `{ enabled, host, node, status, engine, version, keepTags, realm, s3: { mode, endpoint, bucket, region, storage } }`; PATCH `{ enabled?, node?, host?, keepTags?, memoryMb?, mirrors?, signatures?: off\|warn\|enforce, cosignKeys?: [pem], cveScanning?, s3?: { mode: 'managed', storage?, bucket? }\|{ mode: 'external', endpoint, bucket, region?, accessKeyId, secretAccessKey, cacheUrl? }\|null }` (D154, D159, D210) |
| GET | `/registry/repositories` | `image:pull` | the org's repositories (created on first push) with the last tag, digest and push time |
| GET/DELETE | `/registry/tags?repository=<org>/<name>[&tag=]` | `image:pull` / `image:delete` | tags of a repository (deployment pins hidden); DELETE removes one tag |
| PATCH | `/registry/repositories` | `image:push` + `deployment:create` | deploy on push: `{ repository, project: slug\|null, tag? (latest) }` (D157) |
| GET | `/registry/scan?repository=<org>/<name>&reference=<tag\|sha256:…>` | `image:pull` | Trivy summary and the 50 most severe CVEs; 400 while CVE scanning is off (D159) |
| GET/POST | `/registry/trusts` | `image:pull` / `image:credentials` | GitHub Actions OIDC trusts: `{ githubRepository: owner/repo, ref?: glob, repository: <org>/<name>\|<org>/*, push? }` (D158) |
| DELETE | `/registry/trusts/:id` | `image:credentials` | remove a trust |
| GET | `/api/registry/token` (not under `/api/v1`) | Basic: any user + `yoal_` API key, a per-workload login, a job token, a GitHub/GitLab OIDC token, or a Yoal workload/STS token (also accepted as `Bearer`) | the Docker token realm (D155): `?service=<host>&scope=repository:<org>/<name>:pull,push` → `{ token, access_token, expires_in, issued_at }`; the grant is intersected with the caller's `image:*` permissions in its own org and the token's restriction |
| GET | `/projects/:slug/container/targets` | `container:inspect` | container projects (D127): one entry per replica, `{ replica, nodeId, nodeName, desiredId }`. Every console call takes `?replica=<n>` for a multi-copy workload |
| GET | `/projects/:slug/container/inspect` | `container:inspect` | `{ targets, container }`: state, unit restarts, image and digest, entrypoint/command, env **names**, ports, networks, mounts, sandbox flags, raw counters (`stats`: CPU µs, memory/peak/limit, OOM kills, PIDs, net and block bytes, `sampledAt`; rates are the difference of two calls) and processes |
| GET | `/projects/:slug/container/files?path=` | `container:files` | `{ listing }` of one directory, symlinks resolved inside the container, ≤ 2,000 entries (`truncated`). 403 for the secrets dir and tmpfs, 409 while the container is not running |
| GET | `/projects/:slug/container/files/preview?path=` | `container:files` | `{ preview }`: text up to 1 MiB, else `content: null` with `reason` `binary` or `too-large`. Audited (`container.files.read`) |
| GET | `/projects/:slug/container/files/download?path=` | `container:files` | the file's bytes as an attachment, no size cap. Audited (`container.files.download`) |
| POST | `/projects/:slug/container/exec` | `container:exec` (people and API keys, never MCP) | `{ shell?: auto\|/bin/bash\|/bin/sh\|/bin/ash, user?: default\|root, cols?, rows? }` → `{ exec: { execId } }`. Audited (`container.exec.open`) |
| GET | `/projects/:slug/container/exec/:execId/stream` | `container:exec` | SSE: `data` events carry base64 output with the byte offset as `id`; one `exit` event (`{ code }`) ends it. `Last-Event-ID` or `?after=` replays what the node still holds (256 KiB) |
| POST | `/projects/:slug/container/exec/:execId/input` · `/resize` | `container:exec` | raw input bytes (≤ 64 KiB) · `{ cols, rows }`. A shell is bound to the person who opened it |
| DELETE | `/projects/:slug/container/exec/:execId` | `container:exec` | hang up the shell and everything it started |
| POST | `/projects/:slug/container/restart` | `project:update` | restart every replica through desired state (`{ ok, generation }`); open shells close |
| GET | `/cloud-shell` | `cloudShell:use` | the caller's own cloud shell (D236, [CLOUD-SHELL.md](./CLOUD-SHELL.md)): `{ enabled, shell: { id, status, node, diskMb, memoryMb, cpus, idleMinutes, home, image, cliSignedIn, startedAt, lastActiveAt, stopsAt, message, pending, createdAt } \| null, settings, nodes, limits }`; `nodes` are the compute nodes with free disk/memory and whether a new shell may go there |
| GET · PUT | `/cloud-shell/settings` | `cloudShell:use` (+ a signed-in person to change) | the caller's choices `{ nodeId (null = automatic), diskMb (256–8192, ×256), memoryMb (256–4096, ×128), cpus (1–4), idleMinutes (5–240) }`; PUT takes any subset → `{ settings }`. They apply at the next start; a bigger disk grows then; a smaller disk or another node applies after a reset (`shell.pending` says which). Audited (`cloud_shell.settings`) |
| POST | `/cloud-shell/start` · `/stop` · `/reset` | `cloudShell:use` + a signed-in person | start (picks a node the first time; mints the CLI key) → `{ shell }`; stop (disk kept, key revoked) → `{ shell }`; reset (stop and delete the disk) → `{ reset }`. Audited (`cloud_shell.*`). The terminal itself is `/cloud-shell/console/exec…` on the dashboard origin, with the container console's shapes |
| POST | `/projects/:slug/function/invoke` | `deployment:create` | Test request (D124), run on the function's node straight to its host: `{ method? (default GET), path? (default /, not under /__yoal/), headers?, body? }` → the node-task answer above with result `{ status, statusText, headers: [name, value][], encoding, body (≤ 256 KiB), size, truncated, durationMs, coldStart }` |
| POST | `/projects/:slug/function/scheduled` | `deployment:create` | `{ cron }` (one of the active deployment's crons) runs `scheduled()` now → result `{ status, error, durationMs, coldStart }` |
| GET | `/projects/:slug/function` | `deployment:read` | Functions view (D110): main module, compatibility date/flags, resolved bindings (no secret values), assets and `run_worker_first`, idle stop and the pinned workerd version. 404 when the project is not a function. A deploy of a bundle containing `yoal-function.json` validates it against the org; unsupported binding types and cron triggers fail with the phase that will serve them |
| GET | `/projects/:slug/runners` | `deployment:read` | GitHub Actions runner pool as GitHub reports it (`null` for other projects); `error` is set when GitHub cannot be reached (docs/RUNNERS.md) |
| GET | `/templates` | `project:read` | first-party app templates and their form fields (plan 21) |
| GET | `/templates/:id` | `project:read` | one template |
| POST | `/templates/:id` | `project:create` + `project:update` + `deployment:create` (+ `secret:create` when a credential is pasted) | `{ values }`; creates the project, its secrets, the workload spec and the first deployment in one step. Returns `{ project, deployment, secrets }` where `secrets` lists names only. A failure purges the half-made project |
| GET/POST | `/projects/:slug/volumes` | `project:read` / `project:update` | app volumes (plan 07); create takes `{ name, sizeMb?, storage?, singleWriter? }` (`storage`: `system`, `fast`, `bulk` or a disk name; default: System → Disks & shares) and returns `AppVolumeView` with `disk` and no host path |
| GET/PATCH/DELETE | `/projects/:slug/volumes/:name` | `project:read` / `project:update` | get, grow/rename, or soft-delete (refused while attached; data kept 7 days) |
| POST/DELETE | `/projects/:slug/volumes/:name/attach` | `project:update` | `{ workload, environment?, mountPath, readOnly? }` / `{ workload, environment? }`; a second read-write mount on a single-writer volume is a 409 |
| GET/PUT/DELETE | `/projects/:slug/git` | `build:read` / `build:create` | git source, branch, build/output dirs, webhook secret |
| GET/POST | `/projects/:slug/builds` | `build:read` / `build:create` | build history (`?limit&cursor&log=full` → `{ builds, nextCursor }`) or enqueue `{ ref?, promote? }` |
| GET | `/projects/:slug/builds/:id` | `build:read` | build status + full log |
| POST | `/projects/:slug/builds/:id/cancel` | `build:cancel` | |
| GET | `/domains` | `domain:read` | `?project=<slug>` to scope |
| POST | `/domains` | `domain:create` | `{ project, hostname, redirectWww? }`; returns the TXT record to create |
| GET/DELETE | `/domains/:id` | `domain:read` / `domain:delete` | deleting also removes managed Cloudflare records |
| POST | `/domains/:id/check` | `domain:read` | re-check TXT/address records and report drift. Status: `pending` → `verified` (TXT found) → `active` (an edge heartbeat reports a valid certificate); never-verified domains become `failed` 72 h after creation. The maintenance sweep re-checks pending domains every 10 min and failed ones every 6 h |

## Managed databases

Org-owned PostgreSQL run as tier-3 containers ([DATABASES.md](./DATABASES.md), D55–D61). Names
follow slug rules and are unique per org. Responses carry a `DatabaseView` (status, node, limits,
`sizeBytes`, `attachments`, the latest top-50 `tables` snapshot, `deletedAt`/`purgeAt`) and never
contain credentials, except `/credentials` and `/public-url`.

The studio workspace's own calls (`POST /databases/:name/studio/api/:op` for `tree`, `describe`,
`browse`, `run`, `explain`, `apply` and `value`) are dashboard-only: they need the platform session
cookie and an open studio session, refuse API keys, and are not part of the public API. Their
wire protocol is versioned in `packages/studio/src/protocol.ts` and may change between releases.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/databases` | `database:read` | `?includeDeleted=1` adds the trash → `{ databases }` |
| POST | `/databases` | `database:create` (+ `project:update` with `project`) | `{ name, engine?, version? (16\|17), placement? (auto\|edge\|node id), memoryMb?, cpus?, storageMb?, storage? (`system`, `fast`, `bulk` or a disk name; default: the kind's default from System → Disks & shares, docs/STORAGE.md §2.2), project?, envPrefix?, extensions?, pooler? }` → `201 { database }`. Placement is resolved once; with `project` it follows the project's node and the attachment is created in the same call |
| GET | `/databases/:name` | `database:read` | `?includeDeleted=1` to read a trashed one → `{ database }` |
| PATCH | `/databases/:name` | `database:update` | any of `{ memoryMb, cpus, storageMb, version, extensions, pooler }`; more memory re-checks admission; `version` moves forward in place for engines that allow it (409 on a downgrade, a PostgreSQL major or MongoDB) → `{ database }` |
| DELETE | `/databases/:name` | `database:delete` | soft delete, restorable 7 days; 409 while projects are attached → `{ database }` |
| DELETE | `/databases/:name?purge=1` | `database:delete` | trashed databases only: the node removes the data, then the row goes → `{ ok: true }` |
| POST | `/databases/:name/restore` | `database:delete` | re-checks admission; 409 once a purge was requested → `{ database }` |
| GET | `/databases/:name/credentials` | `database:credentials` | `{ credentials: { url, host, port, username, password, databaseName, note } }`; loopback URL on the database's node; `cache-control: no-store`; every read is audited. Not available over MCP (D58) |
| GET | `/databases/:name/public-url` | `database:read` + `database:credentials` | decrypts the operator-managed public URL → `{ publicUrl: { url, updatedAt, updatedBy } }`; `cache-control: no-store`; audited as `database.public-url.reveal`. Metadata (`configured`, `updatedAt`) is in the normal view; the URL never is |
| PUT | `/databases/:name/public-url` | `database:update` | `{ url }` (`postgres://` or `postgresql://`) → `{ publicUrl }` metadata; the URL is sealed with the org key and replaces any previous value |
| DELETE | `/databases/:name/public-url` | `database:update` | clears the sealed URL → `{ publicUrl }` metadata |
| GET | `/databases/:name/public-access` | `database:read` | public access from outside Yoal (D241, DATABASES §19) → `{ publicAccess }`: `enabled`, `status` (`disabled`/`pending`/`active`/`degraded`/`unsupported`), `statusDetail`, `protocol`, `host`, `port`, `rules[{ cidr, label }]`, `allowAnywhere`, `anywhereAvailable`, `credentials[{ id, role, username, usable }]`, `maxConnections`, `expiresAt`, enabled/updated/disabled metadata, `connectionTemplate` (password placeholder), per-ingress `nodes[]` and the last 50 refusals `events[]`. No secret |
| PUT | `/databases/:name/public-access` | `database:expose` (step-up; never MCP) | `{ rules: [{ cidr, label? }] (1–50), allowAnywhere?, credentials?: [dbc_… or owner/app/readonly/backup] (Postgres: 1–20), expiresAt?: ISO \| null (≤ 1 year), maxConnections?: 1–500 (20) }` → `{ publicAccess }`; enables or replaces the whole configuration. Private, loopback, link-local, reserved and overlay ranges, host bits and prefixes shorter than /8 (IPv4) or /32 (IPv6) are refused; `allowAnywhere` needs `YOAL_FEATURE_DB_PUBLIC_ANYWHERE`. MySQL/MariaDB → 422. Audited `database.public-access.enable`/`.update` |
| DELETE | `/databases/:name/public-access` | `database:update` | turns public access off (listeners close on the next converge; the port is kept) → `{ publicAccess }`; audited `database.public-access.disable` |
| GET | `/databases/:name/metrics` | `database:read` | `?from&to` (ISO or epoch ms; default the last hour) `&interval=1m\|1h` (default `1m`, `1h` when the range exceeds 48 h; `1m` over 48 h is rejected; ranges ≤ 92 days) → `{ points, interval }`. Counters are per bucket |
| GET | `/databases/:name/logs` | `database:read` + `logs:read` | `?after&limit&level&q` → `{ events, cursor, hasMore }`; the agent drains the unit journal into `service_log_events` |
| GET | `/databases/:name/backups` | `database:read` | `{ backups }` (size, SHA-256, status, verified restore) |
| POST | `/databases/:name/backups` | `database:update` | `{ pinned? }` → `202 { backup }`; the node streams a `pg_dump -Fc` to the object store |
| GET/DELETE | `/databases/:name/backups/:id` | `database:read` / `database:delete` | one artifact; delete removes the object first |
| POST | `/databases/:name/backups/:id/restore` | `database:create` (+ `project:update` with `project`) | `{ name, placement?, memoryMb?, cpus?, storageMb?, storage?, project?, envPrefix? }` → `202 { database }`; restore always creates a new database and verifies it |
| GET/PATCH | `/databases/:name/backup-policy` | `database:read` / `database:update` | `{ enabled, schedule (five-field UTC cron), retentionDays, target? (backup target id or name; null follows the defaults, D255) }`; the summary adds `target` (where the next dump goes, and why) and `targetIsOwn` |
| GET/PATCH | `/databases/:name/pitr` | `database:read` / `database:update` | `YOAL_FEATURE_PITR` ([PITR.md](./PITR.md)). `{ pitr }` with archive health, last base backup and `recoverableFrom`/`recoverableTo`/`windowCheckedAt`; PATCH `{ enabled, target? }` (PostgreSQL 18 standard only; enabling queues the first full base backup; `target` keeps the repository on that backup target, fixed while PITR is on, D255). The status adds `target` |
| POST | `/databases/:name/pitr/backups` | `database:update` | `{ type: full\|diff\|incr }` → `202 { task }`; 409 while one is queued |
| POST | `/databases/:name/pitr/restore` | `database:create` | `{ name, targetTime (ISO with offset), memoryMb?, cpus?, storageMb?, storage? }` → `202 { database }` on the source's node; 400 outside the recoverable window |
| GET/POST | `/databases/:name/rotate` | `database:read` / `database:credentials` + `database:update` | `{ role: owner\|monitor }` → `202 { rotation }`; the node applies ALTER ROLE before the secret swaps |
| POST | `/databases/:name/restart` | `database:update` | `{ target: "database"\|"pooler" }` → `202 { database, target }`; database restarts the container and pooler, pooler restarts only PgBouncer |
| GET | `/databases/:name/studio` | `database:console` | the caller's native studio session (D96) → `{ studio: { sessionId, active, readOnly, expiresAt, idleMinutes, lastUsedAt, path, principal, principalError } }`; interactive users only, never the token |
| POST | `/databases/:name/studio` | `database:console` (+ `database:update` when `readOnly: false`) | `{ readOnly? (default true), ttlMinutes? (5–480, default 60), idleMinutes? (5–240, default 15) }` → `201 { studio }`; opens or extends the caller's session; never restarts the database. A read-only session connects as the database's read-only principal (`principal` says when it is `ready`) |
| DELETE | `/databases/:name/studio` | `database:console` | closes the caller's session now → `{ studio }` |
| POST | `/services/restart` | `database:update` and/or `storage:update` by scope | `{ scope: "all"\|"databases"\|"storage", databases?, storage? }` → `202 { restarted, skipped }` |
| POST | `/services/backup-databases` | `database:update` | queues a backup for every live database → `202 { queued, skipped }` |
| GET/POST | `/backup-targets` | `database:read` / `database:update` (platform admin with `?platform=1`) | list → `{ targets }`; create a local, S3, Azure or GCS target → `201 { target, credentials }` ([BACKUPS.md](./BACKUPS.md)) |
| GET/PATCH/DELETE | `/backup-targets/:id` | `database:read` / `database:update` | one target; DELETE `?force=1` keeps its backups listed as unavailable and clears defaults and resource choices naming it |
| POST | `/backup-targets/:id/test` | `database:update` | probe and record status → `{ result }` |
| GET/PUT | `/backup-targets/defaults` | `database:read` / `database:update` (platform admin with `platform: true`) | `{ defaults, effective }`: the org and platform defaults and where each service's next backup goes; PUT `{ service: all\|databases\|pitr\|app-volumes\|kubernetes, target \| null, platform? }` (D255) |
| GET | `/projects/:slug/databases` | `database:read` | `{ attachments }` with the env names each one injects |
| POST | `/projects/:slug/databases` | `database:update` + `project:update` | `{ database, envPrefix? (UPPER_SNAKE, default DATABASE) }` → `201 { attachment, warning }`. The project gets `<PREFIX>_URL`, `_HOST`, `_PORT`, `_USER`, `_PASSWORD`, `_NAME` at activation and restarts; `warning` says when it must be redeployed onto the database's node (same node only, D56) |
| DELETE | `/projects/:slug/databases/:name` | `database:update` + `project:update` | detach; the app re-activates without the variables → `{ ok: true }` |

**MCP tools.** `list_databases` (`includeDeleted?`), `get_database` (the view plus a `lastHour`
summary: latest size vs the storage budget, connections vs `max_connections`, commits/min,
cache hit ratio), `create_database` (same input as `POST /databases`; step-up adds
`project:update` only when `project` is given), `attach_database` (`{ project, database,
envPrefix? }`), `detach_database` (`{ project, database }`) and `delete_database` (soft delete,
confirmed by multi-round-trip input bound to the database, refused before prompting while
attached; 2025-era clients get a dashboard link). There is **no credentials tool and no purge**
over MCP (D58, D53). Guide: `yoal://guides/databases`.

**CLI.** `yoal db list [--all]`, `create <name> [-p <project>] [--prefix P] [--version 16|17]
[--placement …] [--memory 256M] [--cpus 1] [--storage 10G]`, `info <name>` (status, node, size
vs budget, attachments, top tables), `attach|detach <name> -p <project> [--prefix P]`,
`delete <name>` (asks; `--yes`), `restore <name>`, `purge <name>` (type the name, or `--yes`),
`credentials <name>` (prints the URL; `--json` prints everything). All accept `--json`.

## Managed object storage

Org-owned S3-compatible storage (RustFS) run as tier-3 containers ([OBJECT-STORAGE.md](./OBJECT-STORAGE.md),
S1–S10). Instance names follow slug rules (3–40 chars, no `--`) and are unique per org; bucket
names are 3–63 lowercase letters, digits and single hyphens (no dots). Responses carry a
`StorageView` (status, node, limits, `usedBytes`/`objects`, `public`/`publicUrl`,
`internalEndpoint`, `region`, `buckets`, `attachments`, `deletedAt`/`purgeAt`) and never contain
secret keys, except `/credentials`.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/storage` | `storage:read` | `?includeDeleted=1` adds the trash → `{ storage: StorageView[] }` |
| POST | `/storage` | `storage:create` (+ `project:update` with `project`) | `{ name, engine? (rustfs), version?, placement? (auto\|edge\|node id), memoryMb?, cpus?, storageMb?, storage? (`system`, `fast`, `bulk` or a disk name; default: the kind's default from System → Disks & shares, docs/STORAGE.md §2.2), public?, buckets? (names, created private), project?, envPrefix? }` → `201 { storage }`. `project` needs at least one bucket and is granted read-write on all of them; a private instance with `project` follows the project's node |
| GET | `/storage/:name` | `storage:read` | `?includeDeleted=1` to read a trashed one → `{ storage }`, including `sts` (`{ enabled, endpoint, issuer, audience, claim, rolePolicy }`) and `capabilities.sts` for the pinned RustFS build |
| PATCH | `/storage/:name` | `storage:update` | any of `{ memoryMb, cpus, storageMb, public, version }`; more memory re-checks admission; going private is refused (409) while apps on other nodes use it → `{ storage }` |
| DELETE | `/storage/:name` | `storage:delete` | soft delete, restorable 7 days; the container and public route stop; 409 while projects are attached → `{ storage }` |
| DELETE | `/storage/:name?purge=1` | `storage:delete` | trashed instances only: the node removes the data, then the rows go → `{ ok: true }` |
| POST | `/storage/:name/restore` | `storage:delete` | re-checks admission; 409 once a purge was requested → `{ storage }` |
| POST | `/storage/:name/restart` | `storage:update` | restarts the RustFS container (buckets, objects and keys stay); the node applies it on its next reconcile → `202 { storage }` |
| GET | `/storage/:name/logs` | `logs:read` (+ `storage:read` to resolve the name) | `?after&limit&level&q` → `{ events: [{ seq, ts, kind, serviceId, source, stream, level, message }], cursor, hasMore }`. Newest page without `after`; the cursor tails new lines. RustFS writes to the unit journal and the agent drains it every couple of seconds |
| POST | `/storage/:name/restart` | `storage:update` | restarts the RustFS container (buckets, objects and keys stay); the node applies it on its next reconcile → `202 { storage }` |
| GET | `/storage/:name/credentials` | `storage:credentials` | `{ credentials: { accessKeyId, secretAccessKey, region, endpoint, internalEndpoint, publicEndpoint, note } }`, the root key; `endpoint` is the public URL when public, else loopback on the node; `cache-control: no-store`; every read is audited. Not available over MCP (S6) |
| GET | `/storage/:name/keys` | `storage:read` | `{ keys }`: named S3 keys with their bucket grants, purpose, expiry and access key id; no secrets |
| POST | `/storage/:name/keys` | `storage:update` | `{ name, grants, purpose?, expiresAt? }` → 201 `{ key }`; the secret is not returned here |
| DELETE | `/storage/:name/keys/:id` | `storage:update` | revoke the key; the node removes its RustFS user on the next round → `{ key }` |
| POST | `/storage/:name/keys/:id/reveal` | `storage:credentials` | `{ key }` with the secret; `cache-control: no-store`; audited; never MCP |
| GET | `/storage/:name/metrics` | `storage:read` | same `?from&to&interval` rules as database metrics → `{ points: [{ bucket, up, usedBytes, objects, bucketCount, memoryBytes }], interval }` |
| GET | `/storage/:name/buckets` | `storage:read` | `{ buckets: [{ name, access, state (ready\|deleting\|delete-blocked), sizeBytes, objects, createdAt, statsAt }] }` |
| POST | `/storage/:name/buckets` | `storage:update` | `{ name, access? (private\|public-read) }` → `201 { bucket }`; re-creating a bucket whose delete was blocked cancels that delete. At most 200 per instance |
| PATCH | `/storage/:name/buckets/:bucket` | `storage:update` | `{ access }` → `{ bucket }`. `public-read` allows unsigned GETs of objects, not listing |
| DELETE | `/storage/:name/buckets/:bucket` | `storage:update`; with `?force=1` `storage:delete` | the node deletes it if empty (else it turns `delete-blocked`); 409 while granted to a project, or when it is known to hold objects without `force`. `force` empties it first → `{ bucket }` |
| GET | `/projects/:slug/storage` | `storage:read` | `{ attachments }` with grants, the env names each one injects and its access key id |
| POST | `/projects/:slug/storage` | `storage:update` + `project:update` | `{ storage, envPrefix? (UPPER_SNAKE, default S3), grants: [{ bucket, mode? (read\|read-write, default read-write) }] }` → `201 { attachment, warning }`. The project gets its own key as `<PREFIX>_ENDPOINT_URL`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_REGION`, `_FORCE_PATH_STYLE` (+ `_BUCKET` with one grant, `_PUBLIC_ENDPOINT_URL` when public) at activation and restarts. When the node advertises `storage-sts` and the RustFS build supports it, the key pair is replaced with short-lived STS credentials and `<PREFIX>_SESSION_TOKEN` is added; a failure falls back to the sealed static key. A private instance must share the project's node; `warning` says when it must be redeployed there |
| PATCH | `/projects/:slug/storage/:name` | `storage:update` + `project:update` | `{ grants }` replaces the grants; the key's policy changes in place → `{ attachment }` |
| DELETE | `/projects/:slug/storage/:name` | `storage:update` + `project:update` | detach and revoke the key; the app re-activates without the variables → `{ ok: true }` |
| GET | `/storage/:name/objects` | `storage:read` | `?bucket&prefix&delimiter=/&token&limit` → `{ bucket, prefix, delimiter, objects: [{ key, sizeBytes, etag, lastModified, storageClass }], prefixes, isTruncated, nextToken }`. `delimiter=/` gives the folder view; `token` continues a truncated listing (D82) |
| GET/HEAD | `/storage/:name/objects/item` | `storage:read` | `?bucket&key[&inline=1]`: GET streams the object (`content-disposition: attachment`, `etag`, `content-type`); HEAD returns the same headers without a body. Object keys travel in the query, never the path, so slashes are unambiguous |
| PUT | `/storage/:name/objects/item` | `storage:update` | `?bucket&key`, raw body. Limited to `YOAL_STORAGE_OBJECT_MAX_BYTES` (default 100 MiB); `content-type` is stored. Larger files need a presigned PUT (public instances) or the CLI |
| DELETE | `/storage/:name/objects/item` | `storage:update` | `?bucket&key` → `{ deleted, errors }`; idempotent |
| POST | `/storage/:name/objects/delete` | `storage:update` | `{ keys }` (1–1000) in one S3 DeleteObjects call → `{ deleted, errors }` |
| POST | `/storage/:name/objects/folder` | `storage:update` | `{ prefix }` creates a zero-byte folder marker ending in `/` |
| POST | `/storage/:name/objects/presign` | `storage:read` | `{ bucket, key, method? (GET\|PUT), expiresIn? (60–604800) }` → `{ url, method, expiresIn }`. **Public instances only**: private instances have no browser-reachable endpoint |

**Object transport.** The control plane reaches every instance through an internal gateway: the
edge Caddy listens on `127.0.0.1:8081` (never the public listener), and a worker exposes
host-matched routes on its WireGuard-only app port. Requests are SigV4-signed for
`s3-<id>.storage.internal`, the gateway preserves `Host`, and RustFS verifies the signature. The
root key stays sealed in the control plane; every upload, delete and folder creation is audited.
The dashboard browser (`/storage/:name/objects`) uses the same endpoints (D82).

**Storage STS is activation-only.** There is no public REST route that mints S3 credentials. On a
node advertising `storage-sts`, the workload's activation carries short-lived RustFS credentials
(`<PREFIX>_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_SESSION_TOKEN`) minted from the workload token
through `AssumeRoleWithWebIdentity`; the agent applies them to the attached app. An older agent or
RustFS build, a missing scoped policy, or a failed exchange keeps the sealed static attachment key
in the same env names, so a deploy never depends on STS being available (D201). The credentials
cache until five minutes before expiry and are dropped on revoke, detach or a grant change.

**MCP tools.** `list_storage` (`includeDeleted?`), `get_storage` (the view plus a `lastHour`
summary: bytes used vs the storage budget, objects, buckets, memory), `create_storage` (same
input as `POST /storage`; step-up adds `project:update` only when `project` is given),
`create_bucket` (`{ storage, name, access? }`), `attach_storage` (`{ project, storage,
envPrefix?, grants? }`; without `grants`, read-write on the only bucket), `detach_storage`
(`{ project, storage }`) and `delete_storage` (soft delete, confirmed by multi-round-trip input
bound to the instance, refused before prompting while attached; 2025-era clients get a dashboard
link). Object tools: `list_objects` (folder view, pagination), `presign_object` (public instances
only) and `create_object_folder`; `restart_storage` restarts the RustFS container with data and
keys intact, and `get_storage_logs` pages the container log stream. There is **no key reveal, bucket delete, object delete or purge** over MCP (S6, D82). Guide:
`yoal://guides/storage`.

**CLI.** `yoal storage list [--all]`, `create <name> [-b <bucket>]… [-p <project>] [--prefix P]
[--public] [--placement …] [--memory 512M] [--cpus 1] [--storage 10G]`, `info <name>`,
`update <name> [--memory] [--cpus] [--storage] [--version] [--public|--no-public]`,
`restart <name>`, `logs <name> [--follow] [--limit] [--level] [--q]`, `buckets [list] <name>`, `buckets create|update <name> <bucket> [--access private|public-read]`,
`buckets delete <name> <bucket> [--force]`, `attach <name> -p <project> [-b <bucket>[:read|:read-write]]…
[--prefix P]` (no `--bucket`: the only bucket, read-write), `grants <name> -p <project> -b …`,
`detach <name> -p <project>`, `delete <name>` (asks; `--yes`), `restore <name>`, `purge <name>`
(type the name, or `--yes`), `credentials <name> [--prefix AWS]` (prints the root key as env
lines; `--json` prints everything), `metrics <name> [--since 1h | --from … --to …] [--interval
1m|1h]`. All accept `--json`; `yoal s3` is an alias.

## Managed queue brokers

Docs: [BROKERS.md](./BROKERS.md) (D111). A broker is an org resource, like a database: one NATS
server (JetStream on) per broker, placed once and reachable only on its node.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/brokers` | `broker:read` | `?includeDeleted=1` adds the trash → `{ brokers: BrokerView[] }` |
| POST | `/brokers` | `broker:create` (+ `project:update` with `project`) | `{ name, engine? (nats), version? (2.12\|2.11), placement? (auto\|edge\|node id), memoryMb? (≥64, default 256), cpus? (default 0.5), storageMb? (message-store cap, default 2048), storage? (`system`, `fast`, `bulk` or a disk name; default: the kind's default from System → Disks & shares, docs/STORAGE.md §2.2), project?, envPrefix? (default NATS) }` → `201 { broker }`. Only nodes whose agent advertises the `brokers` capability are candidates; `project` places it on that project's node. 422 when `YOAL_FEATURE_BROKERS=0` |
| GET | `/brokers/:name` | `broker:read` | `?includeDeleted=1` to read a trashed one → `{ broker }` |
| PATCH | `/brokers/:name` | `broker:update` | any of `{ memoryMb, cpus, storageMb, version }`; more memory re-checks admission and the memory quota; `version` only moves forward (409 on a downgrade) → `{ broker }` |
| DELETE | `/brokers/:name` | `broker:delete` | soft delete, restorable for the trash period; 409 while projects are attached → `{ broker }` |
| DELETE | `/brokers/:name?purge=1` | `broker:delete` | trashed brokers only: the node removes the data, then the rows go → `{ ok: true }` |
| POST | `/brokers/:name/restore` | `broker:delete` | re-checks admission; 409 once a purge was requested → `{ broker }` |
| POST | `/brokers/:name/restart` | `broker:update` | restarts the container (streams are kept) → `202 { broker }` |
| GET | `/brokers/:name/credentials` | `broker:credentials` | `{ credentials: { username, password, url, host, port, connectionSnippets, note } }`; loopback URL on the broker's node; `cache-control: no-store`; every read is audited. Not available over MCP (as D58) |
| GET | `/brokers/:name/logs` | `logs:read` (+ `broker:read`) | `?after&limit&level&q` → the same page shape as `/storage/:name/logs`, `kind: "broker"` |
| GET | `/brokers/:name/metrics` | `broker:read` | `?from&to&interval` (as `/databases/:name/metrics`; default the last hour at `1m`, ranges over 48 h use `1h`) → `{ points: BrokerMetricPoint[], interval }`: connections, store used/budget, messages, pending, awaiting ack, redelivered, oldest message age, and per-bucket published / messages and bytes in and out / slow consumers. Empty without ClickHouse (D123) |
| GET | `/brokers/:name/queues` | `broker:read` | the newest stream listing the node reported (once a minute, SQLite, so it works without ClickHouse) → `{ brokerId, name, at, truncated, streams: [{ stream, queue, subjects, storage, retention, messages, bytes, maxBytes, firstAt, lastAt, consumerCount, pending, ackPending, redelivered, consumers: [{ name, pending, ackPending, redelivered, waiting, lastDeliveredAt }] }] }`. `queue` is the function queue name for `YOAL_Q_<queue>` streams, else null |
| GET | `/projects/:slug/brokers` | `broker:read` | `{ attachments: [{ brokerName, envPrefix, envNames, … }] }` |
| POST | `/projects/:slug/brokers` | `broker:update` + `project:update` | `{ broker, envPrefix? }` → `201 { attachment, warning }`; the app gets `<PREFIX>_URL/_HOST/_PORT/_USER/_PASSWORD` at activation and is placed on the broker's node at its next deploy. 409 for a duplicate prefix; 422 for static projects or services on another node (function projects attach brokers for their queues, D112) |
| DELETE | `/projects/:slug/brokers/:name` | `broker:update` + `project:update` | detach; the app restarts without the variables |

**Queue tools** (D124, [BROKERS.md §5.1](./BROKERS.md)) run on the broker's node. Each answers
`200 { task }` once the node has run it, `502 { error: "node_task_failed", message, task }` when
the node reports a failure, or `202 { task }` with a `location` to poll while it is still
running. `?wait=<seconds>` (0–25, default 20) sets how long the call holds. 409 when the broker
is not running, its node is offline, or its agent predates `node-tasks`.

| Method | Path | Permission | Notes |
|---|---|---|---|
| POST | `/brokers/:name/queues` | `broker:update` | `{ queue }` creates `YOAL_Q_<queue>` → result `{ stream, created, state }` |
| POST | `/brokers/:name/queues/:queue/messages` | `broker:update` | `{ body, contentType? (json\|text, default json), delaySeconds? (≤ 43,200), count? (1–100) }` → `{ stream, sent, seqs, durationMs, state }` |
| POST | `/brokers/:name/queues/:queue/redrive` | `broker:update` | `{ to, limit? (≤ 1,000) }` moves messages from `:queue` into `to` → `{ moved, remaining, state, source }` |
| GET | `/brokers/:name/streams/:stream/messages` | `broker:update` | `?limit (≤ 50, default 20)&from=<seq>` reads without consuming → `{ stream, messages: [{ seq, subject, time, size, headers, encoding (utf8\|base64), body, truncated }], total, firstSeq, lastSeq, nextSeq }` |
| POST | `/brokers/:name/streams/:stream/purge` | `broker:delete` | → `{ stream, purged, state }` |
| DELETE | `/brokers/:name/streams/:stream` | `broker:delete` | → `{ stream, deleted }` |
| DELETE | `/brokers/:name/streams/:stream/messages/:seq` | `broker:delete` | → `{ stream, seq, deleted, state }` |
| GET | `/node-tasks/:id` | `broker:read`, `database:read` or `deployment:read` (by target) | `?wait=<seconds>` → `{ task: { id, kind, status (pending\|running\|succeeded\|failed), target, input, result, error, createdAt, startedAt, finishedAt } }`; kept for an hour |

Nodes use `POST /api/agent/tasks/lease?wait=<s>` and `POST /api/agent/tasks/result`.

## Notification centre

Docs: [NOTIFICATIONS.md](./NOTIFICATIONS.md) (D307–D314). Every endpoint answers for the signed-in
caller only: activities they can see, notifications addressed to them, their own receipts and
preferences. Not exposed over MCP.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/inbox` | signed in | snapshot: `{ unread, notifications, notices, activities: { active, recent } }` (the stream's first event; the polling fallback) |
| GET | `/inbox/stream` | signed in | SSE: `snapshot`, then `activity`, `notification` (`{ notification, unread }`), `receipts`, `notices`; heartbeat every 15 s |
| GET | `/activities` | visibility of each activity | `?status=active\|finished\|failed\|all&source&kind&subjectKind&subjectId&mine&before&limit` (≤200) → `{ activities, next }` |
| GET | `/activities/:id` | same | `?wait=<s>` (≤25) holds until it finishes → `{ activity }` |
| POST | `/activities/:id/cancel` | the source's own check (e.g. `operation`: creator or `project:delete`) | only while `cancellable` → `{ activity }` |
| POST, DELETE | `/activities/:id/follow` | can see it | follow / stop following (notified when it finishes) → `{ activity }` |
| GET | `/activities/:id/log` | can see it | `{ lines, truncated }` when the source keeps a log (the updater's) |
| GET | `/notifications` | addressed to the caller | `?filter=inbox\|unread\|archived\|all&topic&severity&before&limit` → `{ notifications, unread, next }` |
| POST | `/notifications/read`, `/unread`, `/archive`, `/unarchive` | same | `{ ids }` (≤500) or `{ all: true }` → `{ unread }` |
| POST | `/notifications/snooze` | same | `{ ids (≤100), until (ISO, ≤30 days) }` → `{ unread }` |
| GET, PUT | `/notifications/preferences` | own | `{ topics: { <topic>: { inApp?, push?, email? } }, quietHours: { enabled, start, end, timezone } \| null, digest?: { enabled, hour, timezone } \| null, desktop, followOwn }`; required topics keep `inApp`; unknown time zones are refused (D437) → `{ preferences }` |
| POST | `/notices/:id` | own | `{ version }` hides a dismissible notice until its version changes → `{ ok: true }`; a non-dismissible one → 409 |
| DELETE | `/notices/:id` | own | shows a hidden notice again → `{ ok: true }` |

## Event notifications

Docs: [EVENTS.md](./EVENTS.md) (D122). A rule publishes one source's events into a queue on a
managed broker; a function consumes the queue.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/events` | `broker:read` | `{ rules: EventRuleView[] }` with 24-hour delivery counts, last delivery and last error |
| POST | `/events` | `broker:update` + the source's read permission | `{ source (storage\|alerts\|deployments\|database-backups), events? (default all), broker, queue, description?, enabled? }` plus the source's filter: `storage` + `bucket` (required), `prefix?`, `suffix?` for storage; `project?`; `database?`; `alertRule?` → `201 { rule }`. A storage rule restarts the instance once to switch notifications on |
| GET | `/events/:id` | `broker:read` | `{ rule }` |
| PATCH | `/events/:id` | `broker:update` | any of `{ events, prefix, suffix, queue, description, enabled }` (`null` clears a filter); the source, its resource and the broker are fixed → `{ rule }` |
| DELETE | `/events/:id` | `broker:update` | drops the rule and its undelivered events → `{ ok: true }` |
| POST | `/events/:id/test` | `broker:update` | queues one synthetic event → `202 { delivery }` |
| GET | `/events/deliveries` | `broker:read` | `?rule&status=pending\|delivered\|failed&limit` (≤200), newest first → `{ deliveries }` with each message body |

RustFS posts bucket events to `POST /api/webhooks/storage/:id` with the instance's bearer token
(not for clients). Nodes use `POST /api/agent/events/lease` and `POST /api/agent/events/ack`.

## Cron schedules

Docs: [CRON.md](./CRON.md) (D282–D289). Org-owned schedules that call a typed target; every run
is kept with its status and result. Feature flag `YOAL_FEATURE_CRON` (default on).

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/cron` | `cron:read` | `{ schedules: CronScheduleView[] }`: target with header *names*, status (`active`/`failing`/`paused`/`finished`), next run, last run, run-as |
| POST | `/cron` | `cron:create` + the target's permission | `{ name, schedule, timezone?, target, timeoutSeconds?, maxRetries?, retryOn?, concurrency?, catchUp?, pauseAfterFailures?, storeResponse?, runAs?, allowPrivateNetwork? (platform admins), enabled?, description? }` → `201 { schedule }`; a signing `http` target carries `signingSecret` once |
| GET | `/cron/:name` | `cron:read` | `{ schedule }` |
| PATCH | `/cron/:name` | `cron:update` + the target's permission | any create field but `name`; a target without `headers` keeps the stored values, `headers: {}` removes them → `{ schedule }` |
| DELETE | `/cron/:name` | `cron:delete` | the schedule and its runs; an HTTP run in flight is aborted → `{ deleted: true }` |
| POST | `/cron/:name/run` | `cron:update` + the target's permission | now, counted like a scheduled run → `202 { run }` with `location` |
| POST | `/cron/:name/test` | `cron:update` + the target's permission | now, not counted towards quotas, failures or auto-pause → `202 { run }` |
| POST | `/cron/:name/pause`, `/resume` | `cron:update` | → `{ schedule }`; resuming clears the failure count |
| POST | `/cron/:name/rotate-secret` | `cron:update` | a signing `http` schedule only → `{ schedule }` with the new `signingSecret` |
| GET | `/cron/:name/runs` | `cron:read` | `?limit` (≤ 200) `&status&cursor`, newest first → `{ runs: CronRunView[], nextCursor }` |
| GET | `/cron/runs/:id` | `cron:read` | `?wait=<s≤25>` holds until the run finishes → `{ run }` |
| POST | `/cron/runs/:id/cancel` | `cron:update` | queued: cancelled at once; HTTP in flight: aborted; a node call finishes and is ignored → `{ run }` |
| POST | `/cron/preview` | any member | `{ schedule, timezone?, count? (≤ 20) }` → `{ preview: { kind, times, local, intervalSeconds } }` |
| GET | `/cron/all` | the read permission of each kind | every timetable: cron schedules, jobs, function crons, pipeline schedules and database backups → `{ schedules: ScheduleOverviewItem[] }` |

Targets (`target.type`): `http { url, method, headers?, body?, successStatuses?, sign? }`,
`database { database, function, args?, mode? (select|call), role? }` (`database:update`),
`queue { broker, queue, body?, contentType?, delaySeconds? }` (`broker:update`),
`function { project, cron? | method, path, headers?, body? }`, `app { project, method, path, headers?, body? }`
and `job { project, job }` (`deployment:create`). Bodies may use `{{scheduledTime}}`, `{{runId}}`,
`{{attempt}}` and `{{scheduleName}}`. The `database.call` and `workload.invoke` node tasks behind
the database and app targets are cron-only; they are not queued through `/node-tasks`.

## Email

Docs: [EMAIL.md](./EMAIL.md) (D114–D120). Sending domains, credentials, suppressions and the
message log are org resources; the mail node and an org's sandbox state are platform settings.
With `YOAL_FEATURE_EMAIL=0`, configuring, creating domains or credentials, attaching and sending
return 403 `feature_disabled`, and the MCP tools are not offered.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/email` | `email:read` | `{ org: EmailOrgView (state sandbox\|active\|paused, perSecond, perDay, sentToday, bounceRate, complaintRate, windowMessages, pausedReason), settings }`; `settings` is `{ nodeId, paused, generation, mailDomain, hostnames, platformRecords }` for platform admins, else `null` |
| PATCH | `/email/settings` | platform admin **session** | `{ nodeId?: string\|null, paused?: boolean, spamFilter?: boolean }` picks (or clears) the mail node, which must advertise the `mail` capability and have a public address, pauses all sending, and turns the spam filter for received mail on or off (EMAIL.md §6.2) → `{ settings }` |
| PATCH | `/email/orgs/:orgId` | platform admin **session** | `{ state? (sandbox\|active\|paused), perSecond? (1–1000), perDay? (1–10,000,000) }`; leaving the sandbox applies the active defaults → `{ org }` |
| GET | `/email/domains` | `email:read` | `{ domains: EmailDomainView[] }`, each with its records and last check results |
| POST | `/email/domains` | `email:update` | `{ name, sending? (default true), autoDns? (default true) }`; generates the DKIM key, creates the records through Cloudflare when the zone is the platform's, then checks DNS → `201 { domain }`. 409 when the name is taken; receiving is turned on afterwards, by `PATCH` |
| GET | `/email/domains/:name` | `email:read` | `{ domain }` |
| PATCH | `/email/domains/:name` | `email:update` | `{ sending?, receiving?, replaceMx? }` → `{ domain }`. Turning `receiving` on adds the MX record: 400 while the domain is unverified, 409 `mail_node_missing`, 409 `mx_exists` when another provider receives for the domain (confirm with `replaceMx: true`), 503 `dns_unavailable`, 502 `dns_update_failed` |
| DELETE | `/email/domains/:name` | `email:delete` | removes the domain, its addresses, the mail it received and the records Yoal created → `204` |
| POST | `/email/domains/:name/check` | `email:read` | looks the records up in public DNS now; verified once DKIM is found → `{ domain }` |
| POST | `/email/send` | `email:send` | `EmailSendInput` (`from`, `to/cc/bcc` ≤ 50 in total, `replyTo`, `subject`, `text`/`html`/`raw`, `attachments`, `headers`, `tags`, `unsubscribe`, `idempotencyKey`) → `202 { id, accepted, suppressed }`. Suppressed recipients are dropped; 403 `email_paused`, 429 `rate_limited`/`daily_quota`, 422 for the other policy codes (`from_not_verified`, `sandbox_recipient`, `all_suppressed`, …) |
| POST | `/email/send-batch` | `email:send` | `{ messages: EmailSendInput[] }` (≤ 100) → `{ results }`, where `results[i]` is `{ id, accepted, suppressed }` or `{ error: { code, message } }` for `messages[i]` |
| GET | `/email/messages` | `email:read` | `?limit (≤200, default 50)&before=<ISO>&recipient=<address>&status=<event kind>`, newest first → `{ messages: EmailMessageView[] }` |
| GET | `/email/messages/:id` | `email:read` | `{ message }` with each recipient's status and last SMTP response |
| GET | `/email/suppressions` | `email:read` | `?limit (≤1000, default 100)&address` → `{ suppressions }` |
| POST | `/email/suppressions` | `email:update` | `{ address, reason? (manual\|bounce\|complaint\|unsubscribe, default manual) }` → `201 { suppression }` |
| DELETE | `/email/suppressions/:address` | `email:update` | takes the address off the list → `204` (404 when it is not on it) |
| GET | `/email/addresses` | `email:read` | sandbox recipients (EMAIL.md §4.3) → `{ addresses: EmailSandboxAddressView[] }` (`status` pending\|verified, `verifiedAt`, `sentAt`, `expiresAt`) |
| POST | `/email/addresses` | `email:update` | `{ address }` mails a 24 h single-use link through the mail node from `no-reply@<mail domain>` (platform SMTP when no mail node is set, D170) → `201 { address }`; again for a pending address sends a fresh link (429 under a minute or after 5 per link); a verified one → `200` unchanged. 409 `platform_mail_unavailable` with neither a mail node nor `YOAL_SMTP_*`, 409 `email_paused` while sending is paused, 422 `recipient_suppressed`, 409 `quota_exceeded` over 50 addresses / 10 pending, 502 `platform_mail_failed` |
| DELETE | `/email/addresses/:address` | `email:update` | → `204` (404 when unknown) |
| GET | `/email/access-request` | `email:read` | the org's latest production access request → `{ request: EmailAccessRequestView \| null }` |
| POST | `/email/access-request` | `email:update`, org owner/admin | `{ useCase (20–2000), expectedDailyVolume (1–10,000,000), website? (http/https URL) }` → `201 { request }`; 409 when active, paused or a request is pending; notifies platform admins |
| GET | `/email/access-requests` | platform admin | `?status (pending\|approved\|denied)&limit (≤500, default 100)`, pending first → `{ requests }` |
| POST | `/email/access-requests/:id` | platform admin **session** | `{ decision: 'approve', perDay?, perSecond?, note? }` moves the org to active (defaults 10,000/day, 10/s); `{ decision: 'deny', note }` keeps it in sandbox → `{ request }`; the requester is emailed. 409 when already decided |
| GET | `/email/routes` | `email:read` | receiving addresses (EMAIL.md §6.3), `?domain=<name>` → `{ routes: EmailRouteView[] }` |
| POST | `/email/routes` | `email:update` (+ `email:inbox` with `forwardTo`) | `{ address, keep? (default true), forwardTo? (≤ 5), enabled? (default true), description? }`; `*@example.com` is the catch-all. A target nobody confirmed yet is mailed a link → `201 { route, warning }`, where `warning` names links that could not be sent. 409 when the address is set up or the domain holds 200 |
| GET | `/email/routes/:id` | `email:read` | `{ route }` |
| PATCH | `/email/routes/:id` | `email:update` (+ `email:inbox` for a new target) | `{ keep?, forwardTo?, enabled?, description? }` → `{ route, warning }` |
| DELETE | `/email/routes/:id` | `email:update` | → `204`; mail it received stays until it expires |
| GET | `/email/inbox` | `email:inbox` | received mail, newest first: `?domain&recipient&search&unread=true&limit (≤200, default 50)&before=<nextBefore>`, or `&after=<nextAfter>` for only what was stored since that cursor, oldest first (not both) → `{ messages: EmailInboundView[], nextBefore, nextAfter, unread, usedBytes, limitBytes, retentionDays }`. A message has `spam`, `spamScore` (null when it was not checked) and `spamReasons`. Somebody allowed on one domain passes `domain` |
| GET | `/email/inbox/:id` | `email:inbox` | `{ message: EmailInboundDetailView }` with `messageId`, `text`, `html` (the sender's own, unsanitised) and `attachmentList`; does not mark it read |
| PATCH | `/email/inbox/:id` | `email:inbox` | `{ read }` → `{ message }` |
| DELETE | `/email/inbox/:id` | `email:inbox`, no MCP tool | → `204` |
| GET | `/email/inbox/:id/raw` | `email:inbox`, no MCP tool | the message as it arrived, a `.eml` download. 404 when it was only forwarded |
| GET | `/email/inbox/:id/attachments/:index` | `email:inbox` | one attachment, always a download |
| GET | `/email/credentials` | `email:read` | `{ credentials: EmailCredentialView[] }` (never the password) |
| POST | `/email/credentials` | `email:credentials`, not MCP | `{ name, project?, allowedFromDomains? }` → `201 { credential }` with `password` and `smtp` **once**; `cache-control: no-store`; audited |
| DELETE | `/email/credentials/:id` | `email:credentials` | revoke → `204` |
| GET | `/projects/:slug/email` | `email:read` (+ `project:read`) | `{ attachments: [{ envPrefix, envNames, username }] }` |
| POST | `/projects/:slug/email` | `email:update` + `project:update` | `{ envPrefix? (default SMTP) }` creates a project-scoped credential; the app gets `<PREFIX>_HOST/_PORT/_SECURE/_USER/_PASSWORD/_URL` at activation → `201 { envPrefix, envNames }`. 409 for a duplicate prefix |
| DELETE | `/projects/:slug/email?envPrefix=` | `email:update` + `project:update` | revokes that attachment's credential (default prefix SMTP); the app restarts without it → `204` |

MCP has `get_email_status`, `list_email_domains`, `get_email_domain`, `create_email_domain`,
`check_email_domain`, `send_email` (confirmed per message), `list_email_messages`,
`get_email_message`, `list_email_suppressions`, `remove_email_suppression` (confirmed),
`list_email_addresses`, `add_email_address` and `remove_email_address` (both confirmed). For receiving
(D540): `set_email_receiving`, `list_email_routes`, `create_email_route`, `update_email_route`,
`delete_email_route`, `list_received_emails`, `get_received_email`, `get_received_email_attachment`
and `mark_received_emails`. It has no credential, settings, org-state or access-request tools, and
none that deletes received mail.

## Docs (`/api/v1/docs`)

The user docs this platform version shipped with, the same content as MCP `search_docs` and
`read_docs` (HA-PLAN F5). Any signed-in caller; anonymous requests get `401`, so the version is not
disclosed.

| Method | Path | Returns |
|---|---|---|
| GET | `/docs` | `{ version, fingerprint, bundleFingerprint, pages, engine, sections }`, where `sections` is the table of contents (as MCP `read_docs` without a slug) |
| GET | `/docs?q=&limit=&section=` | `{ version, query, results }`, ranked sections (`limit` 1–50, default 8) |
| GET | `/docs/:slug?anchor=` | one page, or one section of it, as Markdown; `404` when either is unknown |
| GET | `/docs/bundle` | `{ version, fingerprint, bundle }`: every page split into sections, the shape `yoal docs` searches; `fingerprint` equals `bundleFingerprint` above |

`yoal docs` compares `bundleFingerprint` with its own bundle's and, when they differ, reads the
platform's bundle instead (cached by fingerprint).

## CLI browser login (`/cli/login`, `/api/v1/cli/token`)

`yoal login` (browser sign-in is the default) opens
`GET /cli/login?redirect_uri=http://127.0.0.1:<port>/callback&state=…&code_challenge=…&code_challenge_method=S256`.
The page requires a signed-in dashboard session and, on approval, redirects a one-time code to the
loopback URI. `POST /cli/token` with `{ code, codeVerifier }` verifies the PKCE challenge, redeems
the code once, and returns `{ token, platform, contentDomain }`; `token` is a normal `yoal_…` API
key for the REST API. Codes expire after five minutes and are stored hashed.

## Agent protocol (`/api/agent`)

Machine-authenticated with a node bearer token; no cookies. `POST /api/agent/join` consumes a
single-use join token and returns the node's long-lived token. A managed overlay join adds
`{ networkMode: "yoal", wireguardPublicKey }` and receives a `wireguard` block (address, CIDR, MTU,
listen port and peer list); an external/BYO join omits both and keeps `publicAddress`.

- `GET /api/agent/desired-state` — desired-state JSON; ETag `"v<version>"`; `?wait=<seconds>` long-polls
  (server cap 25). The agent sends `wait=8` to stay under Bun's default 10 s idle timeout
  (`CONNECTION_IDLE_TIMEOUT`), and re-pulls without `If-None-Match` after a failed converge so
  expired presigned release URLs are reissued. The token is checked before the wait.
- `POST /api/agent/heartbeat` — stats + actual state version every ~10 s, plus `storage` (what `yoal-storage.service` last applied) and, on a managed overlay node, `wireguard` peer health (public keys, endpoints, handshake times and byte counters).
- `GET /api/agent/drill` — `{ drill: { id, endsAt } | null }`; the only call a node makes while dark for an offline drill (D235), to see a cancel. Not a heartbeat: it never marks the node online.
- `GET /api/agent/uptime` — the uptime checks this node probes (D424): `{ checks: [{ ruleId, url, method, expectedStatus, bodyContains, timeoutSeconds, intervalSeconds }] }`, the checks whose locations include `node:<this node>`. Agents that advertise `uptime-probe` poll it every minute; on a 404 (a control plane without this route) they ask again in 10 minutes.
- `POST /api/agent/uptime` — `{ results: [{ ruleId, at (epoch ms), ok, status, latencyMs, error }] }`, up to 500 → `{ accepted }`; results for checks the node was not given are dropped, and timestamps more than five minutes off are clamped.
- `GET /api/agent/storage` — `{ dataDir, buildDir }` for the node's root `yoal-storage.service`, which re-reads the paths here instead of trusting the agent (D48).
- `POST /api/agent/telemetry` — pre-aggregated 1-minute access buckets (never raw requests), plus
  `databases` / `databaseSnapshots` and `objectStorage` / `objectStorageBuckets` samples. Database
  and storage sizes land in SQLite even when DuckDB telemetry is disabled; samples for instances
  the calling node doesn't host are dropped. → `{ ok, stored, databasesStored, storageStored }`.
- `GET /api/agent/workloads/:id/activation` — decrypted env/secret-file values for a workload
  owned by the calling node. Never cached on disk by the agent. When the node advertises
  `storage-sts`, attached storage's env carries short-lived credentials plus `_SESSION_TOKEN` and an
  `identity` block; `storageSts` lists the temporary access key ids and expiries so the agent can
  rotate them. A failed exchange leaves the sealed static key in place.
- `GET /api/agent/builds/next` — claim the oldest queued build (builder nodes only); returns the
  clone/ref/command plus a presigned upload URL.
- `POST /api/agent/builds/:id/log` and `POST /api/agent/builds/:id/report` — stream logs and report
  `building` / `succeeded` / `failed` / `cancelled`.
- `POST /api/agent/logs` — runtime log drain: `{ workloadId, cursor?, lines[] }`. The node token
  must own the workload; the server resolves its project and deployment.
- `POST /api/agent/log-records` — structured records (`nodeLogBatchSchema`): `{ target, records[], dropped? }` where
  `target` is `{ kind: "workload", workloadId }` (OTLP logs; the node must run the workload, else 403),
  `{ kind: "site", host }` (edge access records; the host resolves to the project serving it, otherwise the node's
  `edge` scope) or `{ kind: "platform", unit }` (one of the fixed platform units, else 400). → `{ ok, stored }`, plus
  `disabled: true` when the source is switched off (`PLATFORM_LOGS`) so the agent backs off. Rules, quotas and
  redaction apply as for every other append path (LOGS.md §10).
- Dashboard live logs use `GET /api/v1/logs/stream` (SSE, see [Logs Explorer](#logs-explorer)); the older
  `GET /projects/:slug/logs/stream?source=runtime|build&…` still answers. Both send `id: <cursor>` so `EventSource`
  reconnects resume without a gap.

## v2 machine endpoints

- `GET|POST /api/domains/ask?domain=<host>` — Caddy on-demand TLS authorization; 200 only for a
  verified domain on a live project. Cookieless and CSRF-exempt by design.
- `POST /api/webhooks/github/:project` — `X-GitHub-Event` + `X-Hub-Signature-256`; requires the
  project's webhook secret and queues a build for pushes to the configured branch.

## Usage and quotas

Quotas bound org and project resources; usage is read-only showback (no billing). See
[QUOTAS.md](./QUOTAS.md).

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/usage?project=<slug>&format=csv&history=1` | `project:read` | Current org/project usage, CSV export or daily points |
| GET | `/quotas?project=<slug>` | `project:read` | Org quota, or a project's base/overrides/effective limits |
| PUT/PATCH | `/quotas?project=<slug>` | platform admin (checked in core, `UsageService.setQuotas`) | Patch org quota fields or replace project overrides (`-1` unlimited; project `null` inherits) |
| DELETE | `/quotas?project=<slug>` | platform admin | Remove project overrides |

## Observability dashboards (D101)

Saved dashboards and the query endpoint behind them. Types and zod schemas are in
`packages/contracts/src/observability.ts`. Every route needs `metrics:read`.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/observability/schema` | `metrics:read` | Datasets, measures and dimensions; ClickHouse tables (SQL users only); id → name maps; `available`/`error` |
| POST | `/observability/query` | `metrics:read` | `{ query, range: {from, to}, maxDataPoints?, variables? }` → `QueryResult`. Builder queries are scoped to the caller's projects, databases and storage; `mode: "sql"` is platform-admin only (403 otherwise), runs as the read-only reader, and returns ClickHouse's message as a 400 on a bad query. 503 while ClickHouse is down |
| GET | `/observability/dashboards` | `metrics:read` | Org dashboards (summaries) |
| POST | `/observability/dashboards` | `metrics:read` | `{ title, description?, tags?, spec? }` → 201. Non-admins cannot add SQL queries |
| GET | `/observability/dashboards/:id` | `metrics:read` | Full dashboard with its spec |
| PUT | `/observability/dashboards/:id` | author, org owner/admin | Partial update; must send the `version` it was based on (stale → 409) |
| DELETE | `/observability/dashboards/:id` | author, org owner/admin | |
| GET | `/observability/dashboards/:id/snapshots` | author, org owner/admin | `{ snapshots }`: the dashboard's snapshot links (D433) with status, views and expiry; never the token |
| POST | `/observability/dashboards/:id/snapshots` | author, org owner/admin | `{ range: {from, to}, variables?, panelIds?, expiresIn?: 1h\|24h\|7d\|30d, title? }` → `{ snapshot, url }`. Runs each panel's query as the caller and stores the results; the `url` (`/share/dashboards/<token>`, no account needed) is returned only here |
| DELETE | `/observability/dashboards/:id/snapshots/:snapshotId` | author, org owner/admin | Revoke: the link answers 410 from then on → `{ snapshot }` |

Agents get the same capabilities as MCP tools (DESIGN §6.3): `create_dashboard` takes a template and/or
panel drafts and lays them out, so an agent never deals with grid positions.

## Alerts

Metric alert rules ([ALERTS.md](./ALERTS.md), D109). Types and zod schemas are in
`packages/contracts/src/alerts.ts`. Reads need `metrics:read`; rule writes need an org owner or
admin (or a platform admin); acknowledging and silencing also allow deployers.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/alerts` | `metrics:read` | `AlertsOverview`: active series (firing/pending/nodata), counts, channels, telemetry availability, the caller's abilities |
| GET | `/alerts/rules` | `metrics:read` | Rules with state, per-state counts and health |
| POST | `/alerts/rules` | owner/admin | `AlertRuleInput` → 201 `{ rule }`. Builder queries need exactly one metric; SQL is platform-admin only |
| GET | `/alerts/rules/:id` | `metrics:read` | Rule plus its series (`instances`) |
| PUT | `/alerts/rules/:id` | owner/admin | Partial update with the `version` it was based on (stale → 409). Changing the query or pausing resets its series |
| DELETE | `/alerts/rules/:id` | owner/admin | Deletes its series and silences; history stays |
| POST | `/alerts/rules/:id/evaluate` | owner/admin | Evaluate now (state changes and notifications apply) |
| POST | `/alerts/rules/:id/test` | owner/admin | Send a test notification → `{ delivery: { channel: 'ok' \| error } }` |
| POST | `/alerts/rules/:id/ack` | owner/admin/deployer | `{ fingerprint, acknowledged? }`: stop repeats until the series resolves |
| POST | `/alerts/preview` | `metrics:read` | `{ rule?, ruleId? }` → `AlertPreview`: series, values and which breach now; saves nothing |
| GET | `/alerts/silences?expired=1` | `metrics:read` | Active and upcoming silences (plus the last 30 days' expired) |
| POST | `/alerts/silences` | owner/admin/deployer | `{ ruleId?, matchers?, startsAt?, endsAt? \| durationMinutes, comment?, recurrence? }` → 201. `recurrence: { schedule, durationMinutes, timeZone? }` makes a recurring maintenance window (D420); views carry `recurrence`, `nextStartsAt`, `nextEndsAt` |
| DELETE | `/alerts/silences/:id` | owner/admin/deployer | End a silence now |
| GET | `/alerts/system` | platform admin | Built-in alert kinds with on/off, channels, thresholds, last fired; channel status |
| PUT | `/alerts/system` | platform owner | `{ routing?: { <kind>: { enabled, channels } }, policies?: { diskAlertPercent?, … } }` |
| POST | `/alerts/channels/test` | platform owner | `{ channel? }`: test one channel or all → `{ delivery }` |
| GET | `/alerts/history?rule=&kind=&before=&limit=` | `metrics:read` | Events newest first: `state`, `notification` (with per-channel `delivery`), `error`, `ack`, `silence`, and `system` (platform admins) |
| GET | `/alerts/rules/:id/uptime?hours=` | `metrics:read` | Uptime rules (D423): `{ report }` with each location's last result, raw points over `hours` (max 14 days), 90 daily rollups and uptime % for 24 h/7/30/90 days |
| GET | `/alerts/uptime/locations` | `metrics:read` | `{ locations }`: `control` and every node, with `available: false` for nodes without the `uptime-probe` capability |
| GET | `/alerts/channels/org` | `metrics:read` | The org's channels (D422) with masked targets, the platform channel names used as fallback, and `canEdit` |
| POST | `/alerts/channels/org` | owner/admin | `{ name, enabled?, config: { kind: slack\|discord\|webhook\|email\|ntfy, … } }` → 201 `{ channel }`. Private and non-https URLs → 422; at most 20 |
| PATCH | `/alerts/channels/org/:id` | owner/admin | `{ name?, enabled?, config? }`; a config without `secret`/`token` keeps the stored one |
| DELETE | `/alerts/channels/org/:id` | owner/admin | Delete the channel |
| POST | `/alerts/channels/org/:id/test` | owner/admin | Send a test → `{ delivery: { 'org:<id>': 'ok' \| error } }` |
| GET | `/alerts/recommendations?project=` | `metrics:read` | Projects offered the recommended rules (D421); empty for callers who cannot create rules |
| POST | `/alerts/recommendations` | owner/admin | `{ project, action: enable \| dismiss }`; `enable` → 201 `{ rules }` (three rules) |
| GET | `/alerts/status-pages` | `metrics:read` | `{ pages, sources }`: status pages (D425) with live component states, incidents, 90-day bars and address; `sources` lists the uptime rules and projects a component can show |
| POST | `/alerts/status-pages` | owner/admin + `project:create` | `{ slug, title, description?, visibility?, components? }` → 201 `{ page }`; creates the static project `status-<slug>` and publishes |
| GET | `/alerts/status-pages/:id` | `metrics:read` | One page |
| PATCH | `/alerts/status-pages/:id` | owner/admin | `{ title?, description?, visibility?, components? }`; republishes when the rendered page changes |
| DELETE | `/alerts/status-pages/:id` | owner/admin | Stops publishing; the project and its last release stay |
| POST | `/alerts/status-pages/:id/publish` | owner/admin | Re-render and deploy now → `{ page }` (with `publishError` on failure) |
| GET | `/alerts/status-pages/:id/preview` | `metrics:read` | The rendered HTML, served with a strict CSP |

## Logs Explorer

Unified log reads, live tail, saved queries and log cost settings ([LOGS.md](./LOGS.md), D243–D254). Types and zod
schemas are in `packages/contracts/src/log-record.ts`, `log-settings.ts` and `log-analysis.ts`; the query grammar is
`log-query.ts`. Session cookies and API keys both work.

Read routes take the same inputs. **GET** reads the query string: `q` (a log query), `scope` repeated as `kind:id`
(`project:prj_…`, `database:…`, `storage:…`, `broker:…`, `k8s:…`, `pipeline:<repository id>`, `function:…`, and for
platform admins `platform:<node id>` and `edge:<node id>`; none means everything the caller may read), `from`/`to`
(epoch ms or ISO) or `range` (`15m`, `24h`, `7d`; the default window is the last 24 hours). **POST** takes the same
fields as a JSON body, with `scopes` as `{ kind, id }` objects or `kind:id` strings. A scope the caller cannot read is
dropped silently, never a 403. An invalid query is a 422 with the offending offsets; what lite mode (SQLite, no
ClickHouse) cannot answer is a 422 `needs_clickhouse`.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET/POST | `/logs/search` | `logs:read` | Plus `limit` (≤ 1,000, default 200), `cursor`, `order` (`desc` default, `asc`), `archive` (`1`/`true`: also read archived days after the estimate) → `LogSearchResult` `{ records, cursor: { older, newer }, nextCursor, engine, warnings, elapsedMs, tailCursor? }` (`nextCursor` follows `order`, §Pagination). A query with pipe stages is a 422 `pipes_need_table`. `tailCursor` (first page only) is the hot-tail position before the read, to start `/logs/stream` from |
| GET/POST | `/logs/table` | `logs:read` + `logs:query` | Pipe-stage queries (`\| stats`, `\| patterns`, `\| dedup`, `\| fields`) → `LogTableResult` `{ columns, rows, sampleIds?, sparklines?, engine, warnings }`. A query without pipes is a 422 `pipes_required`. Lite mode answers `\| stats count() by bin(…)`, `\| sort` and `\| limit` only |
| GET/POST | `/logs/histogram` | `logs:read` | Plus `buckets` (10–500, default 60) → counts per bucket by severity, plus deploy and alert `markers` |
| GET/POST | `/logs/fields` | `logs:read` | Plus `field` (repeated) and `topValues` (1–50) → facet summaries: top values and shares per field; ClickHouse also discovers the top 30 attribute keys, with sparklines. Lite mode covers the built-in fields only |
| GET/POST | `/logs/context` | `logs:read` | `id`, `before`, `after` (0–500, default 50) → `{ anchor, before, after }` in the record's stream, like `grep -C`. A record the caller cannot read is `anchor: null` |
| GET | `/logs/capabilities` | `logs:read` | `{ engine: clickhouse\|sqlite, clickhouse: { installed, healthy, indexLagMs }, features, scopes, platformAdmin }`: what this install answers and the scope picker list |
| GET | `/logs/stream` | `logs:read` | SSE live tail. `q`, `scope`, `backfill` (newest N matching lines of the last 24 h first, 0–1,000) and `cursor` (or the `Last-Event-ID` header; a tail cursor, a search page's `newer` cursor, or a page's `tailCursor`). Events: `ready` `{ cursor, engine }`, `records` `{ records, cursor }` with `id: <cursor>`, `sampled` `{ dropped }`, `end` `{ reason }`; a comment heartbeat every 15 s |
| GET/POST | `/logs/compare` | `logs:read` + `logs:query` | Patterns in `from..to` against a baseline: POST `logCompareInputSchema`; GET the read query string plus `baseline=previous\|offset:<ms>\|deploy:<id>\|range:<from>-<to>` and `limit` → `LogCompareResult` (rows classified `new`, `rising`, `falling`, `gone`, `steady`). ClickHouse only |
| GET/POST | `/logs/why` | `logs:read` + `logs:query` | Field values over-represented in `selection` against the rest of `from..to`: POST `logWhyInputSchema`; GET the read query string plus `selection=<from>-<to>` (epoch ms), `field` (repeated) and `limit` → `LogWhyResult` ranked by lift. ClickHouse only |
| GET/POST | `/logs/saved` | `logQuery:read` / `logQuery:create` | List `{ queries }` (yours and the org's shared ones), or create from `{ name, q, scopes, range, columns, visibility: personal\|org }` → 201 `{ query }` |
| GET/PATCH/DELETE | `/logs/saved/:id` | owner of the query: `logQuery:update` / `logQuery:delete`; someone else's org query: `logQuery:manage` | `{ query }` or `{ ok: true }`. Another person's personal query, or another org's, is 404 |
| POST | `/logs/saved/:id/pin` | can see the query; `metrics:read`; can edit the target dashboard | `{ dashboard?: id or unique title, dashboardTitle?, title? }` → `{ dashboard, added }`. Adds the query as a panel (D431), to a new dashboard when `dashboard` is absent. 422 for `patterns` and other non-aggregating pipes |
| GET | `/logs/trace/:traceId` | `logs:read` | `around` (ms), or `from`/`to`; repeated `scope` → `LogTraceResult` `{ traceId, records, spans, start, end, durationMs, services, truncated }`: the trace waterfall (D430), at most 1,000 lines |
| GET/POST | `/logs/rules` | `logs:read` / `logs:configure` | Ingest and index rules: list `{ rules }` (`?project=<slug>` for one project's own), or create `{ name, kind: exclude\|sample\|index_only\|redact, query, pattern?, sampleRate?, project? }` → 201 `{ rule }` |
| GET/PATCH/DELETE | `/logs/rules/:id` | `logs:read` / `logs:configure` | One rule as `{ rule }`; PATCH takes a `LogRuleUpdate` |
| POST | `/logs/rules/preview` | `logs:read` | A draft rule replayed over the last 15 minutes of the hot tail → the share it would drop or keep out of the index, and the top patterns it matches |
| GET/PUT/PATCH | `/logs/settings` | `logs:read` / `logs:configure`; `?scope=platform`: platform admin | Retention, archive, ingest quotas and edge sampling. `?project=<slug>` for a project's row, `?scope=platform` for the platform defaults, otherwise the caller's org. GET → `LogSettingsView` (each level as stored, the effective values and their sources, `canEdit`); PUT/PATCH take a `LogSettingsPatch` (`null` clears a key so it inherits; a key the level may not set is a 422) and answer the new view |
| POST | `/logs/archive/estimate` | `logs:read` | `{ scopes, from, to }` or `range` → `LogArchiveEstimate` `{ bytes, files, seconds, budgetBytes, reason }` for the archived part of the range |
| GET | `/logs/usage` | `project:read` | Admitted lines and bytes and dropped lines per scope per UTC day, for showback. `?days=7` (1–90), `?project=<slug>` |

The older per-resource routes (`/projects/:slug/logs`, `/databases/:name/logs`, `/storage/:name/logs`,
`/brokers/:name/logs`, the Kubernetes and pipeline log routes) keep their shapes. MCP has the read-only tools
`query_logs`, `get_log_patterns`, `get_log_context`, `compare_logs` and `explain_log_spike`.

## High availability and observability (W15)

SLO objects and the external prober ([HA-PLAN §4 W15](./HA-PLAN.md)). SLO reads/writes need
`project:read`/`project:update` on the project and the opt-in `SLO_OBJECTS` flag; the platform-wide
overview and the HA/timeline/prober reads need `platform:read`; prober registration and revocation
need `platform:settings`. The prober needs `EXTERNAL_PROBER`; its report route is the only endpoint
authenticated by the prober token instead of a session/API key.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/api/v1/ha/status` | platform operator | The failover document plus `haTargets` (declared vs effective level) |
| GET | `/api/v1/ha/timeline?limit=&cursor=` | platform read | Failovers, switchovers and drills newest first, with TTF and lost commits; `nextCursor` pages older |
| GET | `/api/v1/ha/observability` | platform read | Every project's declared target, effective level, gap and blockers |
| GET | `/api/v1/projects/:slug/ha-target` | `project:read` | One project's declaration and effective level |
| PUT | `/api/v1/projects/:slug/ha-target` | `project:update` | `{ target: 'L0'..'L3' \| null }`; audited as `ha.target` on `project` |
| GET | `/api/v1/projects/:slug/slos` | `project:read` | Stored SLOs; empty while `SLO_OBJECTS` is off |
| POST | `/api/v1/projects/:slug/slos` | `project:update` | `SloObjectInput` → 201; the same name updates in place |
| GET | `/api/v1/projects/:slug/slos/evaluate?id=` | `project:read` | Error budget, burn-alert state and a note when telemetry is blind |
| DELETE | `/api/v1/projects/:slug/slos/:id` | `project:update` | Remove one objective |
| GET | `/api/v1/slos` | platform read | Platform-wide SLOs with the latest evaluation |
| GET | `/api/v1/ha/probers` | platform read | Registrations, last report, target counts and stale health |
| POST | `/api/v1/ha/probers` | platform admin (`platform:settings`) | `{ name, installId?, intervalSeconds }` → 201, token shown once |
| DELETE | `/api/v1/ha/probers/:id` | platform admin (`platform:settings`) | Revoke; the next report is refused |
| POST | `/api/v1/ha/prober/report` | **prober Bearer token only** | Cookieless and exempt from the session gate. 404 while `EXTERNAL_PROBER` is off; 401 before the body is read; 413 above 8 MiB; at most 120 reports/minute per prober. `sequence` starts at 1 and a duplicate is acknowledged with `accepted: 0` |

## IAM

Bindings, custom roles and groups ([IAM.md](./IAM.md) I1). Reads need `iam:read`; writes check
`iam:manage-roles`, `iam:manage-bindings` or `iam:manage-groups`, which owners and admins hold.
Resource arguments are query parameters: `resourceType` (default `org`), `resourceId`, `projectId`,
`environmentId`.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/iam` | `iam:read` | `{ version, roles, bindings, groups, can }` for the caller's org |
| POST | `/iam/roles` | `iam:manage-roles` | `{ name, description?, permissions: string[] }` → 201. Names cannot shadow a built-in; permissions must be catalog entries |
| DELETE | `/iam/roles/:id` | `iam:manage-roles` | 409 while any binding still uses the role |
| POST | `/iam/bindings` | `iam:manage-bindings` | `{ principalType: user\|group\|serviceAccount, principalId, roleId, scope: { type, id?, projectId? }, condition?, expiresAt?, reason? }` → 201 |
| DELETE | `/iam/bindings/:id` | `iam:manage-bindings` | Platform bindings are removed by a platform admin |
| POST | `/iam/groups` | `iam:manage-groups` | `{ name, description? }` → 201 |
| POST | `/iam/groups/:id/members` | `iam:manage-groups` | `{ userId }`; SCIM/SSO groups are read-only |
| DELETE | `/iam/groups/:id/members` | `iam:manage-groups` | `{ userId }` |
| GET | `/iam/explain?permission&resourceType&…` | `iam:read` | The caller's decision plus every grant considered (IAM.md I12) |
| GET | `/iam/who-can?permission&resourceType&…` | `iam:read` | `{ permission, principals: [{ principalType, principalId, via }] }`; expands groups |
| POST | `/iam/simulate` | `iam:read` | `{ sample: { principalType: user\|serviceAccount, principalId }, change: { kind: "binding", roleId, scope, expiresAt?, condition? } \| { kind: "role", roleId, permissions } }` → `{ sample, draft, changes: [{ permission, resource, before, after, change, beforeVia, afterVia }], added, removed, applied: false }`; dry-run only, platform scopes refused, nothing saved |

**MCP tools.** Read: `whoami`, `explain_access`, `who_can`, `simulate_access`, `list_roles`,
`list_service_accounts`, `list_federation_trusts`. Write: `create_service_account`
(`serviceAccount:create`), `bind_role` (`iam:manage-bindings`), `request_access` (creates a pending
request only) and `unbind_role` (confirmed; platform bindings are refused). Approving, denying and
extending a request, and all platform bindings, remain dashboard/CLI-only.

### Federation trusts

An issuer → service-account mapping for RFC 8693 token exchange ([IAM.md](./IAM.md) I17, §7.3;
D190). A trust is org-scoped and holds no secret. `GET` needs `federation:read`; writes need
`federation:create`, `federation:update` or `federation:delete`. Deleting a trust stops new
exchanges; tokens already minted keep their TTL. The CLI is `yoal federation list|create|delete`.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/federation-trusts` | `federation:read` | `{ federationTrusts }`, ordered by issuer |
| POST | `/federation-trusts` | `federation:create` | `{ serviceAccountId, issuer, audiences (1–32), subjectPattern?, claimConditions?, maxTtlSeconds? (≤3600), restriction? }` → 201; `issuer` must be absolute http(s) and the service account must be in the caller's org |
| GET | `/federation-trusts/:id` | `federation:read` | `{ federationTrust }` |
| PATCH | `/federation-trusts/:id` | `federation:update` | any create field → `{ federationTrust }` |
| DELETE | `/federation-trusts/:id` | `federation:delete` | `{ ok: true }` |

`restriction` is `{ permissions?: string[], resources?: string[] }` and only ever narrows the
service account's bindings. `subjectPattern` uses the exchange's glob: `*` within one segment, `**`
across segments. The STS endpoint is in [STS token exchange](#sts-token-exchange-and-platform-discovery).

### Service accounts

Org-owned machine principals (`sa_…`), bound to roles like any other principal ([IAM.md](./IAM.md) I13, §7.2).
Disabling is the normal off-switch; delete is refused while a binding still uses the account.
Each pipeline repository also gets a managed `pipeline-<repo>` account with `pipeline:*` at the
repository, `deployment:create`/`project:update` at its linked projects and `image:push` on
`<org>/<repo>` (D205); it appears in this list and has no separate create route.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/service-accounts` | `serviceAccount:read` | `{ serviceAccounts }`, sorted by name |
| POST | `/service-accounts` | `serviceAccount:create` | `{ name, description?, ownerGroupId? }` → 201 with the new view. `name` is a slug, unique per org |
| GET | `/service-accounts/:id` | `serviceAccount:read` | `{ serviceAccount }` |
| PATCH | `/service-accounts/:id` | `serviceAccount:update` | `{ name?, description?, ownerGroupId?, disabled? }` → `{ serviceAccount }`; disabling bumps the org's IAM version |
| DELETE | `/service-accounts/:id` | `serviceAccount:delete` | `{ ok: true }`; 409 while a binding still references it |
| GET | `/service-accounts/:id/keys` | `serviceAccount:read` + `serviceAccount:manage-keys` (or `accessKey:read-all`) | `{ accessKeys }` for that account, newest first; no raw key |
| POST | `/service-accounts/:id/keys` | `serviceAccount:manage-keys` | `{ name, permissions?, resources?, expiresInSeconds?, allowedCidrs? }` → 201 `{ accessKey, key }`; the `yoal_…` key is shown once |
| DELETE | `/service-accounts/:id/keys?keyId=…` | `serviceAccount:manage-keys` | revoke one key owned by the account → `{ ok: true, accessKey }`; 400 without `keyId`, 404 for another account's key |
| POST | `/service-accounts/:id/token` | `serviceAccount:impersonate` | `{ ttl? (≤3600, default 3600), audience? (default the platform origin) }` → 201 `{ access_token, token_type, expires_in, audience, service_account }`; an STS token carrying `act` and `impersonated_by`, audited as `service_account.impersonate`. `yoal sa token` |

### Access keys

A key belongs to one org and one principal; the raw `yoal_…` key is returned exactly once, from
`POST`, and only its hash and visible `start` are stored ([IAM.md](./IAM.md) I14, §7.2).

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/access-keys` | `accessKey:read` (own) / `accessKey:read-all` (org) | `?principalId` filters; without `read-all` only the caller's own keys are visible → `{ accessKeys }` |
| POST | `/access-keys` | `accessKey:create` (user) / `serviceAccount:manage-keys` (service account) | `{ name, principalType? (user\|serviceAccount), principalId?, permissions?, resources?, expiresInSeconds?, allowedCidrs? }` → 201 `{ accessKey, key }`; `key` is shown once and never again |
| DELETE | `/access-keys/:id` | `accessKey:revoke` (own) / `accessKey:revoke-any` (another's) | revoke at once → `{ ok: true }`; revoking twice is idempotent |

`permissions` and `resources` are limits (D541). `project:<id>` covers that project and what is inside
it; anything else, and anything that covers the whole organisation, answers 403 with reason
`restricted`, and lists leave it out. A key made with another key of the same identity keeps that key's
`permissions`: leaving them out copies them, and asking for more is a 403.

### Guardrails, access requests, reviews and usage

Governance surfaces ([IAM.md](./IAM.md) §9.2–§9.5). A guardrail is a deny rule that beats every
allow; a request is just-in-time access for at most eight hours; a review is a campaign that
snapshots bindings.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/iam/guardrails` | `iam:read` | `{ guardrails, templates, can: { manage } }`; includes read-only platform rows and the built-in templates |
| POST | `/iam/guardrails` | `iam:manage-guardrails` | `{ template? }` or `{ name, permissions }`, plus `selector?`, `scope?`, `condition?`, `enabled?` → 201. `office-only` is listed but unavailable (needs a negated IP condition) |
| PATCH | `/iam/guardrails/:id` | `iam:manage-guardrails` | any of `{ name, permissions, selector, scope, condition, enabled }` → the view |
| DELETE | `/iam/guardrails/:id` | `iam:manage-guardrails` | `{ deleted: true }` |
| GET | `/iam/access-requests` | member | the caller's requests plus the ones they may decide, `?status=pending\|approved\|denied\|cancelled\|expired` → `{ requests, limits: { maxDurationSeconds, requestTtlSeconds } }` |
| POST | `/iam/access-requests` | member | `{ roleId, scope, durationSeconds (60–28,800), reason (3–500), changeRef? }` → 201; one pending request per role and scope |
| POST | `/iam/access-requests/:id/approve` \| `/deny` | `iam:manage-bindings` at the scope, never the requester | decides it → the request view; approval creates a binding that expires on its own |
| POST | `/iam/access-requests/:id/cancel` | the requester | ends a pending request or an approved grant early → the request view |
| GET | `/iam/access-reviews` | `iam:read` or `iam:review` | `?status=open\|completed` → `{ reviews, can: { review } }`; each review carries its items |
| POST | `/iam/access-reviews` | `iam:review` at the scope | `{ scope, name?, defaultDecision? (keep\|revoke), dueAt? (epoch ms) }` → 201; org resources only |
| PATCH | `/iam/access-reviews/:id/items/:itemId` | `iam:review` | `{ decision: keep\|revoke\|shorten }` → the review with its items; the campaign id checks ownership |
| POST | `/iam/access-reviews/:id/complete` | `iam:review` | applies every decision (undecided items follow `defaultDecision`) → the review |
| GET | `/iam/usage` | own usage; `iam:read` for `?principalId` | `{ usage: [{ principalType, principalId, permission, scopeType, scopeId, lastUsedAt, count30d }], windowDays: 30 }`, newest first |

### Signing keys

The platform key ring ([IAM.md](./IAM.md) §7.3; I15). `GET` needs a platform read and `POST` needs
platform maintenance; D129's session-only condition applies to both. No private key is ever
returned.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/iam/keys` | platform read | `{ purposes, policy, lastRotatedAt, nextCheckAt, can: { rotate } }`; each purpose lists its active/next `kid`, retired count, every key's state and the rotation decision the monthly sweep would take |
| POST | `/iam/keys/rotate` | platform maintenance | `{ purpose }` or `{ all: true }` → `{ rotations, rotatedAt }`. `all` covers the automatically rotated purposes and never `pool:<id>` keys, which rotate with their pool |

### Platform IAM

Platform roles bound at `platform` scope ([IAM.md](./IAM.md) §10; I24). Reads need a platform read;
writes need a platform administrator **session** (D129), and platform guardrail writes also need
`iam:manage-guardrails` in the admin's own org.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/platform/iam/roles` | signed in | `{ roles }`: `platform-admin`, `platform-operator`, `platform-viewer` and their permissions |
| GET | `/platform/iam/bindings` | platform read | `{ bindings, roles, can: { administer } }`; every binding at `{ type: "platform" }` with its condition and expiry |
| POST | `/platform/iam/bindings` | platform admin **session** | `{ userId \| groupId, roleId, condition?, expiresAt?, reason? }` → 201; exactly one of `userId` or `groupId`. Omitting `condition` keeps the role's default (`platform-admin` is `credentialIn: [session]`); `condition: null` removes it for the quota exception |
| DELETE | `/platform/iam/bindings/:id` | platform admin **session** | `{ ok: true }`; the synced `user.role = admin` binding is re-created on the next sync |
| GET | `/platform/iam/guardrails` | platform read | `{ guardrails, can: { manage } }`; rows with `org_id IS NULL` that apply to every org |
| POST | `/platform/iam/guardrails` | platform admin **session** + `iam:manage-guardrails` | `{ name?, permissions?, selector?, scope?, condition?, enabled? }` → 201 |
| PATCH/DELETE | `/platform/iam/guardrails/:id` | same | update the rule or delete it |

### Step-up verification

"Please verify it's you" before a sensitive action ([STEP-UP.md](./STEP-UP.md); D186). These are
Better Auth endpoints under `/api/auth`, not `/api/v1`, and need the dashboard session cookie. A
guarded action answers `403 { error: "step_up_required", permission, level, verifyAgain: true, hint }`;
the client opens the dialog and retries the original request once. Enforcement is on by default;
`YOAL_STEP_UP=0` turns it off (D481). With it on, an API key or MCP token calling a permission
the catalog marks session-only gets `403 forbidden` with `reason: "session-only"`,
`sessionOnly: true` and a hint to use the dashboard.

### Forbidden responses

Every IAM 403 keeps `error` and `message` and adds what the caller needs to fix it (D480):

| Field | Meaning |
|---|---|
| `label` | The permission in words, e.g. "read secret values" |
| `grantedBy` | Built-in roles that include it, narrowest first |
| `role` | The caller's role in the org, when known |
| `reason` | `guardrail`, `restricted` (a token narrower than its owner), `step-up`, `session-only`, or a sentence |
| `hint` | One sentence to show the person |
| `verifyAgain` / `sessionOnly` | Set for step-up and session-only refusals |
| `requestAccess` | `{ roleId, scope, durationSeconds, reason }`, a ready body for `POST /iam/access-requests`, when a narrower built-in role would allow it and no guardrail blocks it |

| Method | Path | Notes |
|---|---|---|
| GET | `/api/auth/step-up/status` | `{ fresh, class, strongest, windowMs, freshUntil, preferred, alternatives, email }`; `email` is masked |
| POST | `/api/auth/step-up/passkey/options` | WebAuthn assertion options for this user's passkeys; the challenge is bound to the session for 2 minutes |
| POST | `/api/auth/step-up/passkey/verify` | `{ response }` → `{ ok, class: "strong", method: "passkey" }` |
| POST | `/api/auth/step-up/totp` | `{ code }` → `{ ok, class: "strong", method: "totp" }`; a replayed step is refused |
| POST | `/api/auth/step-up/backup-code` | `{ code }` → `{ ok, class: "strong", method: "backup-code" }`; the code is consumed |
| POST | `/api/auth/step-up/password` | `{ password }` → `{ ok, class: "basic", method: "password" }`; 403 when a stronger factor exists |
| POST | `/api/auth/step-up/email/send` | `{ action? }` → `{ sent: true, expiresIn }`; throttled to one a minute |
| POST | `/api/auth/step-up/email/verify` | `{ code, action? }` → `{ ok, class: "basic", method: "email" }` |
| POST | `/api/auth/step-up/lock` | clears the window now → `{ ok: true }` |

### SSO providers, domains and org auth policy

OIDC sign-in per organisation ([IAM.md](./IAM.md) I19–I21, §8.3–§8.5). Client secrets are
write-only; a blank `clientSecret` on update keeps the stored one.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/sso/providers` | `sso:read` | `{ providers }` with `protocol` (`oidc`\|`saml`), issuer, endpoints, scopes, claim map, `hasClientSecret`, `callbackUrl`, and for SAML the `acsUrl`, `spMetadataUrl`, `certificateCount`, `certificates`, `sloUrl`, `sloBinding`, `wantAssertionsEncrypted`, `spSigning` and `spEncryption` (`{ certificate, previousCertificate, createdAt, previousPublishedUntil }`; private keys never leave the server). `spEncryption` is null until assertion encryption is enabled |
| POST | `/sso/providers` | `sso:manage` | `{ name, protocol? (oidc\|saml), issuer? \| preset: { id, values? }, clientId?, clientSecret?, discoveryUrl?, scopes?, claims?, enabled?, saml? }` → 201; 409 for a second provider on the same issuer. OIDC needs `issuer` (or a preset), `clientId` and `clientSecret`; SAML takes `saml: { metadataUrl?, entityId?, entryPoint?, cert?, certs?, secondaryCerts?, sloUrl?, sloBinding? (redirect\|post), spEntityId?, audience?, wantAssertionsSigned?, wantAssertionsEncrypted?, identifierFormat? }`, where `metadataUrl` is fetched at save time and otherwise `entityId`, `entryPoint` and at least one certificate are required. `certs`/`secondaryCerts` add IdP signing certificates for a rollover; an explicit blank `sloUrl` disables SLO; `wantAssertionsEncrypted` generates a separate sealed SP encryption key and publishes its certificate with `use="encryption"` (default false). `protocol` cannot change after creation |
| GET | `/sso/providers/:id` | `sso:read` | one provider (no secret) |
| PATCH | `/sso/providers/:id` | `sso:manage` | partial update; `clientSecret` omitted keeps the current one |
| DELETE | `/sso/providers/:id` | `sso:manage` | `{ ok: true }`; sign-in through it stops at once |
| GET | `/sso/domains` | `sso:read` | `{ domains }`; re-checks any domain whose last check is a day old before answering |
| POST | `/sso/domains` | `sso:manage` | `{ domain }` → 201 with the TXT record to publish (`txtRecordName`, `txtRecordValue`); 409 when another org claimed it |
| POST | `/sso/domains/:domain/verify` | `sso:manage` | re-reads the TXT record now → the domain view |
| DELETE | `/sso/domains/:domain` (also `?domain=` on the collection) | `sso:manage` | `{ ok: true }`; email routing stops immediately |
| GET | `/sso/policy` | `sso:read` | `{ policy }`: `requireSso`, `require2fa`, `allowedMethods`, `sessionMaxAge`, `idleTimeout`, `ipAllowlist`, `breakGlassUserIds`, `autoDisableUnusedServiceAccounts` |
| PUT | `/sso/policy` | `sso:manage` | a partial of those fields; session limits are seconds, `null` turns a limit off; `autoDisableUnusedServiceAccounts` lets the daily pass disable service accounts unused for 90 days (off by default) |
| GET | `/sso/presets` | signed in | `{ presets }`: the ready-made IdP set-ups and the values each needs (D180) |
| GET | `/sso/resolve?email=` | public | email → `{ provider: { id, name, orgId, domain } \| null }`; only a verified domain routes |
| GET | `/sso/group-mappings` | `sso:read` | `{ mappings }`: IdP group claim value → Yoal group |
| POST | `/sso/group-mappings` | `sso:manage` | `{ providerId, claimValue, groupId }` → 201; the mapping applies on the next sign-in |
| DELETE | `/sso/group-mappings/:id` | `sso:manage` | `{ ok: true }` |
| GET | `/sso/scim` | `sso:read` | `{ endpoint, tokens }`; the protocol endpoint is `/api/auth/scim/v2` and no token value is returned |
| POST | `/sso/scim` | `sso:manage` | mints a bearer token → 201 with the token shown once and the endpoint; minting revokes the org's other active tokens |
| DELETE | `/sso/scim/:id` | `sso:manage` | revokes one token; the directory's next request gets a 401 |
| POST | `/org/switch` | signed in | `{ organizationId }` → `{ org: { id, name, slug, role } }`; stored on the session and remembered for the next sign-in. A key cannot switch, because a key is bound to its own org |
| GET/POST | `/sso/logout` (not under `/api/v1`) | signed in (a signed-out request still redirects) | `?providerId=&returnTo=` (or the same as form fields) clears the Better Auth session, audits `sso.logout`, and redirects to the SAML provider's configured IdP SLO URL when one exists, else a same-origin `returnTo` or `/login`. The local session is always cleared; the plugin's SLO callback handles IdP-initiated logout |

The Better Auth SSO callback is `/api/auth/sso/callback/:providerId` for OIDC and
`/api/auth/sso/saml2/sp/acs/:providerId` for SAML; both are public and live outside `/api/v1`.
The plugin's SLO callback is `/api/auth/sso/saml2/sp/slo/:providerId`; it accepts an IdP-initiated
`LogoutRequest` and deletes the matching session. SAML SP requests are signed with a per-provider
RSA key; its certificate (and the previous one during the 30-day rollover) is in `spSigning` and the
SP metadata document. With `wantAssertionsEncrypted` on, a separate sealed RSA encryption key is
published in `spEncryption` with `use="encryption"`; its previous certificate stays in the metadata
during a rollover, but only the current private key decrypts, so import the new certificate at the
IdP before the old one is used to encrypt. Rotate either key in Settings → People & access → Single sign-on; there is no REST
rotate route.

### Access policies (Yoal Access)

Ordered allow/deny rules for the `access` protection mode ([IAM.md](./IAM.md) I25, §11.1; D188,
D192). A matching deny beats every allow; no match denies. Rules match an org group, any member, an
email or domain, an SSO provider, a user pool and its groups, a CIDR, or a service-token header.

A **machine token** is a named `yoal_svc_…` secret stored as a header name and its SHA-256
(legacy `serviceToken` rule matchers still work and the edge merges both). The raw value is
returned once from `POST` and never again; Settings → People & access → Roles policies → Machines is the same
surface. Desired state carries only header names, hashes and actions, and the agent decides a
matching machine before any login redirect. Creating a token does not sign existing visitors out;
revoking a token (or editing/removing a rule, disabling a policy, or reassigning a host) bumps that
policy's `version`, which is folded into the site key of every host using it, so issued cookies and
callback tokens for those hosts stop verifying while hosts on another policy keep theirs. Adding an
allow rule does not sign existing visitors out.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/access-policies` | `accessPolicy:read` at each policy's scope | `?projectId` narrows to policies that apply to that project; returns the array directly |
| POST | `/access-policies` | `accessPolicy:create` at the scope | `{ name, description?, scope: { type: org\|project\|environment, id?, projectId? }, enabled?, rules: [{ idx, action: allow\|deny, matcher }] }` → 201. A `serviceToken` matcher carries `{ header, tokenHash }`, never the secret |
| GET | `/access-policies/:id` | `accessPolicy:read` at its scope | one policy |
| PATCH | `/access-policies/:id` | `accessPolicy:update` at its scope | `{ name?, description?, enabled?, rules? }` (rules replace the ordered list) |
| DELETE | `/access-policies/:id` | `accessPolicy:delete` at its scope | `{ ok: true }`; refused while a project or environment still assigns it |
| GET | `/access-policies/:id/service-tokens` | `accessPolicy:read` at its scope | the array directly: each item has id, name, header, creation/last-used/revocation times; never the secret or hash |
| POST | `/access-policies/:id/service-tokens` | `accessPolicy:update` at its scope | `{ name, header? (default X-Yoal-Access-Token) }` → 201 `{ token, secret }`; `secret` is the `yoal_svc_…` value and is shown once. At most 100 active tokens plus legacy matchers per policy. `cache-control: no-store` |
| DELETE | `/access-policies/:id/service-tokens/:tokenId` | `accessPolicy:update` at its scope | revoke one token → `{ ok: true }`; the row is kept for history and the policy version is bumped, signing out browser sessions issued under that policy. Idempotent |
| POST | `/access/service-tokens/touch` | signed in or a valid API key (the request hook still authenticates this path) | `{ policyId, header?, tokenHash (64 hex) }` → 204 always; the agent reports a matched machine token's last use, throttled to once a minute. It never reveals whether a token exists. Note: the edge calls it without credentials today, so a 401 from the hook leaves last-used unchanged |
| POST | `/projects/:slug/access` | `project:update` | assign one with `{ scope: production\|previews, mode: "access", policyId }`; this is the same route as the other protection modes. Named-environment assignment exists only in the dashboard |
| GET | `/access/authorize?host=&return=` | public (platform session optional) | the Yoal Access login page. The agent redirects an unauthenticated visitor here; the platform evaluates the host's ordered policy and, on `allow`, redirects to the agent's `/_yoal/access/callback` with a single-use host-bound token, else renders an HTML 403. A `userPool` rule accepts the pool's session cookie or bearer access token and matches `groups`/`poolGroups` metadata; a person with no pool session is sent to that pool's hosted login. SSO sessions are attributed to their linked provider. Service-token rules are deliberately not evaluated here, so a leaked token cannot mint a browser session. Only content hosts this platform serves may be a `return` target |

### User pools and OIDC clients

A pool is an org resource: a hosted OIDC provider for one app's own users ([IAM.md](./IAM.md)
I26–I29, §11.2). The native `yoal-identity` engine runs in the control plane by default: pool users,
sessions, authorization codes, access/ID tokens, magic links, password reset, email verification and
invites live in the control plane's `user_pool_*` tables, signed by the pool's `pool:<id>` key. A
pool assigned to the separate identity process is served from that process's own database (see
[Identity process on the auth host](#identity-process-on-the-auth-host)). Pool users are not
platform users and a platform session cannot sign anybody into a pool. The control-plane hosted
pages are `/pool/<id>/{login,signup,reset,magic,logout,verify,otp}`. Passkeys, TOTP MFA,
pool-local groups, social login (Google, GitHub, Microsoft, Apple), email OTP, breach checks,
lockout and import/export are built. Social providers are configured in User pools
(`userPool:credentials`) with a sealed per-pool client secret; there is no REST provider-admin
route. The hosted login shows enabled providers and starts the flow through a form action; the
provider callback below exchanges the code and links only a verified email. Groups, the
`mfaRequired` and `breachCheckEnabled` switches and imports are managed in User pools
(there are no REST group routes); pool users enrol TOTP and manage passkeys/groups from the hosted
`/pool/<id>` account page. Attaching a pool to a project is a
dashboard action (there is no REST attachment route): it injects `<P>_ISSUER`, `<P>_CLIENT_ID` and
`<P>_CLIENT_SECRET`, and a function gets `env.AUTH.verify(request)`.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/user-pools` | `userPool:read` (org or per pool) | `{ pools }`; an org grant sees every pool |
| POST | `/user-pools` | `userPool:create` | `{ name, description?, engine? (yoal-identity), signupMode? (invite\|open), requireEmailVerification?, mfaRequired?, breachCheckEnabled?, theme? }` → 201 with the pool; 409 for a duplicate name |
| GET | `/user-pools/:id` | `userPool:read` on the pool | `{ pool }` with issuer, active signing `kid`, `mfaRequired` and `breachCheckEnabled` |
| PATCH | `/user-pools/:id` | `userPool:update` on the pool | `{ name?, description?, signupMode?, requireEmailVerification?, mfaRequired?, breachCheckEnabled?, theme?, disabled? }` → `{ pool }`; disabling keeps clients and keys |
| DELETE | `/user-pools/:id` | `userPool:delete` on the pool | `{ ok: true }`; removes the clients, signing key, users, passkeys, TOTP rows and groups; refused while a project is attached |
| GET | `/user-pools/:id/export` | `userPool:manage-users` on the pool | `yoal.user-pool/v1` JSON download with pool settings, users (password hashes included), groups, clients (secrets omitted) and OAuth providers (secrets omitted); `content-disposition: attachment`, `cache-control: no-store` |
| POST | `/user-pools/:id/import` | `userPool:manage-users` on the pool | `{ format? (auto\|yoal\|auth0\|cognito\|firebase), dryRun?, data }` → 200 for a dry run, 201 for an apply. Users are matched by email and never overwritten; unsupported hashes force a reset; confidential clients get a fresh secret once (`clientSecrets`); providers import disabled with `needsSecret`. The report gives create/skip/invalid counts and per-email outcomes |
| GET | `/user-pools/:id/clients` | `userPool:read` on the pool | `{ clients }`: public `clientId`, redirect allowlist, no secret |
| POST | `/user-pools/:id/clients` | `userPool:credentials` on the pool | `{ name, redirectUris, public? }` → 201 `{ client, clientSecret }`; `clientSecret` is `null` for a public (PKCE) client and is shown once |
| DELETE | `/user-pools/:id/clients/:clientId` | `userPool:credentials` on the pool | `{ ok: true }`; `:clientId` may be the row id or the public OIDC `client_id`; refused while attached |
| GET | `/user-pools/:id/users` | `userPool:manage-users` on the pool | `{ users }`: id, email, name, verification and disabled state, metadata |
| PATCH | `/user-pools/:id/users/:userId` | `userPool:manage-users` on the pool | `{ disabled }` → `{ user }`; disabling revokes their pool sessions at once |
| DELETE | `/user-pools/:id/users/:userId` | `userPool:manage-users` on the pool | GDPR delete: the user, sessions, codes, verification tokens, passkeys, TOTP row and group memberships → `{ ok: true }` |
| GET | `/user-pools/:id/users/invites` | `userPool:manage-users` on the pool | `{ invites }`: pending invitations, no raw token |
| POST | `/user-pools/:id/users/invites` | `userPool:manage-users` on the pool | `{ email }` → 201 with the invitation and its token **once** |
| GET | `/user-pools/:id/oauth/authorize` | public | OIDC authorization code flow: `?client_id&redirect_uri&response_type=code&scope=&state=&nonce=&code_challenge=&code_challenge_method=`. A signed-in pool session gets a single-use code; anyone else is redirected to the pool's hosted login. Always a 303 |
| GET | `/user-pools/:id/oauth/callback/:provider` | public | social-login return URL for a configured provider (Google, GitHub, Microsoft or Apple). It consumes the server-side `state`/PKCE verifier, exchanges the code, links or creates the user by verified email, sets the pool session cookie and redirects to the captured return path; failures redirect to `/pool/<id>/login?oauth=error` with no provider or token detail |
| POST | `/user-pools/:id/oauth/token` | public | `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `client_secret?` (or HTTP Basic), `code_verifier?` → `{ access_token, token_type: "Bearer", expires_in, id_token, scope }`; `cache-control: no-store` |
| GET/POST | `/user-pools/:id/oauth/userinfo` | pool bearer access token | `{ sub, email?, email_verified?, name?, groups }`; an ID token or a revoked/disabled user is refused |
| GET/POST | `/user-pools/:id/oauth/logout` | public | revokes the pool session and redirects to `post_logout_redirect_uri` when it is same-origin, else `/pool/<id>/login` |
| GET | `/user-pools/:id/.well-known/openid-configuration` | public | OpenID Connect Discovery for the pool; 404 while the pool is disabled |
| GET | `/user-pools/:id/.well-known/jwks.json` | public | the pool's `pool:<id>` signing keys; 404 while disabled |

**Pool export and import (D204).** `GET /user-pools/:id/export` returns a `yoal.user-pool/v1`
document with users and their password hashes, groups, clients (secrets always omitted) and
providers (secrets always omitted). `POST /user-pools/:id/import` accepts that document or an
Auth0, Cognito (JSON or CSV) or Firebase export, with `format: "auto"` by default. Run
`{ dryRun: true }` first: it returns the same report without writing. An apply creates only
missing users (an existing email is skipped), creates groups and adds members by email, creates
missing clients with a fresh secret shown once, and imports providers disabled so their secret can
be pasted in. A hash the engine cannot verify is replaced with an argon2id hash of a random value
and the user must reset their password; argon2id, bcrypt and the portable scrypt wrapper are kept.

**Hosted pool passkeys and MFA (D194).** These are browser routes on the platform origin, not
`/api/v1`, and take the pool's session/CSRF cookies. The challenge is stored server-side and is
single use; only the public key and signature counter are stored, and a counter that does not
advance is refused as a possible clone. The account page lists and removes a user's passkeys.
TOTP enrolment (start, confirm, disable, regenerate recovery codes) and the second sign-in step are
SvelteKit form actions on `/pool/:id` and `/pool/:id/login`; there is no REST admin for pool TOTP or
groups. A user who has enrolled must pass the code step before a password sign-in sets a session;
`mfaRequired` is the pool's prompt for every user to enrol.

| Method | Path | Permission | Notes |
|---|---|---|---|
| POST | `/pool/:id/passkeys/register/options` | pool session | → `{ challengeId, expiresAt, options }`; `options` is WebAuthn creation options, excluding existing credentials |
| POST | `/pool/:id/passkeys/register/verify` | pool session | `{ challengeId, response, name?, csrf }` → `{ passkey }`; 409 when the credential is already registered |
| POST | `/pool/:id/passkeys/login/options` | public | `{ email?, csrf }` → discoverable authentication options; the answer is the same for a known and an unknown address |
| POST | `/pool/:id/passkeys/login/verify` | public | `{ challengeId, response, email?, return_to?, csrf }` → starts a pool session and `{ redirect }`; failures share one generic refusal |

**Hosted email OTP (D204).** `GET /pool/:id/otp` renders the six-digit sign-in form; its
`?/request` and `?/verify` form actions mail a code and exchange it for a normal pool session. A
code expires in ten minutes, allows five attempts, is rate limited per address and IP, and is
stored only as a hash. Requesting one is enumeration-safe: an unknown address gets the same answer.

**Hosted reset, magic link and verification.** `/pool/:id/{reset,magic,verify}` are SvelteKit form
actions in the control plane; they use the pool's own session cookie and CSRF token. A reset or
magic-link token is single use; verification marks the address verified.

### Identity process on the auth host

When a pool is assigned to `yoal-identity`, Caddy sends that pool's `/<pool>/…` and
`/pool/<pool>/…` paths to the identity process on loopback instead of the control-plane fallback.
The process has no public admin API; the node agent pushes its non-secret projection over
`/run/yoal/identity.sock`. Its public surface is:

| Method | Path | Notes |
|---|---|---|
| GET | `/<pool>/.well-known/openid-configuration` | discovery for the pool issuer |
| GET | `/<pool>/.well-known/jwks.json` | the pool's signing keys |
| GET | `/<pool>/oauth2/authorize` | OIDC authorization code flow; sends an unauthenticated visitor to the hosted login |
| POST | `/<pool>/oauth2/token` | code exchange; public PKCE clients work, confidential clients fail closed until their sealed secret is projected |
| GET/POST | `/<pool>/oauth2/userinfo` | bearer access token |
| GET/POST | `/<pool>/oauth2/logout` | revokes the pool session and redirects only to a same-origin `post_logout_redirect_uri` |
| GET/POST | `/<pool>/{login,signup,verify,reset,magic,mfa,logout}` | the basic hosted pages and form actions |

This is a scaffold, not the whole pool surface: passkeys, social login, email OTP, the
account/groups pages, invites and the `breachCheckEnabled` switch are not projected to the
process, and confidential clients fail closed because their sealed secrets are not sent through
desired state. Admin user, export and import routes remain on the control plane, and the identity
database starts empty. Do not treat the presence of the unit as a completed migration (D206).

### STS token exchange and platform discovery

RFC 8693 token exchange ([IAM.md](./IAM.md) I15–I17, §7.3). The subject token is the credential, so
the endpoint takes no session or API key. Tokens are ES256, 15 minutes by default (at most 1 hour),
narrowed by the matching federation trust's restriction and the optional `scope`.

| Method | Path | Permission | Notes |
|---|---|---|---|
| POST | `/api/iam/token` (not under `/api/v1`) | none; the subject token is the credential | form-urlencoded (JSON accepted): `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, `subject_token`, `subject_token_type?` (`access_token\|jwt\|id_token`), `audience?`, `scope?`, `trust_id?` → `{ access_token, issued_token_type, token_type: "Bearer", expires_in }`; 400 with RFC 8693 `error`/`error_description`. `cache-control: no-store` |
| GET | `/.well-known/jwks.json` (platform origin) | public | every signing-key purpose except `pool:*`; 5-minute cache |
| GET | `/.well-known/openid-configuration` (platform origin) | public | issuer, `jwks_uri`, `token_endpoint`, token-exchange grant, subject token types and the claims Yoal mints |

From a workload, `yoal identity token --audience <aud>` reads `$YOAL_TOKEN_FILE` (or
`/var/run/yoal/token`) and uses the node metadata endpoint for a non-`yoal` audience;
`yoal sts exchange --subject-token-file <path> --audience <aud> [--scope <p>]` runs this exchange.
Neither prints the subject token. The full setup, including AWS, GCP and Azure trust policies, is
in [CLOUD-IDENTITY.md](./CLOUD-IDENTITY.md).

A workload or STS token is accepted as `Bearer` by the REST API, MCP and the registry realm; the
registry also accepts one as the Basic password. It resolves to the service account's principal,
narrowed by the token's `scope` and `resources`. A workload token must carry `aud: yoal`; an STS
token may carry `yoal`, the platform origin or the MCP resource, depending on the surface. A
missing or disabled service account, or a token whose `org_id` no longer matches it, is refused even
with a valid signature. Storage STS is built but activation-only: the control plane exchanges a
workload token for short-lived RustFS credentials when the node advertises `storage-sts`, and the
sealed static attachment key remains the fallback. There is no public credential-mint route.

Federation trusts are managed at `/api/v1/federation-trusts` (above). The token service reads the
same rows on every exchange; a deleted trust stops new exchanges but does not revoke a token already
minted.

## Objects (local store only)

With `YOAL_OBJECT_STORE=local`, presigned URLs point at `/api/objects/<key>?exp=&sig=` and are
verified with HMAC. With R2, URLs point directly at R2.

## Site access bridge

`GET|POST /_yoal/site-login?project=<id>&return=<content url>` authenticates a visitor (platform
session or password), redeems share links, and redirects to
`https://<host>/_yoal/callback?token=<host-bound token>` where the agent sets the host-only cookie.
The token is valid for 60 s and is redeemed once (the agent remembers its `jti`); the cookie
carries the session expiry (`sexp`).

## Dashboard assistant (optional)

Enabled only when an owner has configured a model provider (System → Assistant,
[ASSISTANT.md](./ASSISTANT.md)). The session cookie is the intended credential; an API key works
too, with the user's normal permissions. One message is at most 8,000 characters, and a user gets
12 turns a minute.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/assistant/status` | signed in | `{ enabled, configured, provider, model }`; never the API key |
| GET | `/assistant/models?provider=openrouter` | owner | OpenRouter's catalogue, filtered to models that support tools; `?refresh=1` bypasses the 10-minute cache. Owner-only, like System → Assistant |
| POST | `/assistant/chat` | `project:read` | `{ message, history?, context: { path, title?, project?, targets? } }` → SSE of `run.started`, `text.delta`, `tool.started`, `tool.finished`, `ui.guide`, `confirmation.required`, `run.finished`, `error` |
| POST | `/assistant/confirm` | `project:read` | `{ token }` from a `confirmation.required` event; runs exactly the approved destructive tool, bound to the user, org, tool and arguments (10 min) |
