# Yoal — Faster HA: failover, setup, control-plane takeover and runtime cost

Status: **plan + build, 2026-12-11.** Extends [HA-PLANES.md](./HA-PLANES.md) and
[HA-PLAN.md](./HA-PLAN.md). Introduces proposals **H36–H43** and decisions **D299–D306** in
[DECISIONS.md](./DECISIONS.md). Nothing here changes a safety rule of W9-SPEC or W11-SPEC: the
lease TTLs, the fence-before-promote order and the stream-down debounce stay as specified. Every
saving comes from removing waits that are not part of the safety argument: fixed sleeps, sweeps
on a slow timer, a heartbeat that does not wake, and manual steps.

**Contents:** [1 Where the time goes](#1-where-the-time-goes-today) ·
[2 Database failover](#2-database-failover-h36h37) · [3 Setup](#3-setup-h38h39) ·
[4 Control-plane takeover](#4-control-plane-takeover-h40h41) ·
[5 Runtime cost](#5-runtime-cost-h42) · [6 Targets](#6-targets-and-how-they-are-proven) ·
[7 Not changed](#7-not-changed-and-follow-ups)

---

## 1. Where the time goes today

Measured on the Proxmox lab on 2026-12-10 (build 0.19.43). Timers are read from code at `bec29b96`.

### 1.1 Database primary lost, manual promotion with `--accept-data-loss` (74 s measured)

| Step | Wait | Where |
|---|---|---|
| Node still looks reachable (heartbeat < 30 s old), so the failover is recorded `pending` | 0–30 s | `database-replica-service.ts` `begin()` / `nodeReachable()` |
| `pending` → `promoting` is only re-checked by the **60 s maintenance sweep** | **0–60 s** | `maintenance.ts:97` → `databaseReplicas.tick()` |
| Replica node's desired-state long-poll | ~1 s | `api/agent/[...path]` 1 s server poll |
| Agent replication loop sleeps **5 s** before acting | 0–5 s | `apps/agent/src/main.ts` `databaseReplicationLoop` |
| `pg_ctl promote -w`, recovery poll, stop + rename | 3–10 s | `apps/helper/src/systemd.ts` |
| Result rides the **next 10 s heartbeat**; nothing wakes it | 0–10 s | `heartbeatLoop` (only cloud shells call `wakeHeartbeat`) |
| Control plane repoints; consumers pull desired state | ~1–2 s | `database-replica-service.ts`, `ServiceForwarder` |

The 60 s sweep and the 10 s heartbeat account for most of the 74 s.

### 1.2 Automatic (W11) path

The code is wired: per-node arbiter transport, mTLS member RPC and dataplane consumer discovery
(D297; `apps/agent/src/arbiter-transport.ts`, `member-rpc.ts`, `dataplane.ts`). It is off by
default behind `SYNC_REPLICA`, `DB_AUTO_PROMOTE`, `YOAL_DB_MEMBER_SELF_FENCING`, `failover: auto`
and a passed drill. [HA-DB-FAILOVER.md](./HA-DB-FAILOVER.md) still says it is not wired; that is
stale (fixed in this change). The W11 budget is ≤ 29 s (W11-SPEC §9) and is unchanged here.

### 1.3 Setup

From bare machines to Workloads + Agent HA takes two `yoal ha init` passes with a hand edit of
`/etc/yoal/yoal.env` and a control-plane restart between them (the CLI cannot apply flags; only the
dashboard's Turn on step can). Worker joins default to `compute,data` and zone `default`, so a
fresh three-node fleet fails preflight on ingress count and zone count. The CLI's printed join line
has no `--zone`.

### 1.4 Control-plane takeover

Lease renew 10 s, TTL 30 s, the old primary fences at 20 s, and a standby takes over only after the
lease object has been unchanged for 40 s (W9-SPEC). After winning the lease, the standby is still a
read-only process: someone must stop `yoal-control-follow`, change `YOAL_CONTROL_ROLE` and restart
`yoal-control-plane` by hand. The follower unit still points at the Litestream 0.3 config and binary
although prod replicates on the 0.5 lineage (D272), and the installer's `--control-standby` only
writes env lines. A settings change made on the primary can be reverted at restart because the
platform-env sync runs before the lease role is known.

### 1.5 Runtime cost on small nodes

Per data node, every 2 s per database: a Postgres member probe plus an arbiter GET. The heartbeat
runs a **second** probe per member every 10 s. The durability loop is serial, so one hung probe
(15 s timeout) stalls every database on the node. Dataplane discovery fires every 1.5 s with a
1.5 s timeout and no in-flight guard, so ticks overlap on a slow peer. The control-plane standby
tick and the maintenance sweep can also overlap themselves. The helper's `pg_ctl promote` call has
no timeout.

---

## 2. Database failover (H36–H37)

### H36 — Promotions advance on the 5 s tick, not the 60 s sweep (D299)

`DatabaseReplicaService.tick()` (pending fence → promoting when the old node has gone silent and
data loss was accepted; fence timeout) runs on the primary control plane's existing 5 s
`databaseMembers` interval as well as the maintenance sweep. Same decision, same evidence; it is
just checked twelve times as often. Saves up to 60 s.

### H37 — The agent wakes on a promotion instead of sleeping (D300)

- The replication loop's 5 s sleep becomes wakeable. A desired-state apply that adds or changes a
  promotion, rewind, fence or replica task wakes it at once. The 5 s sleep stays as the fallback.
- The heartbeat wakes as soon as the node has something the control plane is waiting for: a
  finished promotion or rewind, or a member event (`promoted`, `fenced`, `fence-failed`,
  `promotion-failed`). This reuses `wakeHeartbeat()` (today only cloud shells use it). Saves up to
  10 s and keeps the control plane's view of a promoted generation current.

### H43 — Drills measure acknowledged-commit loss, so `sync` can be armed (D306)

Arming `auto` on a `sync` database requires a passed drill with `lostCommits = 0`, but no drill
measured it: `completeDrill()` records `null` by design ("never hard-coded to 0"), so the refusal
`drill-lost-commits` blocked every sync database and the ≤ 30 s path could never be turned on. A
drill now writes 20 numbered rows (separate autocommit inserts) through the disposable target's
primary before the promotion, with a new internal `database.drillProbe` node task (`database.call`
cannot autocommit), and counts the acknowledged rows on the new primary afterwards:
`lostCommits = acknowledged − counted`. A count that fails or times out leaves `null` (unmeasured),
never 0, and a `sync` drill then fails. The time-to-writable clock starts when the promotion starts,
so the probe phase is not counted. Phases: `probing → promoting → counting → done`, advanced on a
5 s tick. Nodes need an agent that advertises `db-drill-probe`. The arming rules are unchanged.

**Result for §1.1:** silence threshold (30 s, unchanged) + ≤ 5 s tick + ~1 s poll + promote + ~1 s
report + ~1 s consumers: about **40 s worst case, down from 74–100 s**. The automatic path stays at
W11's ≤ 29 s and also benefits from the faster report.

## 3. Setup (H38–H39)

### H38 — `yoal ha init` applies in one pass (D301)

When flags are missing, `yoal ha init --yes` asks the control plane to apply them through the same
`configure` request the dashboard's Turn on step uses (root helper writes `yoal.env`, restarts the
control plane, reverts on a failed start). The CLI waits for `/readyz` and the new build's feature
set, then writes the cluster settings in the same run. It falls back to printing the lines exactly
as today when the caller is not the owner, the install is not a release, or there is more than one
control-plane host. `--print-only` keeps today's behaviour on purpose.

Built as `POST /api/v1/ha/apply-flags` (not MCP) behind the dashboard's own owner gate. **Limit:**
under D129 that gate is session-only, so with a stock `yoal login` API key the CLI still prints the
lines; one pass from the CLI needs either a key without the session-only condition or a decision to
widen the gate (e.g. step-up for API keys).

### H39 — HA-aware joins (D302)

- Once the Workloads plane is `ha` (or `ha-dr`), or `INGRESS_SET` is on (so joins before the first
  `ha init` count), a join token created without roles gives the worker `ingress,compute,data`
  instead of `compute,data`. Explicit roles always win; the first (edge) token is unchanged.
- `yoal nodes enrol` takes `--zone` and prints one join line that includes `--zone` and `--roles`,
  like the dashboard's join command already does. When the fleet is HA and `--zone` is omitted, the
  CLI warns that the node will land in zone `default`.

## 4. Control-plane takeover (H40–H41)

### H40 — A standby that wins the lease finishes its own promotion (D303)

When a `YOAL_CONTROL_ROLE=standby` process reaches role `primary` (lease won, evidence checked,
epoch persisted), it asks the root helper for a fixed verb, `controlPromote`, which:

1. stops and disables `yoal-control-follow.service` (the follower must not write after promotion);
2. rewrites `YOAL_CONTROL_ROLE=primary` in `/etc/yoal/yoal.env` (backup kept);
3. restarts `yoal-control-plane.service`.

The restarted process opens `yoal.db` read-write, runs migrations, starts the maintenance and
failover loops, and keeps the lease it already holds (same epoch). Agents already rotate on a 503
from a non-primary (`control-endpoints.ts`), provided `YOAL_CONTROL_ADDRESSES` lists both hosts.
Pointing the dashboard hostname at the new primary is still the operator's steering (§7).

### H41 — Standby plumbing that should already work (D304)

- `yoal-control-follow` runs the Litestream 0.5 lineage: `/etc/yoal/litestream-v5.yml` and the
  release's pinned `litestream/litestream` binary, falling back to the old paths only when the 0.5
  files are absent.
- `install.sh --control-standby` enables and starts `yoal-control-follow` before
  `yoal-control-plane`, waits (up to 15 min) for the restore, and leaves `yoal-litestream` off so a
  standby never writes into the primary's replica. `--join --control-standby` is refused: a worker
  join (`node.sh`) installs no control plane. A token-driven standby join is a follow-up.
- `controlPromote` also turns on `yoal-litestream` on the new primary, so its writes are replicated.
- The platform-env sync at start waits for the lease role. Only a node that is primary (or has
  `CONTROL_STANDBY` off) may write settings; a standby only applies records. This fixes the
  settings revert on restart.
- The standby lease tick gets an in-flight guard, like the failover controller already has.

The W9 timers (renew 10 s, TTL 30 s, fence 20 s, takeover after 40 s unchanged) stay. With H40 the
takeover is about **45–55 s** with no human, instead of 40 s plus a manual restart.

## 5. Runtime cost (H42, D305)

- **One probe per member per pass.** The heartbeat reuses the durability loop's last member status
  when it is at most 5 s old, instead of probing again. That halves the steady Postgres probe rate.
- **No head-of-line blocking.** The durability loop probes databases concurrently (at most 4 at a
  time). A hung probe delays only its own database.
- **No self-overlap.** Dataplane discovery skips a tick while the previous one is still running.
  The maintenance sweep skips a tick while the last one runs.
- **Bounded promote.** The helper's `pg_ctl promote` call gets an explicit timeout (90 s), so a
  wedged exec cannot hold a podman lock indefinitely.

## 6. Targets and how they are proven

| Scenario | Before | Target | Proof |
|---|---|---|---|
| DB primary power-off, manual promote with accepted data loss | 74 s | ≤ 40 s | lab drill (`bun probe.ts --write`) |
| DB primary power-off, W11 `auto` (3 data nodes, sync) | not runnable in lab mode | ≤ 30 s (W11 §9) | lab drill after arming |
| Control-plane host power-off with a standby | manual | ≤ 60 s to a serving primary, no human | lab drill |
| Bare 3 machines → Workloads + Agent HA | 2 init passes + hand edit + restart | `install` ×3 + `ha init --yes` | timed walkthrough |
| Probes per data node per minute (1 DB, 2 members) | ~42 | ~30, never overlapping | unit tests on the loops |

Unit tests cover each change. The lab drills are the acceptance; they need a canary release and the
lab update, which waits for the owner's go-ahead.

## 7. Not changed, and follow-ups

- **Lease TTLs and the stream-down debounce.** Shortening them changes the W9/W11 models' bounds
  and must be re-checked against the models first. Candidate follow-up: a `fast` timer profile
  (TTL 10 s, debounce 3 s) once the models are re-run.
- **Faster silence for accepted-data-loss promotions.** Treating an expired W11 member lease (15 s)
  as proof of silence would cut the manual path by another ~15 s on fleets with self-fencing on.
- **Standby join by token.** Today a standby is installed with `install.sh --control-standby`, not
  through `node.sh`. Also unverified: the installer's post-start `bootstrapNode` against a read-only
  standby.
- **Control hostname steering.** Moving the dashboard hostname to the new control primary needs a
  steering driver for the platform origin; today it is the operator's DNS/LB.
- **Ingress drain on an agent restart.** The ~20 s lame-duck drain runs on every agent stop. With
  the dataplane split it may be skippable when only the agent restarts; this needs a check of who
  serves the health endpoint.
- **The lease-expiry fence never resumes in manual mode** (open owner question, 2026-12-10).
