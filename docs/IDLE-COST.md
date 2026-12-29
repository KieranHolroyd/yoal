# Idle cost: where an idle node spends CPU

Status: **current**. Measured on prod on 2026-12-17. Prod is `edge`, 12 cores, release 0.22.1
(`21080151`, D290 and D500 deployed), 2 nodes, 21 running workload units, a 274 MB `yoal.db`.
Nobody was deploying, and the only dashboard traffic was one open tab. This file models the hot
paths so later optimisations can be ranked and checked. Earlier rounds: D290 (journal polling,
26% → 0.9% of a core) and D500 (agent loop wakeups).

Re-measure with `sudo bash scripts/idle-profile.sh 60` on the node. It is read-only. It prints CPU
per process, the Bun GC/JS thread split, exec() calls (systemctl by verb and unit kind) and the
control plane's request mix. Compare the before and after runs of every change on the same node.

## 1. The budget

About **0.9–1.25 cores** are busy on a node doing nothing. All figures are % of one core. Where
two figures are given, they are the range across 30–60 s windows in that half hour.

| Process | Idle CPU | Of which | Section |
|---|---|---|---|
| Control plane (Bun) | 9.7% → **47.6%** | GC 5.7% → 35–37%; JS 6–10%; mimalloc 2% | H1, H5 |
| `yoal-agent` (Bun) | **27.5%** | GC 23%; JS 3.3–3.8% | H1, H6 |
| Litestream (identity DB only) | **17–21%** | Retention listing and compaction, not replication | H2 |
| ClickHouse | **14–16%** | Mostly the telemetry rollup (attributed, not proven) | H3 |
| `yoal-helper` + systemd | 6–8% | `systemctl show` spawns, and systemd answering them | H4 |
| RustFS | 0.3–3.5% | Serving Litestream's listings | H2 |
| Caddy | 1.1% | Health checks, admin API | H6 |
| Six small Bun daemons (mail, identity, dataplane, builder, ai-gateway, studio) | 0.4–0.8% each | GC and timers | H7 |
| nats, zot, journald, pgbouncer, postgres | < 0.7% each | | — |

Not in the budget, but found while measuring: **the platform `yoal.db` has no Litestream process
on prod**. Only `litestream-identity-v5` runs. That is a backup gap, not a hot path. Turning it on
adds roughly another H2 (17–21%) unless H2 is fixed first.

## 2. The model

Each hot path is modelled as **cost = rate × unit cost × scale**, with the scale term naming what
it grows with. W is workloads on the node, F functions, M database members, N nodes, D databases,
R applied releases.

Two effects cut across the paths:

1. **GC headroom (H1).** A Bun process whose memory footprint is near its cgroup `MemoryMax`
   spends several times its JS time in GC. Below the threshold, GC cost is roughly proportional to
   allocation. Above it, GC runs continuously whatever the allocation rate. Every allocation saved
   elsewhere is worth little while a process sits above the threshold.
2. **Idle writes are multiplied by replication.** Every idle write to `yoal.db` or `identity.db`
   becomes WAL that Litestream syncs, compacts and lists (H2). Writers while idle: the failover
   lease CAS every 5 s, heartbeat `UPDATE nodes` plus resource upserts every 10 s per node,
   log-record inserts, `control_state` inserts with HA on, and maintenance.

## 3. Hot paths, ranked by measured idle cost

### H1. Bun GC pressure from memory headroom (agent ~23%, control plane up to ~37%)

**Evidence.** The agent's seven `HeapHelper` (GC marker) threads were busy in every one-second
sample (21–42 ticks/s), against 3–5 ticks/s for its JS thread. In `perf`, GC threads were 78% of
the agent's samples and JIT'd JS under 5%. The agent's RSS is 199–204 MB under `MemoryMax=192M`.
The control plane's GC was bursty at RSS ~800 MB of its 1 GiB limit (GC 5.7%). Twenty minutes
later its RSS was 821–828 MB and GC had become continuous (35–37%). The small daemons have RSS
around 140 MB under 256–1024 MB limits, and their GC is 0.3–0.6%.

