# Yoal — Three-Plane High Availability Design Spec

Status: **implemented & live-verified (Phases 1–5), 2026-12-09.** Amends [HA-PLAN.md](./HA-PLAN.md) (H27, H28, §8–§9) and [CLUSTERING.md](./CLUSTERING.md) (§1, §6, §12). Introduces proposals **H29–H35** and decisions **D295–D298** in [DECISIONS.md](./DECISIONS.md). (Note: mTLS member RPC port was assigned `25100` — `MEMBER_RPC_DEFAULT_PORT` — to remain disjoint from public database access `24000–24999`.)

**Contents:** [0 Summary](#0-summary) · [1 Priority Model & Invariants](#1-priority-model--invariants) · [2 Workloads Plane](#2-workloads-plane-h29) · [3 Agent Plane](#3-agent-plane-h30h32) · [4 Control Plane](#4-control-plane-h33) · [5 Contracts, Checks & Data Model](#5-contracts-checks--data-model-h34) · [6 Setup Experience & Operator Surfaces](#6-setup-experience--operator-surfaces-h35) · [7 Security & Trust Boundaries](#7-security--trust-boundaries) · [8 Failure Matrix](#8-failure-matrix) · [9 Phased Implementation Plan](#9-phased-implementation-plan) · [10 Alternatives, Risks & Open Questions](#10-alternatives-risks--open-questions)

---

## 0. Summary

### The problem with today's monolithic HA model

Today, Yoal models high availability as a single all-or-nothing profile (`single | ha | ha-dr` in [`packages/contracts/src/ha-init.ts`](../packages/contracts/src/ha-init.ts) and [`packages/contracts/src/ha-check.ts`](../packages/contracts/src/ha-check.ts)). Choosing `ha` forces **all concerns on at once**:

1. **Control-plane standby gates workload HA.** `HaDoctorService.#nodesCheck` ([`packages/core/src/ha-doctor.ts:391-396`](../packages/core/src/ha-doctor.ts)) refuses `ha` unless there are at least two online `control` nodes across two zones, and `haInitPlan` turns on `CONTROL_STANDBY` unconditionally. Yet control-plane standby is the hardest component to install and operate—requiring Litestream 0.5 continuous follow, a passkey step-up enrolment ceremony, `master.key` / `BETTER_AUTH_SECRET` replication, and a conditional-write arbiter (and P2–P4 of [CONTROL-STANDBY-BUILD.md](./build-plan/CONTROL-STANDBY-BUILD.md) are still unbuilt).
2. **Risky coupling on single-control fleets.** As [CONTROL-STANDBY-BUILD.md](./build-plan/CONTROL-STANDBY-BUILD.md) notes, turning `CONTROL_STANDBY` on with one control host *reduces* availability: a 20 s object-store blip fences the only control plane.
3. **Unnecessary arbiter and flag sprawl.** `haInitPlan` forces `DB_AUTO_PROMOTE=1` even on 2-data-node fleets where automatic promotion is refused, and blocks basic multi-ingress / multi-replica HA behind `arbiter-conditional-writes`.
4. **The agent's HA role is invisible and unisolated.** [`apps/agent/src/main.ts`](../apps/agent/src/main.ts) runs both the control-loop reconciler and live data-path proxies (`ServiceForwarder`, `ReplicaLinkForwarder`, `verify.ts` site auth, `ingress-health`) in a single Bun process. Restarting or upgrading `yoal-agent` drops active cross-node database connections, and the autonomous W11 database failover transports remain unwired ([HA-DB-FAILOVER.md](./HA-DB-FAILOVER.md)).

### The design: three independent HA planes

This spec splits Yoal HA into **three distinct planes** ordered by strict availability priority:

| Plane | Priority | Default in an HA cluster | Core responsibility | Outage impact if down |
|---|---|---|---|---|
| **1. Workloads** | **Tier 0 — Highest (never goes down)** | **HA** (`ha` or `ha-dr`) | User apps, ingress set, TLS, steering, databases, replication, attachments, off-node artifacts | Direct user/customer outage — unacceptable |
| **2. Agent** | **Tier 1 — High priority HA** | **HA** (`ha`) | Node-level resource management, isolated data-path forwarding, cached desired state, autonomous DB failover & primary discovery | Stops local self-healing, DB failover, or cross-node connections — must survive control-plane loss and agent restarts |
| **3. Control Plane** | **Tier 2 — Optional HA** | **Single** (`single`), opt-in `ha` | Dashboard, API/CLI/MCP mutations, deploys, placement, IAM, settings, audit, cron, `yoal.db` | Deploys and dashboard pause temporarily; **zero effect on running workloads, traffic, or DB failover** |

```mermaid
flowchart TB
  LB["External LB / DNS / VIP Steering"]

  subgraph WP["PLANE 1: WORKLOADS (Tier 0 — Always HA)"]
    ING["Ingress Set (Caddy + shared certs + lame-duck)"]
    APPS["App Replicas (zone-spread, readiness, drain)"]
    DBS["PostgreSQL Primary + Sync/Async Replicas + PITR"]
    OBJ["External Object Store (artifacts, registry, backups)"]
  end

  subgraph AP["PLANE 2: AGENT (Tier 1 — High-Priority HA)"]
    DP["yoal-dataplane (isolated per-node)<br/>ServiceForwarder + primary discovery + auth/health"]
    AG["yoal-agent (watchdog-supervised)<br/>Cached desired state + DatabaseMemberRunner + helper convergence"]
    ARB["Arbiter (conditional writes)<br/>Required only for armed DB auto-failover or CP HA"]
  end

  subgraph CP["PLANE 3: CONTROL PLANE (Tier 2 — Optional HA)"]
    CP1["Primary Control Plane (yoal.db + Litestream backup)<br/>Default: Single mode — safe inside an HA fleet"]
    CP2["Optional Warm Standby (opt-in)<br/>CONTROL_STANDBY + Litestream follow + enrolment"]
  end

  LB --> ING
  ING --> APPS
  APPS --> DP
  DP --> DBS
  AG -. "atomic config swap" .-> DP
  AG <--> |"mTLS peer RPC + lease CAS"| ARB
  AG -. "cached desired state<br/>(survives CP outage)" .-> CP1
  CP1 -. "optional standby" .-> CP2
  CP1 --> OBJ
  DBS --> OBJ
```

### What this unlocks for users

- **Fast, honest HA setup:** An operator with 2–3 machines can enable **Workloads HA + Agent HA** in minutes while keeping **Control Plane = Single**—no second control node, no Litestream follow cost, no passkey enrolment ceremony, no 20 s arbiter write-fence.
- **Zero-downtime agent maintenance:** Splitting live forwarding (`yoal-dataplane`) from the control-loop agent (`yoal-agent`) means agent restarts, crashes, and upgrades never drop database connections or bounce HTTP traffic.
- **Clean upgrade path:** Teams that also require continuous deploy/mutation uptime upgrade only the **Control Plane** plane from `single` → `ha` independently, without reconfiguring workloads or agents.

---

## 1. Priority Model & Invariants

### 1.1 Priority hierarchy

When trade-offs arise between availability, setup friction, and resource isolation, Yoal enforces a strict priority order:

1. **Workloads Plane** wins over everything. Nothing in the Agent or Control Plane may cause a healthy workload replica, ingress route, or database primary to drop user traffic because of control-plane unavailability or routine platform maintenance.
2. **Agent Plane** wins over Control Plane. Every node's runtime must keep workloads converged, keep cross-node attachments alive across agent restarts, and execute armed database failovers autonomously when the control plane is offline.
3. **Control Plane** is explicitly subordinate. It is the source of *intent* (deploys, placement, policy, settings), never a runtime dependency of serving or database failover. Running it in `single` mode inside an HA fleet is a first-class, supported, healthy state—not a warning or degraded half-setup.

### 1.2 New invariants (I17–I20)

Existing invariants **I1–I7** ([CLUSTERING.md §1](./CLUSTERING.md)) and **I11–I16** ([HA-PLAN.md §1.3](./HA-PLAN.md)) stand. This spec adds four plane-separation invariants:

| # | Invariant | Enforced by |
|---|---|---|
| **I17** | **Plane independence:** Enabling Workloads HA and Agent HA never requires `CONTROL_STANDBY`, a second `control` node, or standby enrolment. Control Plane `single` is a valid steady state in an HA fleet. | Per-plane required checks (`HA_PLANE_REQUIRED_CHECKS`), per-plane `haInitPlan`, preflight/UI tests. |
| **I18** | **Agent restart isolation:** Killing, crashing, or upgrading `yoal-agent` on a healthy node drops zero HTTP requests and zero active cross-node database connections. | `yoal-dataplane.service` separation (H30); lab `agent-restart` drill with active traffic + DB writer. |
| **I19** | **Control-plane-less failover floor:** With a `single` control plane stopped, existing workloads keep serving, nodes reboot cleanly from cached desired state, and an armed 3-node Postgres cluster completes primary fencing, promotion, and consumer re-pointing within ≤ 30 s. | Per-node arbiter transport + mTLS peer RPC + `yoal-dataplane` consumer discovery (H31); lab `control-plane-outage` + primary-kill combined scenario. |
| **I20** | **Honest per-plane visibility:** Every operator surface reports each plane's mode, effective health, and blockers separately; a `single` control plane never marks Workloads or Agent health as degraded. | Three-plane status contract (H34), CLI, dashboard, MCP, `/metrics`. |

### 1.3 Availability bounds by plane combination

| Failure scenario | Workloads HA + Agent HA + **Control Single** (recommended default) | Workloads HA + Agent HA + **Control HA** (full R1) |
|---|---|---|
| One ingress node lost | Out of rotation ≤ 15 s (external LB) / 3–5 s (VIP); zero impact on surviving ingress | Same |
| One compute node lost | Zero failed idempotent requests (retried on surviving copy). *Note:* replacement copy schedules once control plane is reachable | Same; replacement copy schedules within grace + 2 min |
| `yoal-agent` crashes or upgrades | **Zero dropped HTTP requests, zero dropped DB connections** (`yoal-dataplane` stays up; `yoal-agent` restarts via systemd in ≤ 3 s) | Same |
| Database primary lost (3 data nodes, armed `sync`) | **Writes back ≤ 30 s, RPO 0** (driven autonomously by Agent plane) | Same |
| Database primary lost (2 data nodes, `manual`) | Hold & page (R6); manual promotion once control plane is up | Hold & page (R6); immediate manual promotion via standby |
| Control-plane host lost | **Serving, routing, TLS, and armed DB failover unaffected.** Dashboard/deploys pause until host recovers or `yoal-restore` runs (~5–15 min from Litestream) | Serving unaffected; dashboard/deploys back in ≤ 60 s (`auto`) or ≤ 15 min (`manual`) |
| Arbiter unreachable (with DB auto-failover armed) | Healthy DB primary keeps serving via H21 failsafe; no new promotions; **single control plane is NOT fenced** (no `CONTROL_STANDBY`!) | Healthy DB primary keeps serving via H21 failsafe; control plane fences after 20 s |
| Whole zone lost (3-zone fleet) | Workloads + DB recover in ≤ 45 s; if lost zone held the single control plane, deploys pause until restored | All three planes recover in ≤ 45–60 s |

Notice row 7: running **Control Plane = Single** inside an HA fleet actually *eliminates* control-plane arbiter-outage fencing while preserving full Workloads and Agent HA.

---

## 2. Workloads Plane (H29)

### 2.1 Scope and ownership

The Workloads plane owns everything required so user-facing apps, static sites, ingress traffic, and managed databases stay online across node and zone failures:

- **Ingress set & traffic steering:** `INGRESS_SET`, `SHARED_CERTIFICATES`, `STEERING`, health endpoint (`/.well-known/yoal/health`), lame-duck drain, PROXY protocol / trusted proxies (H17–H20).
- **Zero-downtime workload lifecycle:** `MULTI_NODE_REPLICAS`, `RELEASE_PHASE` (release commands, readiness/liveness split, drain before stop, canary, per-app spread, image pre-pull) (H25).
- **Stateful data & attachments:** `ENDPOINTS_GATEWAY` (loopback + container gateway attachments, install CA), Postgres streaming replicas, `SYNC_REPLICA`, `PITR_REWIND`, off-node backups & PITR (H23, H24, W10).
- **Off-node platform dependencies:** External object store for releases/uploads/backups (`platform-store`) and registry blobs (`registry-storage`) (H28).
- **Multi-region DR (`ha-dr`):** `REGIONS`, standby-region async replicas, stacked cross-region steering, human-confirmed region promotion (H26).

### 2.2 Modes

| Mode | Meaning | Minimum topology | Feature flags managed |
|---|---|---|---|
| `single` | One edge, no zone-spread requirement, manual recovery | 1 node | None (reverses what Workloads HA enabled) |
| `ha` | Multi-ingress, multi-zone app & DB redundancy, zero-downtime deploys, off-node artifacts | 2+ online nodes in 2+ zones covering `ingress`, `compute`, `data` (3 `data` nodes for automatic DB failover) | `ENDPOINTS_GATEWAY`, `RELEASE_PHASE`, `INGRESS_SET`, `SHARED_CERTIFICATES` (if shared), `STEERING`, `SYNC_REPLICA`, `PITR_REWIND` |
| `ha-dr` | `ha` plus a standby region with async replicas and cross-region steering | `ha` + 1+ online `data` node in a second region | `ha` flags + `REGIONS` |

### 2.3 Key decoupling changes (H29)

1. **No `control` node minimum for Workloads HA.** `nodes` and `zones` checks for the Workloads plane inspect only `ingress`, `compute`, and `data`. A 2-node or 3-node fleet where only `node-a` holds `control` passes Workloads preflight cleanly.
2. **No arbiter blocker for base Workloads HA.** Base Workloads HA (multi-ingress, external LB/VIP/DNS steering, multi-node apps, streaming DB replicas, manual switchover, PITR) needs an external object store for artifacts and backups, **not** conditional-write CAS arbitration. `arbiter-conditional-writes` moves to a conditional requirement:
   - **Info/warn** during Workloads `ha` preflight if no database has `failover: auto` armed.
   - **Hard requirement** when arming `failover: auto` on any database (Agent plane / `yoal db failover --arm`) or enabling Control Plane `ha`.
3. **`DB_AUTO_PROMOTE` leaves the default `ha` flag bundle.** Turning on Workloads HA enables `SYNC_REPLICA` and `PITR_REWIND` (safe, opt-in per database), while `DB_AUTO_PROMOTE` is gated separately under Agent HA / per-database arming once 3 data nodes, arbiter CAS, and a passing drill exist.
4. **Steering choice guidance for Control Plane `single`:** When Control Plane is `single`, preflight recommends a **control-plane-independent steering driver** (`external-lb` or `vip`), and surfaces an informational note if the operator picks a control-plane-driven writer (`dns-failover` or `webhook`): *"DNS/webhook updates pause while your single control plane is down; an external load balancer or VIP continues removing failed ingress nodes automatically."*

---

## 3. Agent Plane (H30–H32)

The Agent plane is elevated from an implicit background daemon into an explicit, high-priority HA layer responsible for keeping every node's workloads reachable, healthy, and capable of autonomous failover.

### 3.1 Why the current agent cannot meet Tier 1 HA

Today, [`apps/agent/src/main.ts`](../apps/agent/src/main.ts) combines two very different failure domains in one Bun process (`yoal-agent.service`, `MemoryMax=192M`):

- **Control-plane reconciliation & observability:** long-polling desired state, heartbeats, systemd unit convergence via `yoal-helper`, Caddy admin API reloads, telemetry/log shipping, image pruning, job/task execution, node self-updates.
- **Live data-path & autonomous failover:**
  - `ServiceForwarder` ([`apps/agent/src/endpoints.ts`](../apps/agent/src/endpoints.ts)) — every cross-node database and storage TCP/TLS connection passes through sockets held in `yoal-agent`'s memory.
  - `ReplicaLinkForwarder` — Postgres WAL streaming links between primary and replica nodes.
  - `PublicDatabaseProxy` — public TLS database proxy listeners on ingress nodes.
  - `verify.ts` / `yoal-access.ts` — forward-auth verification for Caddy routes on `/run/yoal/agent.sock`.
  - `ingress-health.ts` / `LameDuck` — `/.well-known/yoal/health` probe answers for external load balancers.
  - `DatabaseMemberRunner` ([`apps/agent/src/database-member.ts`](../apps/agent/src/database-member.ts)) — currently report-only because per-node arbiter credentials and mTLS peer RPC are unwired ([HA-DB-FAILOVER.md](./HA-DB-FAILOVER.md)).

Because all of those share one process, an OOM in log batching, an unhandled exception in a task runner, or a routine `yoal-agent` upgrade terminates every live database connection and fails ingress health probes on that node.

### 3.2 H30 — Process isolation (`yoal-dataplane.service`) & watchdog hardening

Split each node's agent plane into **two systemd units** with a strict one-way configuration boundary:

```mermaid
flowchart LR
  subgraph Host["Every Yoal Node"]
    direction TB
    AG["yoal-agent.service<br/>(Reconciler & Failover Loop)"]
    SNAP[("/var/lib/yoal/agent/<br/>dataplane-state.json<br/>(atomic rename)")]
    DP["yoal-dataplane.service<br/>(Minimal Live Data Path)"]
    HLP["yoal-helper.service<br/>(Fixed Root Verbs)"]
    CAD["yoal-caddy.service<br/>(HTTP/TLS Edge)"]
    WK["Workloads & Postgres<br/>(systemd units / Podman)"]

    AG -->|"write atomic snapshot +<br/>notify /run/yoal/dataplane.sock"| SNAP
    SNAP --> DP
    AG -->|"converge units"| HLP
    AG -->|"admin API"| CAD
    HLP --> WK
    CAD -->|"auth + health"| DP
    WK <-->|"loopback / gateway DB<br/>& replication links"| DP
  end
```

#### What moves into `yoal-dataplane.service`
1. `ServiceForwarder` (loopback + container gateway consumer listeners, provider overlay TLS listeners, and autonomous DB primary discovery — H31).
2. `ReplicaLinkForwarder` (Postgres WAL streaming forwarder).
3. `PublicDatabaseProxy` (public TLS DB listeners on ingress nodes).
4. Ingress health & lame-duck responder (`/.well-known/yoal/health`, L4 HTTP health listener, `/run/yoal/dataplane-auth.sock` for Caddy forward-auth `verify.ts` + persisted `UsedTokenCache` + `AccessDecisionCache`).
5. **No control-plane HTTP client, no `yoal-helper` root socket access, no telemetry/log batching, no job/task execution.**

#### Lifecycle & reload contract
- `yoal-agent` writes the converged dataplane configuration (endpoints, read endpoints, providers, database member addresses, install-CA bundle, ingress auth secrets/policies, health/lame-duck state) atomically to `/var/lib/yoal/agent/dataplane-state.json` (mode `0640`, `yoal:yoal`) and sends a lightweight `reload` ping over `/run/yoal/dataplane.sock`.
- `yoal-dataplane` reloads routes in place without rebinding unchanged listeners (reusing the exact zero-rebind logic already proven in [`apps/agent/src/endpoints.ts`](../apps/agent/src/endpoints.ts) / spike S10).
- If `yoal-agent` is stopped, crashes, or upgrades:
  - `yoal-dataplane` **keeps running untouched**. Zero DB connections drop, zero WAL streams break, zero Caddy auth requests fail, and `/.well-known/yoal/health` keeps answering `200` (with an internal grace window before reporting `agent-stale` if `yoal-agent` stays dead past 60 s).
- **Separate upgrade cadence:** an update restarts only `yoal-agent`. The agent and the dataplane ship as one binary, so the restarted agent compares its build with the version `yoal-dataplane` reports on `/status` and, when they differ, asks the helper to restart the dataplane once (`POST /v1/dataplane/restart`). Endpoint and replication connections through it reconnect after that one restart; nothing else interrupts them. (Before this, an update never reached the dataplane at all.)
- **Cold-boot autonomy (surviving reboot while Control Plane is down):**
  - On boot, `yoal-dataplane` reads `dataplane-state.json` immediately and binds all listeners without waiting for the control plane.
  - On boot, `yoal-agent` loads `/var/lib/yoal/agent/desired-state.json` (plus cached sealed ingress certs/secrets) and converges Caddy + systemd workloads locally before the first successful control-plane poll. A node reboot during a single-control-plane outage returns to full serving state on its own.
- **Event-loop watchdog:** Both `yoal-agent.service` and `yoal-dataplane.service` switch from `Type=simple` to `Type=notify` with `WatchdogSec=30s`, `Restart=always`, `RestartSec=1s`, and `StartLimitBurst=0` (never permanently give up restarting an HA agent; use `RestartSteps`/`RestartMaxDelaySec=15s` backoff instead). A wedged Bun event loop is killed and recovered automatically by systemd.

### 3.3 H31 — Autonomous Agent Fleet (completing W11 & consumer discovery)

To fulfill **I19** (database failover and discovery work even with a single control plane offline), the Agent plane wires the two prerequisites documented in [HA-DB-FAILOVER.md](./HA-DB-FAILOVER.md):

1. **Per-node scoped arbiter transport (activation-delivered):**
   - Data nodes participating in an armed database receive short-lived or prefix-scoped object-store credentials restricted strictly to `yoal/ha/db/<databaseId>.json` via the node-authenticated activation endpoint (never stored in `yoal.env` or desired state; cached sealed on disk with a TTL so a control-plane outage does not immediately expire arbiter access).
   - `DatabaseMemberRunner` switches from `reportOnlyPeerTransport` to the real `MemberLeaseArbiter` + mTLS `MemberPeerTransport` and advertises `db-member-self-fencing`.
2. **Peer mTLS member RPC (over existing Install CA):**
   - Each data node's `yoal-agent` exposes a minimal mTLS RPC listener on its overlay address (port reserved in the port registry, e.g. `24100`), authenticating peers against `NodeCaIdentity` (`yoal://node/<id>` SAN + revocation check).
   - Three fixed RPC verbs only:
     - `GET /member/:dbId/role` → `{ role: 'primary' | 'replica' | 'fenced', generation, epoch, lsn }` (read by `yoal-dataplane` for consumer discovery and by peers).
     - `POST /member/:dbId/keepalive` → H21 failsafe keep-alive exchange between primary and replicas.
     - `POST /member/:dbId/fence-notice` → W11 §5.0 primary self-fence notification (`{ generation, epoch }`).
3. **Autonomous consumer primary discovery in `yoal-dataplane`:**
   - For every database attachment with `members[]` present in `dataplane-state.json`, `ServiceForwarder` polls each member's `GET /member/:dbId/role` over mTLS every 1.5 s.
   - Applies the exact W11 §6 selection rule (highest-generation `primary`, fail closed on none or a same-generation tie — already implemented in `DatabaseMemberService.consumerTarget()`).
   - Never re-points below the generation the control plane last published for the database (`minGeneration` on each discovery entry). An old primary that answers `primary` at a lower generation, for example one that rebooted before its node removed it, is not a target. Discovery only follows promotions past the published one, which is the control-plane-offline case it exists for.
   - When the winning primary's `(nodeId, generation)` advances, `ServiceForwarder` swaps the upstream in place and drops existing client sockets to the old primary so apps reconnect immediately to the new primary—with **zero control-plane involvement and zero app restarts**.
   - Control plane catches up asynchronously via heartbeats once it returns, reconciling DB rows, rebuilding the old primary with `pg_rewind`, and recording audit/failover events.

### 3.4 H32 — Explicit boundary: what stays in Control Plane vs Agent Plane

Yoal deliberately avoids turning agents into a distributed consensus scheduler (no Raft/etcd cluster, no multi-master placement). This table fixes the exact boundary:

| Capability | Runs on | Survives Control Plane DOWN? | Why |
|---|---|---|---|
| HTTP serving, Caddy routes, active health checks, upstream retries | Workloads + Agent (`yoal-dataplane`) | **Yes** | Cached desired state + local Caddy |
| TLS serving & shared cert delivery | Workloads + Agent | **Yes** (serving); ACME renewals wait until CP returns (certs renew 30 days early) | Sealed certs persisted on every ingress |
| Ingress health probe & lame-duck drain | Agent (`yoal-dataplane`) | **Yes** | Local health evaluator |
| External LB / VIP (`keepalived`) ingress failover | Workloads + Agent | **Yes** | Health probe / VRRP runs independently of CP |
| Local workload crash restart | Agent + systemd | **Yes** | systemd `Restart=` + local watchdog |
| Cross-node DB forwarding & primary discovery | Agent (`yoal-dataplane`) | **Yes** | mTLS member role polling |
| Automatic Postgres fencing + replica promotion (3+ data nodes) | Agent (`DatabaseMemberRunner`) | **Yes** | Arbiter lease CAS + mTLS peer failsafe (W11) |
| Node reboot recovery | Agent + `yoal-dataplane` | **Yes** | Cold-boot from `desired-state.json` & `dataplane-state.json` |
| Telemetry & log retention | Agent (`telemetry-spool.ts`) | **Yes** (spooled to disk, shipped on return) | Bounded disk spool (H28) |
| Re-placing a dead replica onto a *different* compute node | Control Plane (`FailoverService`) | **No** (waits for CP; existing copies keep serving) | Requires global capacity/placement ledger; avoids distributed scheduling complexity |
| DNS / webhook steering record writes | Control Plane (`FailoverService`) | **No** (waits for CP; use `external-lb` or `vip` for CP-free steering) | Provider API credentials stay on CP only |
| Deploys, rollbacks, scaling, IAM, settings, platform cron | Control Plane | **No** | Mutations are single-writer in `yoal.db` |

### 3.5 Agent Plane modes

| Mode | Meaning | Requirements | Capabilities verified |
|---|---|---|---|
| `standard` | Single-process `yoal-agent` (existing behavior for single-node or basic fleets) | Any joined node | None beyond baseline |
| `ha` | Isolated `yoal-dataplane.service`, systemd watchdog, cold-boot cache convergence, autonomous consumer discovery, and (on data nodes with arbiter) W11 member transport | All online nodes run updated agent + `yoal-dataplane` active; healthy watchdog & state cache | `agent-dataplane`, `agent-offline-boot`, `db-consumer-discovery` (plus `db-member-self-fencing` when DB auto-failover is armed) |

---

## 4. Control Plane (H33)

### 4.1 Making non-HA Control Plane a first-class mode inside HA fleets

In Yoal's three-plane architecture, the Control Plane has two clean, fully supported modes inside an HA cluster:

| Dimension | `controlPlane: single` *(default in HA)* | `controlPlane: ha` *(opt-in warm standby)* |
|---|---|---|
| Control nodes required | **1** | **2+** in 2+ zones |
| `YOAL_FEATURE_CONTROL_STANDBY` | `0` (off) | `1` (on) |
| Conditional-write arbiter required? | **No** | **Yes** (fails closed after 20 s without arbiter) |
| Litestream mode | Continuous backup (`yoal-litestream.service`) | Backup on primary + continuous follow (`yoal-control-follow.service`) on standby |
| Secret footprint | `master.key` & `BETTER_AUTH_SECRET` exist on **1 host only** | Copied to standby via passkey step-up enrolment ceremony |
| Setup time | **0 extra steps** (already running) | Enrol standby + configure follow + control domain steering |
| Idle object-store overhead | Negligible (writes only on DB mutations) | ~$14/mo per standby on R2 for follow polling ([CONTROL-STANDBY-BUILD.md](./build-plan/CONTROL-STANDBY-BUILD.md)) |
| Impact if primary control host dies | Apps, ingress, and armed DB failover keep running. Dashboard & deploys pause until host recovers or `yoal-restore` runs (5–15 min RTO, ≤ 1 s RPO) | Apps/DB unaffected. Standby promotes in ≤ 60 s (`auto`) or ≤ 15 min (`manual`), ≤ 1 s RPO |

### 4.2 Hardening `controlPlane: single` for HA fleets

Even when the Control Plane is `single`, an HA fleet expects fast, boring recovery if the control host is lost:

1. **Automated Litestream backup verification:** `controlPlane: single` inside a Workloads HA fleet checks that `yoal-litestream.service` is active against the external platform object store and that a restore drill (`yoal-restore-drill.timer`) succeeded within the last 7 days (warning if stale, never blocking Workloads HA).
2. **One-command cold recovery (`yoal-restore`):** Recovery runbook brings up a replacement control host from Litestream + recovery kit (`master.key`) in under 10 minutes; existing agents automatically reconnect and reconcile without restarting running workloads.
3. **Zero standby confusion:** When `controlPlane === 'single'`, the dashboard and CLI hide standby enrolment/promotion errors and show a clear, calm status: *"Single mode (backed up via Litestream). Workloads and Agents remain HA if this host restarts or goes offline. Upgrade to Warm Standby anytime."*

### 4.3 Upgrading to `controlPlane: ha`

When an operator wants continuous deploy/API availability too:
- They run `yoal ha init --control-plane ha` (or click **Enable Warm Standby** on the Control Plane card in Platform → High availability).
- Only then do `nodes` (2+ `control` nodes), `zones` (2+ zones for `control`), `arbiter-conditional-writes`, `flags-consistent`, and `CONTROL_STANDBY=1` become required checks.
- Demoting back to `controlPlane: single` reverses only `CONTROL_STANDBY` and standby enrolment without touching Workloads or Agent HA.

---

## 5. Contracts, Checks & Data Model (H34)

### 5.1 Cluster config schema (`packages/contracts/src/cluster-config.ts`)

Extend `cluster_config.ha` additively while keeping `ha.profile` fully backwards compatible for existing clients, blueprints, and scripts:

```ts
export const haPlaneNames = ['workloads', 'agent', 'controlPlane'] as const;
export type HaPlaneName = (typeof haPlaneNames)[number];

export const workloadsHaModes = ['single', 'ha', 'ha-dr'] as const;
export type WorkloadsHaMode = (typeof workloadsHaModes)[number];

export const agentHaModes = ['standard', 'ha'] as const;
export type AgentHaMode = (typeof agentHaModes)[number];

export const controlPlaneHaModes = ['single', 'ha'] as const;
export type ControlPlaneHaMode = (typeof controlPlaneHaModes)[number];

export const haPlanesSchema = z.object({
	workloads: z.enum(workloadsHaModes).default('single'),
	agent: z.enum(agentHaModes).default('standard'),
	controlPlane: z.enum(controlPlaneHaModes).default('single'),
});
export type HaPlanes = z.infer<typeof haPlanesSchema>;
```

Each plane records its own `applied` reversal ledger (`appliedByPlane: { workloads?, agent?, controlPlane? }`) so turning off `controlPlane` or `workloads` reverts *only* the flags and cluster settings that specific plane changed.

#### Backwards-compatibility derivation rules
- **Reading an older `cluster_config` row (no `planes` field):**
  - `profile === 'single'` → `{ workloads: 'single', agent: 'standard', controlPlane: 'single' }`
  - `profile === 'ha'` → `{ workloads: 'ha', agent: 'ha', controlPlane: featureEnabled('CONTROL_STANDBY') ? 'ha' : 'single' }`
  - `profile === 'ha-dr'` → `{ workloads: 'ha-dr', agent: 'ha', controlPlane: featureEnabled('CONTROL_STANDBY') ? 'ha' : 'single' }`
- **Writing `planes` always keeps `ha.profile` synced:**
  - `workloads === 'ha-dr'` → `profile = 'ha-dr'`
  - `workloads === 'ha'` → `profile = 'ha'`
  - `workloads === 'single'` → `profile = 'single'`

### 5.2 Per-plane feature flag ownership (`packages/contracts/src/ha-init.ts`)

| Plane | Target mode | Flags required | Cluster settings managed |
|---|---|---|---|
| **Workloads** | `ha` | `ENDPOINTS_GATEWAY`, `RELEASE_PHASE`, `INGRESS_SET`, `SHARED_CERTIFICATES` *(when `certificates=shared`)*, `STEERING`, `SYNC_REPLICA`, `PITR_REWIND` | `steering.driver`, `steering.stacked`, `failover.enabled=true`, `replicas.spread='zone'` |
| **Workloads** | `ha-dr` | Workloads `ha` flags + `REGIONS` | Above + stacked `dns-failover` |
| **Agent** | `ha` | `AGENT_DATAPLANE` *(new opt-in flag during rollout; default on after soak)* | `agent.watchdog=true`, `agent.offlineBoot=true` (or agent desired-state policy) |
| **Agent (per-DB opt-in)** | `db-auto-failover` | `DB_AUTO_PROMOTE` *(only when operator arms a database; never forced by `ha init`)* | Per-database `failover_mode = 'auto'` |
| **Control Plane** | `ha` | `CONTROL_STANDBY` | `ha.planes.controlPlane = 'ha'` |

### 5.3 Per-plane preflight checks (`packages/contracts/src/ha-check.ts`)

Every `HaCheck` gains a `plane: HaPlaneName` tag (via `HA_CHECK_PLANE[id]`), and `HA_PROFILE_REQUIRED_CHECKS` is superseded by **`HA_PLANE_REQUIRED_CHECKS`**:

| Plane | Check IDs | Required when | Notes |
|---|---|---|---|
| **Workloads** | `workload-nodes` *(splits `nodes`)*, `workload-zones` *(splits `zones`)*, `node-capabilities`, `overlay-links`, `certificates`, `steering`, `backups`, `headroom`, `platform-store`, `registry-storage`, `regions` *(for `ha-dr`)* | `workloads !== 'single'` | Checks only `ingress`, `compute`, `data` roles; **never checks `control` count or `arbiter`** |
| **Agent** | `agent-dataplane` *(new)*, `agent-cache` *(new)*, `clocks`, `telemetry-spool`, `agent-member-transport` *(new; required only when a DB is armed for `auto`)* | `agent === 'ha'` | Verifies every online node has `yoal-dataplane` healthy, fresh cached state, acceptable clock skew, and disk telemetry spool |
| **Control Plane** | `control-nodes` *(new)*, `control-zones` *(new)*, `arbiter-conditional-writes`, `flags-consistent`, `control-backup` *(new; warn-only for `single`)* | `controlPlane === 'ha'` *(except `control-backup`, which runs in `single` as info/warn)* | `controlPlane: single` passes with 1 control host and no arbiter |
| **Reversal (`single`/`standard`)** | `ha-dependents` *(tagged per plane)* | Turning a plane down | Each dependent blocks only its own plane (e.g., an enrolled standby blocks `controlPlane: single`, not `workloads: single`; a `sync` DB blocks `workloads: single`, not `controlPlane: single`) |

*Backwards compatibility for check IDs:* Keep existing `nodes` and `zones` IDs in `haCheckIds` (evaluating the plane-scoped role set for the requested plane/report) or emit plane-scoped subjects (`subject: { kind: 'plane', id: 'workloads' | 'controlPlane' }`) so scripts keying on `haCheckIds` never break.

### 5.4 New agent capabilities & heartbeat fields

Add to [`packages/contracts/src/agent.ts`](../packages/contracts/src/agent.ts):
- Capabilities:
  - `agent-dataplane`: node runs isolated `yoal-dataplane.service`.
  - `agent-offline-boot`: node converges cached desired state before first control-plane contact.
  - `db-consumer-discovery`: `yoal-dataplane` polls database members over mTLS and swaps primaries autonomously.
  - Existing `db-member-self-fencing`: node holds scoped arbiter transport + peer mTLS RPC.
- Heartbeat block `agentPlane`:
  ```ts
  agentPlane?: {
    dataplaneActive: boolean;
    dataplaneVersion: string;
    dataplaneReloadedAt: string | null;
    cachedStateVersion: number | null;
    watchdogEnabled: boolean;
    memberRpcPort: number | null;
  }
  ```

### 5.5 Database schema changes

- **Zero breaking migrations.** `cluster_config` is already a JSON settings row parsed through `clusterConfigSchema` with defaults.
- **One small additive migration (`0155_ha_planes.sql`):**
  - Add `agent_plane_json TEXT` to `nodes` (stores latest `agentPlane` heartbeat summary for `ha doctor` and dashboard cards).
  - Add `plane TEXT NOT NULL DEFAULT 'workloads'` to `ha_drills` so drill history groups cleanly by plane (`workloads | agent | controlPlane`).

---

## 6. Setup Experience & Operator Surfaces (H35)

### 6.1 The new 3-step HA setup (default path)

An operator setting up a production HA fleet no longer touches control-plane standby at all on day one:

```sh
# 1. First machine (control + ingress + compute + data)
curl -fsSL https://<yoal>/install.sh | sudo sh -s -- \
  --domain control.example.org --content-domain apps.example.org \
  --zone zone-a --object-store s3://my-yoal-platform

# 2. Second (and optionally third) machine — worker/member, NO control role needed.
#    `yoal nodes enrol --zone zone-b` prints this line; in an HA fleet (or after install.sh
#    --profile ha) a token without --roles already means ingress,compute,data (D302).
curl -fsSL https://control.example.org/install/node.sh | sudo sh -s -- \
  --token <one-use> --zone zone-b --roles ingress,compute,data

# 3. Turn HA on: Workloads = HA, Agent = HA, Control Plane = Single (default). One pass: it has
#    the control plane set the missing YOAL_FEATURE_* lines and restart, then applies (D301).
yoal ha init --steering external-lb --yes
```

Later, if the team wants continuous deploy/dashboard uptime too:

```sh
# Optional Day-2 upgrade: add a standby control host and enable Control Plane HA
curl -fsSL https://control.example.org/install/node.sh | sudo sh -s -- \
  --token <one-use> --zone zone-b --roles control --control-standby
yoal ha control enrol --node node-b --csr /tmp/control.csr --out /tmp/node-b.enrol.json
yoal ha init --control-plane ha --yes
```

### 6.2 CLI surface (`apps/cli/src/commands/ha.ts`)

| Command | Behavior |
|---|---|
| `yoal ha init` | Plans/applies per plane. Defaults to `--workloads ha --agent ha` (leaving `--control-plane` at its current value, `single` on new installs). Sets missing feature flags through the control plane's settings helper and applies in one pass (D301); `--print-only` prints the `yoal.env` lines instead. |
| `yoal ha init --workloads <single\|ha\|ha-dr> --agent <standard\|ha> --control-plane <single\|ha>` | Explicit per-plane targeting; omitted planes stay unchanged. |
| `yoal ha init --profile <single\|ha\|ha-dr>` | Kept for backwards compatibility: `--profile ha` maps to `workloads=ha, agent=ha` (does **not** force `controlPlane=ha`, prints a one-line note on how to add `--control-plane ha`). `--profile single` returns all three planes to single/standard. |
| `yoal ha status` | Prints three clear sections (**Workloads**, **Agent**, **Control Plane**) with mode, effective health, and plain-English blast radius. |
| `yoal ha preflight [--plane workloads\|agent\|control-plane]` | Runs checks for all planes or a single plane; exits `1` only if a required check for a targeted/enabled plane fails. |
| `yoal ha drill --plane <workloads\|agent\|control-plane>` | Runs drills scoped to a plane. Adds two new built-in scenarios: `agent-restart` (kills `yoal-agent` under load and asserts 0 dropped HTTP/DB calls) and `control-plane-outage` (pauses single control plane and verifies serving + DB failover continue). |

### 6.3 Dashboard (`Platform → High availability`)

Replace the single monolithic 6-step wizard in [`_GuidedSetup.svelte`](../apps/control-plane/src/routes/(dashboard)/settings/high-availability/_GuidedSetup.svelte) with **three plane cards** at the top of the page, ordered by priority:

1. **Workloads** *(Priority 1 — Always HA)*
   - Mode selector: `Single` · `HA` · `HA + DR`
   - Focused setup drawer (4 steps): **Machines** (`ingress`, `compute`, `data` in 2+ zones) → **Shared storage** (external object store + registry) → **Traffic** (steering + certs; with `external-lb` it lists the balancer's origins: every ingress machine at its WireGuard endpoint IP, marked public or private, plus the ports to forward and the `:8099` health probe) → **Apply**
2. **Agent** *(Priority 2 — High-Priority HA)*
   - Mode selector: `Standard` · `HA (Isolated & Autonomous)`
   - Focused setup drawer (3 steps): **Isolated Dataplane** (`yoal-dataplane` status across nodes) → **Autonomous DB Failover** *(optional, links to per-DB arming + arbiter check)* → **Apply**
3. **Control Plane** *(Priority 3 — Optional HA)*
   - Mode selector: `Single (with Litestream backup)` · `Warm Standby (HA)`
   - Explicit status callout when `Single`: *"Safe inside an HA fleet. If this control host goes down, apps, ingress, and databases stay online; dashboard and deploys pause until recovered."*
   - Focused setup drawer (only opens when upgrading to `Warm Standby`): **Standby Host** (2+ `control` nodes in 2+ zones) → **Arbiter** (conditional-write probe) → **Enrol Standby** (passkey ceremony + Litestream follow) → **Apply**

Each card shows its own badge (`HA`, `Single`, `Attention needed`) and only the checks belonging to that plane.

### 6.4 Blueprints (`packages/contracts/src/blueprint.ts`)

Extend `cluster:` in `yoal.blueprint.yaml` (preserving existing keys):

```yaml
cluster:
  ha:
    workloads: ha          # single | ha | ha-dr
    agent: ha              # standard | ha
    controlPlane: single   # single | ha (optional)
  requires:
    zones: 2
    ingressNodes: 2
    dataNodes: 3
  steering:
    driver: external-lb
    drainSeconds: 20
```

---

## 7. Security & Trust Boundaries

| Boundary | Rule |
|---|---|
| **`yoal-dataplane` least privilege** | Runs as `yoal:yoal` with full systemd hardening (`NoNewPrivileges`, `ProtectSystem=strict`, empty `CapabilityBoundingSet`). Has **no access** to `/run/yoal/helper.sock` (cannot start/stop units or touch root verbs) and **no access** to the node's control-plane auth token. |
| **Control Plane `single` secret minimization** | Keeping Control Plane in `single` mode keeps `/etc/yoal/master.key` and `BETTER_AUTH_SECRET` on a single host instead of replicating them to standbys—reducing the high-value secret blast radius for fleets that do not need standby control planes. |
| **Scoped arbiter credentials on data nodes** | Arbiter credentials delivered to data nodes for W11 DB failover are scoped strictly to `yoal/ha/db/*` (object-store prefix policy / IAM role). A compromised data node cannot touch `yoal/ha/control-lease.json`, `yoal/sqlite-v5/`, or backup prefixes. |
| **Peer mTLS RPC** | Every `GET /member/:dbId/role`, `keepalive`, and `fence-notice` requires mutual TLS signed by the install CA (`NodeCaIdentity`), verifies the `yoal://node/<id>` URI SAN against desired state's member list, and checks the revoked-serial list. |
| **Cold-boot cache protection** | `desired-state.json` and `dataplane-state.json` are `0640 yoal:yoal`; sealed TLS private keys and arbiter credentials remain encrypted at rest using the node's machine-bound key (mode `0600`). |

---

## 8. Failure Matrix

Every scenario below is evaluated against the **recommended default HA fleet** (`Workloads: ha`, `Agent: ha`, `Control Plane: single`) and must pass in the W1 lab:

| Fault | Workloads Plane | Agent Plane | Control Plane | Expected outcome |
|---|---|---|---|---|
| `yoal-agent` killed (`SIGKILL`) on a compute/ingress node | Unaffected | `yoal-dataplane` stays live; systemd restarts `yoal-agent` in ≤ 2 s | Sees brief gap, no failover triggered | **0 dropped HTTP requests, 0 dropped DB connections** (I18) |
| `yoal-agent` hangs (deadlock / `SIGSTOP`) | Unaffected | Systemd `WatchdogSec=30s` kills & restarts `yoal-agent`; `yoal-dataplane` unaffected | Sees brief gap | Auto-recovers within ~35 s; 0 dropped connections |
| `yoal-dataplane` crashes | Brief reconnect on that node only; other nodes unaffected | Systemd restarts in ≤ 1 s from `dataplane-state.json`; ingress health returns `503` while down | Alert fires on heartbeat | Other nodes absorb HTTP traffic; local DB pools reconnect in ~1 s |
| Single control plane host powered off | **100% serving** (apps, ingress, TLS, DBs) | Agents serve cached state, spool telemetry, run armed DB failover & discovery | Down (deploys/dashboard unavailable) | Zero user-facing outage for ≥ 24 h (I11, I19); control plane restores from Litestream |
| Data primary dies **while single control plane is down** (3 data nodes, armed `sync`) | Writes pause ≤ 30 s, then resume with RPO 0 | Primary self-fences; sync replica wins arbiter CAS & promotes; `yoal-dataplane` on all compute nodes discovers new primary over mTLS | Down; reconciles DB row & triggers `pg_rewind` when back | **Writes back ≤ 30 s, RPO 0, zero app restarts** (I19) |
| Worker node reboots **while single control plane is down** | Node's workloads & routes come back on boot | `yoal-dataplane` & `yoal-agent` boot from local snapshots | Down | Node rejoins serving pool without control plane |
| Arbiter unreachable for 10 min | **100% serving** | Primary DB keeps running via H21 peer failsafe; no new promotions | **Unaffected** (`CONTROL_STANDBY` is off!) | Zero outage across all 3 planes |
| Compute node lost (with single control plane UP) | Surviving copies serve immediately | Surviving agents healthy | `FailoverService` re-places lost copies after grace | Zero failed idempotent requests; replica count restored |
| Whole zone lost (contains single control plane + DB primary + 1 ingress + 1 app copy) | Surviving zones serve HTTP + promote DB primary in ≤ 45 s | Surviving agents promote DB & update `yoal-dataplane` | Down until restored in surviving zone | **User traffic & writes survive automatically**; operator restores control plane from Litestream |

---

## 9. Phased Implementation Plan

Each phase ships independently behind opt-in flags, preserves byte-identical single-node behavior (single-node regression gate), and delivers standalone operator value.

| Phase | Scope | Primary files | Flag / Gate | Rough size |
|---|---|---|---|---|
| **P1 — Plane Split (Contracts, Preflight, CLI & UI)** | Split `cluster_config.ha` into `planes`, tag all `HaCheck`s by plane, decouple Workloads HA from `CONTROL_STANDBY` & arbiter, move `DB_AUTO_PROMOTE` out of default `haInitPlan`, update `yoal ha init/status/preflight`, rebuild Platform → High availability into 3 plane cards. | `packages/contracts/src/{cluster-config,ha-check,ha-init,blueprint}.ts`, `packages/core/src/{ha-doctor,ha-init-service,ha-service,ha-preflight}.ts`, `apps/cli/src/commands/ha.ts`, `apps/control-plane/src/routes/(dashboard)/settings/high-availability/**`, `apps/control-plane/src/routes/api/v1/ha/**` | No new flag needed (backwards-compatible additive schema). **Immediately unblocks real Workloads HA with a single control plane.** | 5–7 days |
| **P2 — Agent Process Isolation (`yoal-dataplane`) & Watchdog** | Build `apps/dataplane` (or `yoal-dataplane` entrypoint sharing `endpoints.ts`, `replica-links.ts`, `public-db.ts`, `verify.ts`, `ingress-health.ts`), atomic `dataplane-state.json` + reload socket, `Type=notify` watchdog on both units, cold-boot convergence from cached state, installer & updater support, `agent-restart` drill. | `apps/agent/src/{main,endpoints,ingress-health,verify,node-update}.ts`, `scripts/systemd/yoal-{agent,dataplane}.service`, `scripts/install/**`, `packages/core/src/ha-drill-runner.ts` | `YOAL_FEATURE_AGENT_DATAPLANE` (opt-in until 24 h soak & `agent-restart` drill pass). | 8–10 days |
| **P3 — Autonomous Agent Fleet (W11 Transport + Consumer Discovery)** | Wire prefix-scoped per-node arbiter credentials via activation, install-CA mTLS member RPC (`role`, `keepalive`, `fence-notice`), autonomous primary discovery in `yoal-dataplane`'s `ServiceForwarder`, advertise `db-consumer-discovery` & `db-member-self-fencing`, add `control-plane-outage` + primary-kill combined lab scenario. | `apps/agent/src/{database-member,endpoints,member-rpc,node-ca}.ts`, `packages/core/src/{database-failover-policy-service,nodes}.ts`, `tests/ha/**` | Existing `DB_AUTO_PROMOTE` + W11 §3 arming gates. Lab chaos: 20/20 runs with single CP stopped. | 10–14 days |
| **P4 — Control Plane Optional HA Completion** | Finish P2–P4 of [CONTROL-STANDBY-BUILD.md](./build-plan/CONTROL-STANDBY-BUILD.md) (`yoal-control-follow.service`, `install.sh --control-standby`, dashboard standby enrolment flow) cleanly scoped inside the Control Plane card. | `scripts/systemd/yoal-control-follow.service`, `scripts/install/**`, `packages/core/src/control-*.ts`, dashboard Control Plane drawer | Existing `CONTROL_STANDBY` flag. | 8–10 days |
| **P5 — Observability, Blueprints, Docs & Soak** | Per-plane `/metrics` gauges (`yoal_ha_plane_state{plane="..."}`), `ha.plane_degraded` alert, blueprint `cluster.ha` assertions, update [HA-PLAN.md](./HA-PLAN.md), [CLUSTERING.md](./CLUSTERING.md), [OPS.md](./OPS.md), promote H29–H35 to D295+ in [DECISIONS.md](./DECISIONS.md), 30-day soak on the 3-plane reference topology. | `packages/core/src/{metrics,alerts,blueprints-ha}.ts`, `docs/*.md`, `packages/docs/content/**` | All planes verified in weekly lab & reference soak. | 4–5 days |

**Critical win of this ordering:** **Phase 1 alone** removes the #1 user friction point in under a week—letting real fleets enable Workloads HA cleanly with a single control plane today—while Phases 2 and 3 systematically harden the Agent plane to Tier 1 autonomy.

---

## 10. Alternatives, Risks & Open Questions

### 10.1 Alternatives considered

| Alternative | Why not chosen |
|---|---|
| **Keep monolithic `ha` profile, downgrade Control Plane checks to warnings** | Hides a real architectural choice inside noisy warnings; `CONTROL_STANDBY` would still be bundled in `haInitPlan` flags, and operators could not intentionally express "Workloads HA + Control Plane Single" as a clean, green state. |
| **Move replica re-placement and DNS steering into a Raft/peer-elected agent quorum** | Turns Yoal's lightweight agent into a distributed consensus control plane (rebuilding etcd/Kubernetes, violating CLUSTERING §0). External LB / VIP already handle CP-free ingress failover, and existing app replicas already absorb compute node loss until CP returns. *Trigger to revisit:* a paying fleet that cannot use an external LB or VIP and requires automatic DNS writes during multi-hour single-CP outages. |
| **Replace `ServiceForwarder` with Caddy L4 instead of `yoal-dataplane`** | Would still leave `verify.ts` auth, `ingress-health`, `PublicDatabaseProxy`, and mTLS member primary discovery needing an isolated host process; keeping the proven Bun forwarder (S10) inside a dedicated `yoal-dataplane` unit gives one tiny, testable process for all node-local data-path duties. |

### 10.2 Risks and mitigations

| Risk | Mitigation |
|---|---|
| **Stale `dataplane-state.json` drift between `yoal-agent` and `yoal-dataplane`** | Every snapshot carries a monotonic `version` and SHA-256 digest; `yoal-agent` polls `yoal-dataplane`'s applied version on every heartbeat and flags drift in `agent-dataplane` doctor check. |
| **Operators forget that `controlPlane: single` needs Litestream backups verified** | `control-backup` check runs whenever `workloads !== 'single'` and `controlPlane === 'single'`, surfacing an amber warning (not a hard blocker) if no restore drill passed in the last 7 days. |
| **Memory overhead of a second Bun process (`yoal-dataplane`) on small nodes** | `yoal-dataplane` imports zero reconciler/telemetry/job/AI/Kubernetes modules; target RSS ≤ 45 MiB (`MemoryMax=96M`), and on `agent: standard` (single-node installs) it stays embedded in `yoal-agent` with zero extra footprint. |
| **Mixed-version fleets during Phase 2 rollout** | Controlled by `YOAL_FEATURE_AGENT_DATAPLANE` and the `agent-dataplane` capability; older agents continue running the embedded forwarder seamlessly until updated. |

### 10.3 Open questions (with proposed defaults)

| # | Question | Proposed default | Decide before |
|---|---|---|---|
| **Q1** | Should `yoal ha init --profile ha` (legacy flag) default to `controlPlane: single` or `controlPlane: ha`? | `controlPlane: single` (matching the new safer default, with a clear note pointing to `--control-plane ha`). Existing installs that already have `CONTROL_STANDBY=1` keep `controlPlane: ha`. | Phase 1 |
| **Q2** | Should `yoal-dataplane` be a separate compiled binary (`yoal-dataplane`) or a subcommand of the existing agent binary (`yoal-agent dataplane`)? | Subcommand (`yoal-agent dataplane`) in a separate systemd unit (`yoal-dataplane.service`) — one artifact to build, sign, and ship, while still getting full OS process/restart/cgroup isolation. | Phase 2 |
| **Q3** | Should `agent: ha` be bundled automatically when enabling `workloads: ha`, or toggled separately? | Paired by default in `yoal ha init` (`workloads=ha` selects `agent=ha`), while still displayed and diagnosed as its own plane (and independently toggleable via `--agent standard` during staged rollouts). | Phase 1 |
| **Q4** | What port should the data-node mTLS member RPC listener use? | Reserve `24100` in the port registry (overlay-interface only, firewalled from underlay). | Phase 3 |
