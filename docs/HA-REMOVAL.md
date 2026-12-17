# Yoal — Removing high availability (and keeping the door open)

Status: **parked, 2026-12-17.** HA mode (D519, CLUSTERING §12.9) was chosen instead: HA stays,
behind one switch that hides it on single-host installs. If this plan is revived, it needs a new
decision ID (the D519 below is now HA mode's), and §6's "HA is live" list is `ClusterConfigService`'s
HA mode holds. Original status: **plan, 2026-12-17.** Audited against `main` at `5dba5a1c` (0.22.2, migrations to `0172`,
`0173` uncommitted in the working tree). Nothing here is built yet. Line numbers are from that
commit. They are a guide, and each lane re-checks them before it cuts anything.

**Contents:** [0 Summary](#0-summary) · [1 Scope](#1-scope) · [2 Decisions to confirm](#2-decisions-to-confirm) ·
[3 Seams we keep](#3-seams-we-keep-so-ha-can-come-back) · [4 Inventory](#4-inventory) ·
[5 Phases](#5-phases) · [6 Upgrade safety](#6-upgrade-safety-for-installs-that-ran-ha) ·
[7 Docs and decisions](#7-docs-and-decisions) · [8 Verification](#8-verification) ·
[9 Bringing HA back](#9-bringing-ha-back) · [10 Risks](#10-risks)

---

## 0. Summary

HA (CLUSTERING §6–§9, HA-PLAN H17–H28, HA-PLANES H29–H35, HA-FAST H36–H43) adds about
**57k lines in whole HA-only files** (TS and Svelte, tests included), plus branches in about 60 shared
files, across contracts, core, agent, helper, dashboard, CLI, installer, tests, CI and docs. It
adds 11 opt-in feature flags and about 15 migrations. It is off by default on every install, yet it
still costs us:

- **Maintenance and risk in shared hot paths.** The scheduler tick, desired-state builders, capability
  gate, heartbeat, agent runtime and hooks all branch on HA. Bugs in those branches reached prod
  (0.17.3–0.17.5, 0.19.31–0.19.43).
- **Surface.** It brings a Platform page, about 25 REST routes, 5 MCP tools, `yoal ha …`, a lab, and
  a weekly chaos lane.

The plan is to remove HA completely and leave three things behind:

1. **Seams.** These are the small interfaces HA hung off, kept with a single-node implementation:
   control role, lease store, edge set, scheduler steps, database topology and agent capabilities.
   Bringing HA back means writing a second implementation, not threading code through 60 files again.
2. **An archive.** A git tag, `archive/ha-final`, holds the last commit with HA in it. `docs/archive/ha/`
   holds the design docs and a manifest of every removed path, so any of it can be restored with
   `git checkout archive/ha-final -- <path>`.
3. **Dormant data.** The HA migrations stay, because they are append-only. The HA tables and columns
   are left in place for at least one release. Rollback to 0.22.x keeps working, and a revived HA
   finds its schema already there.

The removal ships as a **minor release**, 0.23.0. You confirm the bump first, per the usual rule. An
upgrade preflight refuses to install it on a node where HA is still switched on (§6).

## 1. Scope

**Removed**, meaning HA-only work:

| Area | What goes |
|---|---|
| Control-plane standby (C6, H21, D298, D303–D304) | `CONTROL_STANDBY`. Goes with it: the object-store arbiter, the HA lease and epoch, fencing, the `control_state` writer, the read-only standby DB open, `yoal-control-follow.service`, the standby unit, `control enrol` and `control promote`, and the standby 503 write gate. |
| Ingress set (H17, H19) | `INGRESS_SET`, the `ingress` desired-state block and `ingress-set` capability, ingress drift, and readiness and goodbye |
| Steering (H18) | `STEERING`, `core/src/steering/` (every driver), and keepalived/VRRP in the helper |
| Shared certificates (H20) | `SHARED_CERTIFICATES`, `core/src/certificates/`, `ingress_certificates`, `acme_leases`, and the `/cluster/certificates` routes |
| Database HA (C8, H22–H23, W10–W11, D299–D300, D305–D306) | `DB_AUTO_PROMOTE`, `SYNC_REPLICA`, `PITR_REWIND`. Goes with them: the failover policy, the member-driven failover machine, agent member RPC and the arbiter transport, durability and sync sets, switchover, rewind, and failover drills |
| Regions and DR (H26) | `REGIONS`, region promotion, `standbyRegion`, and `spread: region` |
| Agent plane (H30–H32) | `AGENT_DATAPLANE`, `yoal-dataplane.service`, the offline boot, and consumer discovery |
| HA operations (H27, D257, D301–D302, D444, D451) | `ha init`, preflight, doctor, verify, roles, drills (the HA drill runner and D235 node offline drills), turn-on/apply-flags, the guided setup, HA-aware joins, `--profile ha` |
| HA observability (W15) | `SLO_OBJECTS`, `EXTERNAL_PROBER`, the HA timeline, and `yoal_ha_level` metrics. **See decision Q3.** |
| Workload failover (D142 `failover.enabled`) | Automatic re-placement of apps off a dead node. **See decision Q2.** |
| Test and lab | `tests/ha/`, `tests/lab/`, `.github/workflows/ha.yml`, helper fault verbs (`faults.ts`, `main-faults.ts`, `build:faults`), and spikes s2/s3/s4/s8/s9 |

**Kept.** These are multi-node features that work without HA:

- Fleet basics: multi-node fleets, roles, zones, the overlay and mesh mode, and node join, drain, taints and maintenance.
- Fleet node rollouts (D217) and platform rollback (D450).
- Workloads: placement, scheduling, moves, rebalancing and relocation (D214, D221). Run leases for
  lone workers (D224, agent `run-lease.ts`). They exist for moves, not failover. Multi-node HTTP
  replicas (`MULTI_NODE_REPLICAS`) and autoscaling.
- Attachments and the gateway: service endpoints (`SERVICE_ENDPOINTS`) and `ENDPOINTS_GATEWAY`.
- `RELEASE_PHASE`: the release command, readiness, drain and canary. It is a rollout feature, not HA. **See Q3.**
- Read replicas and manual promote. **See Q1.** PITR and restore drills.
- Bucket replication (C9) and its storage replication service.
- Diagnostics: the fleet doctor (D440, minus its HA checks), edge status on the heartbeat (D442), and the topology page (minus HA level badges).
- Litestream 0.5 lineage (D272). The control-DB backup uses it, not just the standby.
- Disk pools (`DISK_POOLS`, `crates/yoal-pool`). **See Q3.**
- The scheduler lease (`SqliteLeaseStore` + `ControlPlaneLease` in `lease.ts`). It stops two control
  processes ticking at once even on one machine.

**False friends.** These mention "standby", "promote" or "drill" but are not HA. Do not touch them:

- `YOAL_STANDBY=1` and `scripts/update-self/*`, the blue/green release slot.
- `scripts/release/promote.ts` and `promote.yml`, the release channel.
- Restore and PITR drills: `pitr-drill.sh`, `yoal-restore-drill.*`.
- Kubernetes "HA (K17)", meaning etcd for tenant clusters.
- `ReplicaPicker.svelte`, which picks container copies.
- `litestream-health.ts`.

## 2. Decisions to confirm

The plan assumes the **recommended** answer to each of these. A different answer only changes the
named rows.

| # | Question | Recommended | If not |
|---|---|---|---|
| Q1 | Read replicas: keep the manual ones? | **Keep** add, remove, lag, read endpoints and **manual** promote. `database_failovers` stays as the record of a manual promote. Remove auto-promote, switchover, sync, durability and rewind. | Remove replicas too. `database-replica-service.ts`, `replication.ts` (helper), `database-replication.ts` (agent) and the Replicas panel all go. PITR keeps the parts of `replication.ts` it imports. |
| Q2 | Automatic re-placement of apps off a dead node (`failover.enabled`, D142)? | **Remove.** Offline detection stays (`#markOffline`). Moves stay manual and run through drain or the scheduler. | Keep `#replicaTick` and the `failover.*` cluster keys, and keep D142, amended to drop the database stage. |
| Q3 | Opt-in side features from the HA plan? | **Remove** SLO objects and the external prober, because they only measured HA. **Keep** `RELEASE_PHASE` and `ENDPOINTS_GATEWAY`. **Leave disk pools untouched**: the crate's quorum lease is the pool's own replication, not Yoal HA. Only cut `pools.ts`'s reads of `cluster.failover.*`. | Each one you also remove is a self-contained lane. Pools would take the crate, `helper/pools.ts`, `yoal-pool.yml` and the publish job. |
| Q4 | HA tables and columns? | **Dormant for one release, then drop.** They are removed from `schema.ts` now. A reviewed destructive migration (`REVIEWED_DESTRUCTIVE_MIGRATIONS`) drops them in 0.24 or later, once nobody needs to roll back to 0.22. | Drop now: rollback to 0.22.x breaks. Or keep forever: they become a schema-parity warning list. |
| Q5 | The Proxmox lab (lab.kieran.dev)? | **Pin it to 0.22.x until the removal ships, then rebuild it as a plain 3-node fleet** (or tear it down). Its HA config is unsupported after 0.23. | — |

Open items this plan **closes** rather than carries:

- The parked HA fence-fix worktree (nav-redesign memory): delete it.
- The lease-expiry fence question and the D129 API-key gate question from HA-FAST: no longer apply.
- Bug-hunt items that are HA-only: mark them won't-fix in `reports/bug-hunt-2026-12-16.md`.

## 3. Seams we keep (so HA can come back)

Every seam below already exists in some form. Phase 1 makes each one explicit with a single-node
implementation **before** anything is deleted, so each deletion after that only removes a second
implementation and its callers.

| Seam | Today | After removal | What HA plugs in later |
|---|---|---|---|
| **S1 Control role** | `ControlPlaneService.mayActAsPrimary()` gates inbox, maintenance, flows and alert loops (`hooks.server.ts:139-238`). `writeGate` returns 503 on a standby. | `ControlRole` interface `{ mayActAsPrimary(): boolean; writeGate(): Response \| null; start(); stop() }` in `core/src/control-role.ts`, with `SingleControlRole`: always primary, no gate. `hooks.server.ts` keeps every `mayAct()` call. | A `StandbyControlRole` driven by an arbiter lease |
| **S2 Lease store** | `LeaseStore` with `SqliteLeaseStore` and the object-store arbiter (`ha-lease.ts`, `ha-control-arbiter.ts`) | `lease.ts` keeps the interface and `SqliteLeaseStore` only | An object-store/CAS `LeaseStore` (archive: `ha-lease.ts`) |
| **S3 Edge set** | `ctx.ingressSet.nodes()`, called by `database-public-access.ts`, `log-record-ingest.ts`, `nodes.ts`, `desired-state/context.ts` and others | `edgeNodes(ctx): string[]` in `core/src/ingress.ts`, returning `[firstIngress(...)]`. Every caller uses it. | Return every ingress-role node. That is H17. |
| **S4 Scheduler steps** | `FailoverService.tick()` (`failover-service.ts:205`) is the scheduler: lease, offline marking, drain, release commands, rollouts, autoscale, relocation, pools, plus the HA steps | Renamed to `FleetController` in `fleet-controller.ts`. The tick runs an ordered list of `ControllerStep` objects `{ name; run(now, fence, facts) }`. Only non-HA steps are registered. | `registerStep()` for ingress, steering and database failover. Archive code: `#ingressTick`, `#dnsFailoverTick`, `#databaseTick`. |
| **S5 Database topology** | Read replicas, failover policy, member machine, sync | `DatabaseReplicaService` (add, remove, read targets, manual promote). Promotion stays one function, `promoteReplica(db, replicaId, source: 'manual')`, and `promotionSource` keeps its enum. | A policy/controller that calls the same promote with `source: 'auto'` |
| **S6 Agent capabilities** | The capability list plus `gateDesiredState`. HA capabilities: `ha-epoch`, `ingress-set`, `agent-dataplane`, `db-member-self-fencing`, `db-consumer-discovery`, `agent-offline-boot` | The capability mechanism stays. The HA capability constants are removed, and `gateDesiredState` keeps only the gateway and release cases. | New capability, new gated block. The pattern is unchanged. |
| **S7 Feature flags** | 11 HA flags in `features.ts` | Each moves to `RETIRED_FEATURE_FLAGS` with the reason "HA removed in 0.23 (docs/HA-REMOVAL.md); see tag archive/ha-final". A set flag is then harmless and startup warns about it. | Move the entry back into `FEATURE_FLAGS` |
| **S8 Cluster config** | `ha`, `controlPlane`, `failover`, `steering`, `ingress` and `regions` keys (`cluster-config.ts:151-283`, `cluster-config-service.ts:43-60`) | Legacy keys are **accepted and ignored**: parsing tolerates them and drops them, and Settings → Clustering shows "ignored (HA removed)". This uses the same idea as `UNWIRED_CLUSTER_KEYS`. Stored configs from 0.22 still load. | Wire the keys again |
| **S9 Heartbeat and desired state** | The heartbeat is a non-strict `z.object` (`agent.ts:679`), so unknown keys are stripped | The HA fields are deleted from both schemas. Old agents that still send them are stripped, not rejected. | Add the fields back. Old agents still parse. |

**Not kept as seams**, because they have no non-HA caller: steering driver interfaces, the
certificate distribution interface, the region model and the drill catalogue. They come back from the
archive whole.

## 4. Inventory

The removed-path manifest is generated in phase 0 (`docs/archive/ha/MANIFEST.md`), so this section
only gives shapes and counts. Classes: **A** means delete the whole file with its tests, **B** means
cut the HA parts out of a shared file, and **C** means keep.

### 4.1 `packages/contracts/src`

- **A:** `control-plane.ts`, `lease.ts` (the contract file, not core's), `failover.ts`, `database-failover-machine.ts`,
  `database-failover-policy.ts`, `ha-init.ts`, `ha-check.ts`, `ha-drill.ts`, `ha-observability.ts`,
  `node-drill.ts`, `slo.ts` (Q3), `region.ts`, `ha-wave1-contracts.test.ts`, `ha-wave5-contracts.test.ts`.
  `regionOf` has 9 callers, which take a plain `zone`.
- **B:**
  - `cluster-config.ts` (151–283: planes, profiles, `ha` key; S8)
  - `database-member.ts` (sync, lease, switchover, self-fencing; keep only what read replicas need)
  - `database-replication.ts` (promotion-lag constants for **auto** promote and rewind schemas go; slots and reports stay)
  - `database-replica-input.ts` (manual promote input stays)
  - `ingress.ts` (37–77, 105–106, 177–210)
  - `fleet-health.ts` (HA role tokens at the end)
  - `cluster.ts` (`HA_WORKER_ROLES`, `spread: region`)
  - `blueprint.ts` (`databases.*.durability|failover|standbyRegion`, `projects.*.ha`; release and rollout keys stay)
  - `platform-settings.ts` (the `ha` section)
  - `agent.ts` (heartbeat and desired-state HA fields, capability constants)
  - `api-routes.ts` (829–837 `getHaTimeline`)
  - `inbox.ts` (`database.failover` topic: keep it for manual promote events, rename if needed)
  - `features.ts` (S7)
  - `index.ts` barrel

### 4.2 `packages/db`

- `schema.ts`: remove these from the Drizzle schema. The tables stay in SQLite (Q4).
  - Tables: `haVerifications`, `ingressCertificates`, `acmeLeases`, `controlState`, `databaseFailoverDrills`, `nodeDrills`, `sloObjects`, `regionPromotions`, `regionPromotionSteps`, `failoverEvents`.
  - `nodes` columns: `region`, `haEpoch`, `certificateFingerprint`, `agentPlaneJson`.
  - `databases` columns: durability, sync and failover columns (1611–1649).
  - `database_replicas`: `rewind*`.
  - `database_failovers` columns: switchover, fence, lease and rewind (the table stays).
- `index.ts`: the read-only standby open (≈19–20, 115–120). `standby-readonly.test.ts`: A.
- `migrations.test.ts`: trim the HA assertions only. **No migration file is edited or deleted**, because
  `scripts/check-migrations.ts` rule 2 forbids it.
- `schema-parity.ts`: add the dormant HA columns to an explicit allow-list, so the parity warnings
  name them on purpose. Q4's later drop migration deletes the list.

### 4.3 `packages/core/src`

- **A, standby:** `ha-lease.ts`, `ha-control-arbiter.ts`, `control-standby.ts`, `control-enrolment.ts`,
  `control-plane-service.ts` (replaced by S1), `desired-state/control.ts`.
- **A, edge:** `ingress-ha.ts`, `ingress-health.ts`, `steering/` (whole folder), `certificates/` +
  `certificates.test.ts`, and `ingress-service.ts` (replaced by S3).
- **A, database:** `database-failover-policy-service.ts`, `database-sync.ts`, `database-switchover.ts`,
  `database-member-service.ts` (check `gapBytes` and `syncSlotName` callers first), `failover.ts` (stage machine).
  `database-replicas.ts` keeps `compareLsn` if manual promote shows lag.
- **A, operations:** `ha-service.ts`, `ha-init-service.ts`, `ha-doctor.ts` (move `recordClock` if it is still used), `ha-preflight.ts`,
  `ha-verify.ts`, `ha-roles.ts`, `ha-drill-runner.ts`, `ha-level.ts`, `node-drills.ts`, `slo-service.ts`,
  `slo-evaluation.ts`, `external-prober-service.ts`, `region-service.ts`, `regions.ts`, `region-gate.ts`,
  `ha-w5-commands.test.ts`.
- **B, wiring:**
  - `context.ts` (fields 251–316, construction 670–716)
  - `index.ts` (imports 38–106, exports 150–208, `createCore` arbiter 543–552)
  - `failover-service.ts` → `fleet-controller.ts` (S4; drop 265–300, 429, 654–1086)
  - `database-replica-service.ts` (drop auto and failover parts 319–586, 1597–1786 except manual promote)
  - `capability-gate.ts` (117–175: drop control, dataplane and ingress)
  - `desired-state/context.ts` (65–68, 116–143 → `edgeNodes`)
  - `desired-state/ingress.ts` (fingerprint, `platformUpstreams`)
  - `desired-state/databases.ts` (57–75)
  - `desired-state/endpoints.ts` (144–225)
  - `nodes.ts` (see 4.3.1)
  - `maintenance.ts` (105–109, 270–310)
  - `metrics-export.ts` (594–676)
  - `topology.ts` (`haLevel`)
  - `fleet-doctor.ts` (72, 97)
  - `cluster-config-service.ts` (S8)
  - `blueprints-ha.ts` → rename to `blueprints-rollout.ts`, keeping the release, rollout, readiness and spread fields
  - `node-drain.ts` (222–321: a primary on the draining node is reported as "cannot move: promote a replica by hand", which D271 already supports)
  - `scheduling-service.ts` (`failover.trackMove`)
  - `pools.ts` (543, 1444, 1475: `cluster.failover.*` reads become pool-local settings)
  - `alerts.ts` (215–217)
  - `workloads/{deploy,moves,scaling,candidates}.ts` (`REGIONS` branches)
  - `database-public-access.ts` and `log-record-ingest.ts` (→ `edgeNodes`)
- **4.3.1 `nodes.ts`:** fleetHa at 561–563, clocks at 766, the certificate and control report at 812–816, member reports at 831–868, `ControlState` at 1703, and agentPlane at 1834–1845. Each needs a read before cutting: this file is the heartbeat sink.

> Correction to the raw inventory: without `INGRESS_SET`, `gateDesiredState` already **strips** the
> `ingress` block (`capability-gate.ts:151,173`), so single-edge installs never use it. Removal stops
> building the block. It does **not** make it unconditional.

### 4.4 `apps/agent`, `apps/helper`

- **Agent A:** `dataplane.ts`, `dataplane-sync.ts`, `arbiter-transport.ts`, `database-member.ts`,
  `member-status-cache.ts`, `member-rpc.ts`, `database-durability.ts`, `offline-drill.ts`,
  `database-drill-probe.ts`, and their tests. The `dataplane` subcommand in `main.ts:27-35`.
- **Agent B:**
  - `agent/capabilities.ts` (47–58), `agent/heartbeat.ts` (28–31, 101–103, 138–149, 171–187, 204, 221–227)
  - `agent/desired-state.ts` (77–82, 126–150), `agent/converge.ts` (69–104, 143–146, 178)
  - `agent/agent-runtime.ts` (the HA fields and constructors at 17–75, 101, 130–141, 215–230, 294, 395, 537–625)
  - `agent/databases.ts` (71–111: keep the replication loop if Q1 = keep), `agent/node-ops.ts` (92–120 offline drill; **keep** `runLeaseLoop`)
  - `agent/edge.ts` (29–38, 97, 128), `certificates.ts`, `caddy-config.ts`, `edge.ts`, `control-endpoints.ts` (epoch persistence)
  - `database-replication.ts` (drop auto-promotion and rewind; keep configure and promote)
  - `helper-client.ts` (513–523), `ingress-health.test.ts`
- **Helper A:** `keepalived.ts` (+ test), `faults.ts`, `main-faults.ts`, `faults-release.test.ts`, `build:faults`.
- **Helper B:** `server.ts` (keepalived routes 208–216 and 398–417, `/v1/dataplane/*` 530–545),
  `main.ts` (129–139), `units.ts` (the standby unit), `validate.ts`.
  - `validate.ts` has about 200 HA keyword hits that have not been read yet. **Diff the uncommitted
    helper changes first.** They belong to the AI-endpoints work.

### 4.5 `apps/control-plane`

- **Dashboard A:**
  - `settings/high-availability/` (about 7,100 lines)
  - `_lib/HaRolesCard.svelte`
- **Dashboard B:**
  - Platform overview: the HA card and findings
  - Fleet page and topology page: the HA role map and badges
  - Nodes page: region, `haProfile` and HA join roles; `EditNodeDialog` region field
  - Settings navigation, palette and subnav: `sections.ts`, `subnav.ts`, `+layout.server.ts` (`manageHa`)
  - `settings/platform` and `settings/policies` buttons
  - `policy-groups.ts`: the steering `ingress` group
  - `settings/clustering`: the HA button
  - `settings/storage` and `PoolCard`: pool failover display
  - Database page: `ReplicasPanel` switchover, failover banner and sync badge
  - `databases/[name]/+page.server.ts`: switchover action and failover load
- **Server A:**
  - `lib/server/ha-turn-on.ts`, `ha-verify*.ts`, `ha-apply-flags.test.ts`, `prober-report.ts`
  - The standby sync in `core.ts` (106–108)
- **Server B:**
  - `hooks.server.ts`: the standby early return 65–76, `controlPlane.start` 128–134, the failover loop 168–191 (becomes the `FleetController` loop), drill, region and member ticks 245–299, the write gate around 374, and the prober path around 400
  - `readyz.ts`
  - `db.ts` (`isControlStandby`)
  - `api-auth.ts` and `csrf.ts`: prober exemptions
  - `routes/api/agent/[...path]` (clock send time)
- **REST A:**
  - `api/v1/ha/` (about 25 routes) and `api/v1/cluster/certificates/`
  - `databases/[name]/{failover,switchover,durability}`
  - `projects/[slug]/ha-target`
- **REST B:**
  - `api/v1/doctor`, `api/v1/ingress/status`
  - The join-token roles in `[...path]/+server.ts` (around line 510)
- **MCP:**
  - Delete 5 tools: `get_ha_status`, `get_ha_init_plan`, `get_ha_checks`, `list_ha_drills`, `get_database_failover`.
  - Delete `mcp/helpers.ts` (the HA steering helpers) and edit `toolsets.ts`.
  - Guard: `mcp-catalogue.test.ts`. The `packages/docs/content/clients/mcp.md` count drops from 281 to 276, and README row 201 goes.

### 4.6 `apps/cli`

- **A:**
  - `commands/ha.ts`, `ha.ts`, `ha-init-flags.ts` (+ test), `drills.ts`
  - `control-enrol.ts` (+ test)
  - `commands/db-failover.ts` (+ test), `commands/db-durability.ts`
- **B:**
  - `ha-checks.ts`: keep `formatFleetDoctor` and move it to `fleet-doctor.ts`
  - `commands/doctor.ts`: drop the HA-doctor fallback
  - `api.ts`: drop the HA client (595–790, 1804–1870) and keep the `/readyz` probe
  - `databases.ts`: split the types
  - `commands/db-replicas.ts`, `commands/db.ts`: `--standby-region` and the usage text
  - `blueprints.ts` (86–110)
  - `main.ts` (118, 246–251)
  - `disk-pool(s).ts`
  - `README.md`

### 4.7 Installer, scripts, deploy, CI, tests, spikes

- **A:**
  - `scripts/install/ha-flags.ts`: its `--object-store` parsing moves to `install/main.ts` if it is still used
  - `scripts/systemd/dataplane.ts`, `systemd/control-follow.ts`, `control-follow.ts` (+ test)
  - `platform-config/control-promote.test.ts`, `pitr-rewind-drill.sh`
  - `.github/workflows/ha.yml`
  - `tests/ha/`, `tests/lab/`
  - Spikes `s2-litestream-follow`, `s3-cas`, `s4-certificates`, `s8-member-failover`, `s9-balancers`. Keep `s10-gateway-forwarder`, because the gateway stays.
- **B:**
  - `install/main.ts` (`--profile`, `--control-standby`, standby env, dataplane unit, standby start order)
  - `install/USAGE.txt`
  - `systemd/control-plane.ts` (`STANDBY_UNIT`)
  - `platform-config/helper.ts` (113)
  - `uninstall.sh`: **keep** removing `yoal-control-plane-standby.service` so old installs still uninstall cleanly
  - `publish.yml` (comments only: Litestream stays)
  - `tests/README.md`
  - `bunfig.toml`
  - `deploy/terraform/{aws,azure,hetzner}`: drop the arbiter IAM role, `yoal/ha/` policies and the LB-steering pools; the default becomes 1 or 2 machines
  - `deploy/cloud-init/*` (`--profile ha` TODO, `--roles`)
  - `deploy/README.md`

## 5. Phases

Work in a **dedicated worktree** off `main`, never in the shared checkout (shared-working-tree memory).
No more than **4 lanes at once**, and lanes do not spawn their own. Each phase ends green on
`bun run check` (typecheck, lint, unit), `scripts/check-migrations.ts` and the openapi/MCP/palette guard
tests before the next starts. Phases 2a–2d run in parallel. Everything else is sequential.

### Phase 0 — Freeze and archive (½ day, one lane)

1. Commit or park the in-flight AI-endpoints work (`0173`, `apps/helper/*`, AI gateway) so the
   removal starts from a clean base.
2. Tag `archive/ha-final` on that commit and push the tag.
3. Generate `docs/archive/ha/MANIFEST.md`: every A path, and every B file with the symbols removed. It
   is produced from the lists in §4 by a script (`scripts/ha-archive-manifest.ts`, deleted again in
   phase 5), so it is exact.
4. Check live installs **read-only**:
   - prod: `/opt/yoal/yoal.env` `YOAL_FEATURE_*` lines, `GET /api/v1/ha/status`, `systemctl list-units 'yoal-*'` on control and `fanless`
   - the Proxmox lab
   - Record what is on. Ask before changing prod.
5. Record decision **D519** ("High availability is removed; seams S1–S9 remain; archive tag") in
   DECISIONS.md. The full row text is in §7.

### Phase 1 — Seams first, no behaviour change (2 days, one lane)

Build S1–S9 while HA still exists, so the HA implementations become the "second implementation" of
each seam. After this phase every HA call site goes through a seam.

- S1 `ControlRole`, with `ControlPlaneService` as the HA implementation for now
- S3 `edgeNodes()`, every caller switched
- S4 `FleetController` + `ControllerStep`; HA steps registered as steps
- S5 the manual `promoteReplica` path split from the auto path
- S8 legacy cluster-key tolerance
- `node-drain` no longer calls switchover directly. It goes through an optional `primaryMover` that
  is absent without HA.

All existing tests, the golden desired state and `tests/ha/sim` must still pass. Ship as a patch
(0.22.x) so the seams bake in prod before anything is deleted.

### Phase 2 — Remove the outside, in parallel (3 days, 4 lanes)

| Lane | Owns | Notes |
|---|---|---|
| 2a Dashboard, REST and MCP | `apps/control-plane` (§4.5) | Update the palette, overview, MCP catalogue tests and mcp.md count. Regenerate `docs/openapi.json`. |
| 2b CLI and user docs | `apps/cli` (§4.6), `packages/docs/content` + `manifest.ts` | Delete `self-hosting/regions.md`. Trim `clustering.md`, `load-balancers.md`, `configuration.md`, `installation.md`, `apps-and-containers.md` (HA keys), `cli/platform.md`, `clients/{cli,rest-api}.md`, `observe/alerts.md`, `introduction.md`, `choose-your-setup.md`. |
| 2c Agent, helper and installer | `apps/agent`, `apps/helper`, `scripts/install`, `scripts/systemd`, `uninstall.sh` (§4.4, §4.7) | Add the leftover-unit cleanup (§6.3). Agent contracts imports stay until phase 3. |
| 2d Tests, CI, deploy and spikes | `tests/ha`, `tests/lab`, `ha.yml`, `spikes/`, `deploy/`, `tests/README.md`, `bunfig.toml` | Nothing else depends on these. |

Lanes touch disjoint paths. Contracts and core are read-only in phase 2, so nothing conflicts except
`docs/` (owned by phase 4).

### Phase 3 — Remove the core (3–4 days, one lane, not parallel)

Core and contracts are too entangled to split. Work inside out:

1. Unregister the HA `ControllerStep`s and delete their code. Swap `ControlPlaneService` for `SingleControlRole`.
2. Delete the core A files (§4.3) and cut the B files.
3. Delete the contracts A files, cut the B files, move the flags to `RETIRED_FEATURE_FLAGS`, and prune `OPT_IN_FEATURES`.
4. Update `schema.ts`, the db `index.ts` standby open and the parity allow-list (Q4).
5. Regenerate `desired-state.golden.json`. Review its diff by hand: it should only lose the HA blocks.

### Phase 4 — Design docs and decisions (1 day, one lane; can overlap phase 3)

The §7 changes.

### Phase 5 — Release (1 day)

1. Ask for the **minor** bump (`bun run version:minor` → 0.23.0). Write the CHANGELOG and WHATS-NEW
   "HA removed" entries, listing the retired flags and the upgrade preflight.
2. Run a canary on the dev worker (linux-box) and `mac-dev`. Then rebuild the lab as a plain fleet
   (Q5). Then update prod, after you approve.
3. Delete `scripts/ha-archive-manifest.ts`.

### Phase 6 — Later (0.24 or later, optional)

A reviewed destructive migration drops the dormant HA tables and columns (Q4). Do it only after every
install is past 0.23 and rollback to 0.22 is no longer offered.

**Rough total:** 10–12 focused days.

## 6. Upgrade safety for installs that ran HA

### 6.1 Preflight gate

A new check runs in the 0.23 self-update preflight and in `yoal doctor` until the Q4 drop. It reads
the env and the dormant tables directly, and **refuses the upgrade** when HA is live. Each refusal
names the line or row and the command to fix it on 0.22. Refused when any of these holds:

- any retired HA flag is set to `1`
- a `control_state` row says standby, or a standby node is enrolled
- any database has `failover_mode != 'manual'` or `durability = 'sync'`
- a steering driver other than `direct` is set
- more than one node carries the ingress set
- any node has a region

### 6.2 Version skew

With HA off, a 0.22 control plane sends no HA blocks (`gateDesiredState`), and 0.22 agents send no HA
heartbeat fields. Mixed 0.22/0.23 fleets are therefore safe in either update order. That safety
rests on the 6.1 gate.

### 6.3 Leftover units

The 0.23 installer and updater disable and remove these from earlier installs:

- `yoal-dataplane.service`
- `yoal-control-follow.service`
- `yoal-control-plane-standby.service`
- any keepalived config the helper wrote

They also delete `/var/lib/yoal/*` HA state: the epoch file and the member cache. `uninstall.sh`
keeps handling them too.

### 6.4 Stored config

Stored config holds the 0.22 `cluster.ha|failover|steering|regions|controlPlane|ingress` keys and the
platform-settings `ha` section. These load and are ignored (S8). The first save after upgrade drops them.

## 7. Docs and decisions

The rule is that docs/ is the source of truth and DECISIONS holds only in-force rows, with IDs never
renumbered.

### 7.1 Move to `docs/archive/ha/`

Move, unchanged apart from a banner at the top ("Archived 2026-12: HA was removed in 0.23. See
HA-REMOVAL.md §9."):

- `HA-PLAN.md`, `HA-PLANES.md`, `HA-FAST.md`, `HA-CONTROL-STANDBY.md`, `HA-DB-FAILOVER.md`
- `build-plan/CONTROL-STANDBY-BUILD.md`, `W9-*.md`, `W11-*.md`, `WAVE-1.md`
- `build-plan/archive/HA-WAVE-*.md`

### 7.2 `CLUSTERING.md`

- Move §6 (control-plane HA), §7.2–§7.4 (steering and certificates), §8.1 (HA levels), §8.3
  (automatic re-placement, if Q2 = remove), §9.3 and §9.6 (database failover) and §11 (failure matrix)
  into `docs/archive/ha/CLUSTERING-HA.md`.
- In their place, leave a single paragraph that links the archive and names the seam.
- Keep everything about nodes, the overlay, placement, moves, replicas, attachments, storage and drain.

### 7.3 Other design docs

- Trim the HA parts from `OPS.md`, `API.md`, `DATABASES.md`, `SCALING.md`, `POOLFS.md` (pool lease follow), `TESTING.md` (HA lanes), `ROADMAP.md`, `SPIKES.md` and `README.md`.
- Update `docs/README.md`: drop the HA rows and add HA-REMOVAL and the archive.

### 7.4 DECISIONS.md

- **Remove** the HA-only rows: D257, D295–D306, D235, D444, D451, plus D298, D303 and D304 if they
  have not already been listed. Their text lives on in the archive tag. Do not reuse the IDs.
- **Amend:**
  - **D5:** drop "warm standbys".
  - **D107:** clustering yes, HA no. Point to D519.
  - **D142:** the SQLite-leased controller stays and runs the scheduler steps. The failover switch
    and its database stage are gone.
  - **D271:** drain lists a primary as unmovable, because switchover is gone.
  - **D272:** Litestream lineage is for control-DB backup only.
  - **D440 and D441:** the fleet doctor no longer includes HA checks. D441 is removed.
  - **D263 and D265–D269:** pools keep their own lease (Q3). Only D269's "follows its lease holder
    after a failover" wording changes, to "after its own pool failover".
- **Add D519:**

  > **High availability is removed and kept behind seams.** 0.23 deletes control-plane standby,
  > ingress set, steering, shared certificates, database auto-failover, sync replicas, regions, the
  > agent plane, HA drills and HA setup. Control role, lease store, edge set, scheduler steps,
  > database promotion and agent capabilities stay as interfaces with single-node implementations
  > ([HA-REMOVAL.md](./HA-REMOVAL.md) §3). The last HA code is tag `archive/ha-final`. The HA tables
  > stay dormant until a reviewed drop.

### 7.5 Memory notes

Mark these superseded once the removal ships: `ha-fast`, `ha-wave5-progress`, `prod-ha-enablement`,
`proxmox-lab`, `disaster-drill`, and the HA part of `nav-redesign-d317`.

## 8. Verification

- **Static checks.**
  - `rg -i 'CONTROL_STANDBY|INGRESS_SET|SHARED_CERTIFICATES|SYNC_REPLICA|DB_AUTO_PROMOTE|PITR_REWIND|STEERING|REGIONS|AGENT_DATAPLANE|SLO_OBJECTS|EXTERNAL_PROBER|ha-init|haPlanes|arbiter'`
    over `apps packages scripts tests deploy` (excluding `docs/archive`) returns only `features.ts`
    (the retired list), migrations, `uninstall.sh`, the §6 preflight and the S8 legacy-key list.
  - `bun run check`, `scripts/check-migrations.ts`, the openapi snapshot, `mcp-catalogue.test.ts`,
    `palette-index.test.ts` and `overview.test.ts`.
- **Golden desired state.** For a single-node and a 2-node fixture, the 0.23 output matches the 0.22
  output with HA flags off, byte for byte, apart from removed HA-only keys that were already absent.
  This is the main proof of "no behaviour change for non-HA installs".
- **Fleet.** On the dev worker plus `mac-dev`, with a 2-node fleet:
  - deploy and redeploy an app
  - run a manual read replica add and promote (Q1)
  - drain a node holding a replica
  - run a fleet rollout and roll it back
  - switch on a public DB proxy
  - check that log ingest from both nodes works
  - check that leftover HA units are gone
- **Upgrade gate.** On a throwaway 0.22 install with `INGRESS_SET=1`, the 0.23 update is refused with
  the fix. After the flag is cleared, it passes.
- **Rollback.** Updating to 0.23 and rolling back to 0.22.x works, because the tables are dormant (Q4).
- **Dashboard.**
  - Platform, Nodes, Fleet, Topology, Settings → Clustering and the database pages render with no
    HA cards or links.
  - Jump-to "failover" finds nothing.
  - Use the isolated `:5199` server recipe.

## 9. Bringing HA back

Bringing HA back means **re-implementing the seams, not reverting the removal.**

1. **Read first.** Start with `docs/archive/ha/` and the HA-PLAN lessons. Then read this document's
   §3: each seam names the archived implementation that plugs into it.
2. **Restore code by path.** Use `git checkout archive/ha-final -- <path>`, with paths from
   `docs/archive/ha/MANIFEST.md`. A-class files come back whole. B-class files are re-threaded
   through the seams instead of copied.
3. **Schema.**
   - Before the Q4 drop: the tables are still there. Re-add them to `schema.ts` and remove them from
     the parity allow-list.
   - After the drop: write new forward migrations. Old numbers are never reused.
4. **Flags.** Move entries from `RETIRED_FEATURE_FLAGS` back to `FEATURE_FLAGS`.
5. **Capabilities.** Bring back the capability constants and the `gateDesiredState` cases. Old agents
   keep working because unknown blocks are gated off.
6. **Tests.** Restore `tests/ha/sim` first. It is deterministic and has no lab dependency. The lab
   and chaos lanes come after.
7. **Suggested order** follows HA-PLANES' priority:
   1. Workloads: the edge set (S3), then steering, then certificates
   2. Database auto-promote (S5)
   3. Agent plane
   4. Control standby (S1, S2)

## 10. Risks

| Risk | Mitigation |
|---|---|
| A non-HA path secretly depended on an HA branch, such as `ingressSet.nodes()` callers or `mayActAsPrimary` loops | Phase 1 routes everything through seams first and ships it on its own. The golden desired-state diff is required. |
| Prod or the lab still has HA flags on | The phase 0 read-only audit and the §6 preflight gate. Ask before changing prod. |
| Old agents mid-rollout | The heartbeat is non-strict. Gated blocks are never sent with flags off (§6.2). |
| Line numbers in §4 drift | Every lane re-greps its own area. The manifest is regenerated at phase 0 on the tagged commit. |
| Removing D-rows loses rationale | The rows stay readable at `archive/ha-final`. The D519 row and the archive banner point there. |
| The uncommitted AI-endpoints work collides with the helper and core edits | Phase 0 step 1. Never `git checkout` files in the shared tree. |