**Mechanism (hypothesis, reproduced locally).** JSC starts collecting continuously once the
process footprint passes about 80% of its RAM size. Bun appears to take that RAM size from the
cgroup limit. Local repro (`bun 1.4.5`, 146 MB live heap, light timer allocation):
`BUN_JSC_forceRAMSize=192M` gave 6.4% of a core, while 256M gave 1.3%, 384M 2.0% and the default
1.7%. The number of GC markers (1, 2 or 7) made no difference (5.8–5.9%), so the fix is headroom,
not fewer markers. This updates the 2026-12-06 suggestion of `BUN_JSC_numberOfGCMarkers=2`.

**Model.** `C_gc ≈ a × allocation rate` while `footprint / limit < ~0.8`. Above that ratio,
`C_gc ≈ continuous` (about 20–35% of a core here) and largely independent of allocation.

**Options.**
- Give the agent headroom: `MemoryMax` from 192M to ~384M, or keep the hard cap and set
  `BUN_JSC_forceRAMSize` above it. The second trades GC CPU for an OOM-kill risk at the cap.
- Do the same for the control plane (1 GiB, 820+ MB RSS), and find out what its ~540 MB of anon
  memory is, using a heap snapshot on a non-prod node.
- Cut the agent's baseline. Even `yoal-agent ai-gateway` sits at 138 MB RSS, so most of it is the
  loaded bundle, not state (H7).

**Verify.** Section 2 of `idle-profile.sh`: `gc=` should fall to under 1% with `js=` unchanged.
Try it on a lab node first. It needs an agent restart, and on prod that needs asking.

### H2. Litestream housekeeping (17–21% per replicated DB)

**Evidence.** `perf` on the identity Litestream, resolved with `go tool addr2line` (the binary is
stripped, but its line tables are not). Inclusive shares of samples:
`DB.EnforceL0RetentionByTime` 38%, run by `Store.monitorL0Retention` and paging an S3 listing
through `s3.fileIterator.Next`; `DB.Compact` 15%; AWS SDK middleware about 37%; WAL sync 0.2%.
The DB is 3.8 MB and barely written.

**Mechanism.** Litestream v0.5 periodically lists every L0 file in the replica to enforce L0
retention, and compacts on a schedule. With `sync-interval: 1s`, L0 accumulates files quickly.
`scripts/litestream-v5.yml` and `scripts/litestream-identity-v5.yml` leave `l0-retention`,
`l0-retention-check-interval` and `levels` at upstream defaults. The binary accepts all three.

**Model.** `C ≈ (1 / check interval) × L0 object count × per-object SDK cost`, plus compaction
per level interval. The scale is databases replicated (2 once `yoal.db` replication runs again),
not traffic.

**Options.** Set `l0-retention-check-interval` to minutes rather than seconds, and check the L0
object count in the bucket (if it is large, deletion may be falling behind). Revisit the
compaction `levels`. Keep `sync-interval: 1s`, because that is the RPO and costs almost nothing.

**Verify.** Section 1: the Litestream row. Then `perf` again: `EnforceL0RetentionByTime` should be
gone from the top.

### H3. ClickHouse telemetry rollup re-rolls 48 hours every minute (~10–15%)

**Evidence.** Maintenance runs every 60 s and calls `telemetry.rollupHourly()` with no window
(`packages/core/src/maintenance.ts:319`). The default window is `now − rawRetentionHours` (48 h)
(`packages/core/src/telemetry.ts:1305-1309`). Each call runs a `uniqExact` over `traffic_1m`, then
four `INSERT … SELECT` rollups (traffic, databases, storage, brokers) that rewrite every hourly row
of the last 48 h with a new version. ClickHouse shows 14–16% CPU with no user queries, and its
`QueryPipelineEx` threads made ~146 write calls in 30 s. The writer user cannot read
`system.query_log`, so the attribution is by elimination.

**Model.** `rows read ≈ 48 h × 60 × series × 4 tables` and `rows written ≈ 48 × series × 4` per
minute. The scale is series (hosts, databases, buckets, brokers) times the retention window.
Replacing-merge work follows the writes.

**Options.** Each minute, re-roll only the hours that are still open or that closed since the last
run (1–2 hours). Run a full-window re-roll at most hourly or on boot. The pruning caveat in the
function's comment (never re-roll the oldest, shrinking hour) still holds, and gets easier.

**Verify.** Section 1: ClickHouse row. Give the writer role read on `system.query_log` (or use the
admin user once) to confirm the attribution before and after.

### H4. Workload status by `systemctl show` spawn (~5–7% across helper and systemd)

**Evidence.** 97 `systemctl` execs per 30 s from the helper (3.2/s), all `show`. Per 30 s: 60 for
`wld_` units, 20 `db_`, 8 `st_`, 4 `reg_`, 4 `mq_`. Four function units are asked every ~3.75 s;
the other units every 10 s. The helper's children use 1.7% and systemd 2.3–3.7%, which works out
at about 1.3 ms of CPU per call.

**Sources.** The heartbeat's `refreshReports` asks once per workload every 10 s
(`apps/agent/src/runtime.ts:278`). The function scheduler asks again for each function every 5 s
(`apps/agent/src/function-scheduler.ts:225`). The durability pass asks for each database member
every 2 s (`apps/agent/src/agent/databases.ts:91-111`). Each ask is one helper call and one spawn
(`apps/helper/src/systemd.ts`).

**Model.** `rate ≈ W/10 + F/5 + M/2` spawns per second, at ~1.3 ms each.

**Options.** Let the helper answer one status request for many units with one
`systemctl show u1 u2 …`, or through a long-lived D-Bus connection. Have the function scheduler
reuse the heartbeat's snapshot when it is fresh. Either change makes this O(1) spawns per tick
instead of O(W).

**Verify.** Section 3: `systemctl: show` counts.

### H5. Control-plane JS: long-poll handlers and timers (6–10%, plus their GC)

**Requests measured over 30 s, 2 nodes:** `/readyz` 37 (Caddy health checks), `log-records` 19,
`events/lease` 15, `desired-state` 8, `logs` 7, `heartbeat` 6, `tasks/lease` 3, `jobs/lease` 3,
plus `telemetry`, `uptime`, `email/outbox`, `certificates`, `builds/next` and `pipelines/claim`
at 2 each. That is about 3 requests/s.

**The held requests poll the DB from inside the handler**
(`apps/control-plane/src/routes/api/agent/[...path]/+server.ts`):
- `desired-state?wait=8` reads `state_version` every 1 s while it waits (lines 50–66).
- `tasks/lease` and `jobs/lease` (`wait` up to 20 s) query every 250 ms (lines 175, 193).
- `email/outbox` queries every 500 ms (line 236).

Per node that is about 1 + 4 + 4 queries per second, plus 2 more on the mail node. Each is cheap
and indexed, but each wakes the event loop and allocates promises, which feeds H1. The model is
**≈ 9 × N + 2 wakeups/s**, about 20/s on prod.

**Timers** (all primary-only, all running on a single node):

| Timer | Every | Per tick | Grows with |
|---|---|---|---|
| Failover controller | 5 s | Lease CAS **write** (renews every tick by design: `failover-service.ts:193-197`), full `nodes` select and `nodes.view()` per node, then pools, rollouts, scheduling… | N, workloads |
| Maintenance | 60 s | ~60–100 statements. `usage.captureSnapshots` reads four whole tables before checking its daily marker (`usage.ts:260-275`). `cron.sweep` runs a `NOT IN` delete and a `ROW_NUMBER()` over all terminal `cron_runs` (`cron-service.ts:657-676`). Plus H3. Page openings (D527) add no statement while nobody navigates, and one delete a day. | Orgs, history |
| Log indexer | 5 s | ~28 cursor reads over 7 SQLite log sources | Log sources |
| DB member and replica tick | 5 s | Recovery steps. With `SYNC_REPLICA`, one object-store GET per lease-holding DB (`database-member-service.ts:1865-1868`) | D |
| Alerts | 20 s | One indexed query; full status-page re-render every 10 min | Rules, pages |
| Cron, flows, jobs, log drains, both drill types | 5–10 s each | One indexed query each when idle | — |
| Inbox host mirror | 2 s | Synchronous `existsSync` and `readFileSync` + `JSON.parse` of the update and config status files (`apps/control-plane/src/lib/server/inbox.ts:503-508`) | — |
| Control standby lease | 10 s | Arbiter GET and a `control_state` insert (HA only) | — |

At prod's size (2 nodes, 37 usage snapshots, no cron runs) none of these is expensive by itself.
They matter as wakeup and allocation sources (H1), and the history-scanning sweeps grow with time.

**Options.** Replace handler sleep-polling with an in-process waiter woken by `projects.bump()` and
by task, job and outbox enqueue. Check the daily marker before `captureSnapshots` scans. Make the
cron sweep incremental. Weigh the failover lease's every-tick renew (a deliberate fencing choice)
against a `renewBeforeMs` of half the TTL, and record the decision.

**Verify.** Section 2: control plane `js=`. Section 4: the request mix (should be unchanged).

### H6. Agent JS: heartbeat and drains (~3.5%)

- **Heartbeat every 10 s.** The Caddy liveness probe is `GET /config/`, which makes Caddy
  serialise its whole config; the agent then throws the body away (`apps/agent/src/caddy.ts:70-75`).
  `GET /id/catch-all` is already used by `hasId` (`caddy.ts:87`). One helper status per workload
  (H4). A full Zod parse and stringify of the report.
- **Ingress health** runs every 5 s (`apps/agent/src/agent/edge.ts:80`) and again on every
  heartbeat (`heartbeat.ts:169`). Each run `stat`s every applied release (`releases.ts:517`), so
  `R × (1/5 + 1/10)` stats per second.
- **Log drains.** One helper call per workload every 2 s (`log-drain.ts:12`, `:183`), and 13
  platform units every 5 s (`platform-log-drain.ts:15`, `:143`). The helper answers from the D290
  follower's memory, so the cost is IPC and JSON in both processes: `W/2 + 2.6` calls per second.
- **Function scheduler** every 5 s: one status (H4) plus one HTTP probe per function
  (`function-scheduler.ts:303`).

**Options.** Use `/id/catch-all` for liveness. Keep a release-presence set maintained by
`ensureRelease` and `gc`, and compute ingress health once per heartbeat. Make the drains
event-driven from the follower's cursor, as D500 did for log records, and batch the 13 platform
units into one call.

### H7. Baseline memory of the small Bun daemons

`yoal-agent mail|identity|dataplane|ai-gateway` and `yoal-builder` each hold 138–157 MB of RSS
while doing almost nothing: about 0.75 GB per node. This is a memory cost more than a CPU one,
and each daemon's GC is 0.3–0.6%. It is the same binary with every module loaded. Lazy-importing
each subcommand's graph would shrink all of them, and the agent too (H1).

## 4. Paths that cost nothing on prod today but scale

These are off, or have nothing to do, on prod. Their idle cost appears when the feature is on:

| Path | Idle rate when on | Scale | Where |
|---|---|---|---|
| DB member/durability pass (HA databases) | 2 s; helper `memberStatus` (loopback probe or `podman exec psql`); arbiter GET on the primary | M | `apps/agent/src/agent/databases.ts:91-111`, `database-member.ts:282-330` |
| Dataplane consumer discovery | 1.5 s; one new mTLS socket per call, no pooling | consumer DBs × members | `apps/agent/src/dataplane.ts:282-292`, `member-rpc.ts:277`, `:517` |
| Sync-replica lease read (control plane) | 5 s; one object-store GET per DB | D with sync | `database-member-service.ts:1865-1868` |
| Control standby lease | 10 s; arbiter GET plus a write | — | `control-plane-service.ts:173` |
| Storage stats fallback | 60 s; lists every object, up to 10 pages per bucket, when the scanner is stale | buckets × objects | `apps/agent/src/storage-stats.ts:197-230` |
| PITR `archive_timeout` | 60 s; a WAL push per DB when WAL changed | PITR DBs | `apps/helper/src/pitr.ts:38` |
| AI gateway limit sync | 2 s; one POST per gateway when there is more than one | gateways | `apps/ai-gateway/src/limit-sync.ts:33-44` |
| Builder polls (role on) | 5 s builds plus 3 s pipelines; 30 s each when the role is off | builder nodes | `apps/builder/src/config.ts:303`, `:315` |
| Caddy active health checks | 5 s per balanced copy | copies × routes | `packages/site-config/src/compile.ts:318-338` |
| Event lease (nodes with brokers) | 2 s POST, always (0.5/s measured) | broker nodes | `apps/agent/src/event-publisher.ts:39` |

## 5. Optimisation plan and status

All seven paths (H1–H7) are implemented on 2026-12-17 and awaiting rollout + before/after
re-measurement with `scripts/idle-profile.sh 60`:

| # | Change | Expected saving on prod | Status |
|---|---|---|---|
| 1 | H1: GC headroom (`MemoryMax=384M` on agent, `2G` on control plane) | ~20% + ~25–35% of a core | Implemented in `scripts/systemd/{agent,control-plane}.ts`, static units, join scripts/UI |
| 2 | H2: Litestream v0.5 `l0-retention: 5m`, `l0-retention-check-interval: 5m`, `levels: 2m/10m/1h` | ~13–15% per replicated DB | Implemented in `scripts/litestream-v5.yml` & `scripts/litestream-identity-v5.yml` |
| 3 | H3: Incremental ClickHouse hourly rollup (6 h full backstop, 5 m boundary grace, 10 m prune) | most of ~10–15% | Implemented in `packages/core/src/maintenance.ts` & `telemetry.ts` |
| 4 | H4: Batched workload status (`POST /v1/workloads/status` → single `systemctl show u1 u2 …`) + fresh snapshot reuse in `FunctionScheduler` | ~4–6% | Implemented in `apps/helper/src/{systemd,server}.ts` & `apps/agent/src/{helper-client,runtime,function-scheduler}.ts` |
| 5 | H5: Event-driven `SignalWaiter`/`KeyedSignalWaiter` on `desired-state`, `tasks/lease`, `jobs/lease`, `email/outbox`; SQL-filtered `captureSnapshots`; short-circuited `cron.sweep`; adaptive 2 s / 30 s inbox host mirror | Part of the 6–10%, plus GC churn | Implemented in `packages/core/src/{waiter,projects,nodes,node-tasks,jobs,email,usage,cron-service}.ts` & `apps/control-plane` |
| 6 | H6: Caddy liveness via `/id/catch-all`, release-presence cache (60 s disk verify), ingress health dedup, batched workload & platform log drains (`POST /v1/{workloads/logs,platform-logs}/batch`) | ~1–2% + ~95% fewer helper IPC calls | Implemented in `apps/agent/src/{caddy,releases,helper-client,log-drain,platform-log-drain}.ts`, `agent/{edge,heartbeat}.ts`, `apps/helper/src/server.ts` |
| 7 | H7: Lazy subcommand imports in `apps/agent/src/main.ts` & `agent/subcommands.ts` | ~0.4–0.5 GB RAM per node across daemons | Implemented |

## 6. How this was measured

All of it was read-only on prod, 2026-12-17 02:30–03:00 UTC:

- `/proc/<pid>/stat` and `/proc/<pid>/task/*/stat` deltas over 30–60 s windows, as
  `scripts/idle-profile.sh` does.
- `perf record -e cpu-clock -g -p <pid>`. Hardware cycle events are not available on this box.
  Bun's symbols are stripped, so `perf` shows only thread and DSO shares (`HeapHelper` vs
  `[anon:JSJITCode]`). For the Go binary, `perf script -F ip` was resolved locally with
  `go tool addr2line`.
- `bpftrace` on `sched:sched_process_exec`. The `execve` syscall tracepoints miss Bun's spawns
  (they come from pool threads), so argv is read from the new image's `mm->arg_start`.
- The control plane's request lines, by tracing `read` and `recvfrom` buffers.
- The GC headroom repro used a throwaway script (a 146 MB live heap plus 200 small
  JSON round-trips every 100 ms) under `BUN_JSC_forceRAMSize`.

Findings from the code inventory that turned out to be wrong: `nodes.token_hash` is `UNIQUE`, so
node authentication is indexed, not a scan. The function-scheduler watchdog itself is cheap; its
cost is the extra status spawns (H4).
