# Control-plane standby: the missing pieces (C6 completion)

Status: **P0 done, P1 built (2026-11-29)**; P2–P4 not built. It finishes what
[HA-CONTROL-STANDBY.md](../HA-CONTROL-STANDBY.md) assumes exists, on the S2 verdict
([SPIKES.md](../SPIKES.md) §S2: build on `litestream restore -f`, not restore-and-swap).

## Why

Prod turned control-plane HA on (2026-11-29) with one control node. The lease, fencing, enrolment
and promotion code is built and tested, but a second control plane cannot exist yet:

1. Nothing installs a control plane on a second host. `install.sh --join` makes a worker.
2. Nothing restores the control database on a standby or keeps it current, and nothing writes
   `<dataDir>/ha-control-replica.json`. Without it a standby stays `joining`, `canPromote: false`.
3. The pinned Litestream (0.3.13) cannot follow at all. 0.5.x can (`restore -f`), but it cannot
   follow a 0.3 replica, ignores the per-replica `snapshot-interval`/`retention`, and renames its
   release assets (S2 findings 2–3).
4. With one control node, `CONTROL_STANDBY` only adds risk: an R2 outage fences the only control
   plane after 20 s.

## Phases

Each phase ships on its own and leaves prod working.

### P0: checks before code (half a day)

- Find the newest 0.5.x and whether it still lists levels 1–8 on every idle poll (S2: about 9 LIST
  a second, about $100 a month per standby on R2). That decides between upstream as-is, an
  adaptive wrapper (P2) or a longer idle interval.
- Choose the standby host: public IPv4, a different provider or region from `edge`, 2 vCPU / 4 GB
  (CLUSTERING §3.6), on the overlay.

**P0 result (2026-11-29).** v0.5.18 is still the newest release, and it is not safe for the primary:
a writer killed mid-commit gets its uncommitted transaction replicated (upstream #1580, fixed by
#1581 on 2026-11-19, unreleased). The idle-LIST fix (#1606) and the follow cache fix (#1621) are also
unreleased, and #1515 and #1570 (follow stalls) are still open. Decision (owner): build from a pinned
`main` commit, `97bfb3dc` (2026-11-28; upstream CI green except the AWS and GCP credential jobs), as
D272.

### P1: Litestream 0.5 on the primary (new replica lineage)

- Bump the pin and the asset URL (`scripts/platform-config/helper.ts` `litestreamAsset()`), and
  rewrite `scripts/litestream.yml` in the 0.5 shape (`snapshot:`, singular `replica:`), keeping a
  720 h restore window explicitly.
- Write the new lineage to a **new prefix** (`yoal/sqlite-v5/`). The 0.3 replica stays readable until
  its retention passes. The restore drill, `restore.sh` and the identity Litestream unit follow the
  new prefix. Fix `yoal-litestream-identity` (missing `/etc/yoal/litestream-identity.yml` on prod)
  in the same change.
- Sync and monitor intervals at 250 ms (S2: p95 0.73 s; about 3× the PUTs).
- Gate: the restore drill passes against the new prefix on prod, and `yoal-db-fingerprint.ts`
  matches a fresh restore.

**P1 lab (2026-11-29, OrbStack arm64, MinIO, S2 rig with `S2_LITESTREAM_BIN`/`S2_CONFIG`, the shipped
`litestream-v5.yml`).** Steady follower lag p95 1.44 s at a 1 s poll (1.16 s at 250 ms; 0.42 s with
everything at 250 ms). Recovery after a 60 s follower cut 1.5 s, primary cut 2.5 s, store freeze 0.9 s
(S2: 47 s; upstream #1635 added request timeouts). Primary `kill -9` mid-write: integrity ok, the
follower equals a fresh restore, 237 ms of writes lost. Promotion and re-replication to the same path:
identical fingerprints. An idle follower at 1 s makes 1.2 LIST/s (S2: 9.05), about $14 a month on R2.
Built: CI build and sha256 pin, the lineage module (`scripts/release/litestream-lineage.ts`), converge,
installer and dashboard helper, the updater's bundled-binary rollback handling, `yoal-restore` and the
drill reading the live lineage from the unit, and the identity unit started by converge.

**Found for P2.** At boot the control plane writes to its database (`journal_mode = WAL`, Yoal and
Better Auth migrations). On a following standby that would overwrite what the follower applies. A
standby must open `yoal.db` read-only and skip both migration streams, and because every service
shares one handle, promotion becomes a controlled restart into the read-write path. That differs from
W9-SPEC's in-process promotion and needs its own decision.

### P2: the follower (`yoal-control-follow.service`)

Runs only on a host with `YOAL_CONTROL_ROLE=standby`.

- An initial `litestream restore` into the standby data dir, then `restore -f` at 250 ms.
- It writes `ha-control-replica.json` (`restored`, `lagSeconds`, `position` = the `-txid`) by atomic
  rename, comparing its `-txid` with the replica's newest TXID.
- Watchdog: no `-txid` progress for 10 s while the replica moved means kill and restart (S2: 47 s
  to recover without one, 4.3 s with).
- Reader rule: the control plane opens `yoal.db` only once header byte 18 is 1, with
  `busy_timeout` (S2 finding 1). Until then it stays `joining`.
- Promotion check (S2 finding 5): `canPromote` also needs the follower's TXID equal to the replica's
  newest. On promotion the follower stops before the node opens the database read-write and starts
  `litestream replicate` to the same prefix.
- Tests: a unit test for the status writer and watchdog, and the W9 sim plus one Lima/OrbStack lab
  run of the S2 rig against the real units.

### P3: install a standby

- `install.sh --control-standby --join <url>` installs the control-plane release, the follower, the
  agent and Caddy, writes `YOAL_CONTROL_ROLE=standby` and `YOAL_NODE_ID`, and leaves
  `master.key` and `BETTER_AUTH_SECRET` to the enrolment bundle.
- The agent on both control hosts gets `YOAL_CONTROL_LOCAL_URL` so `yoal ha control status` sees
  both, which clears the `flags-consistent` warning.
- Prod gets `YOAL_NODE_ID=<edge's node id>`. This is a one-time lease identity change from
  `private-cloud`: a planned restart, about 40 s of 503 on writes while the new identity waits out
  the old lease. Today the ingress order never matches the holder (CLUSTERING §6.4).

### P4: enrol and prove it (owner)

- Owner: `yoal ha control enrol` (needs a step-up dashboard session), then `--open` on the standby.
- Steering: `control.kieran.dev` must reach the standby after a failover (DNS failover driver on
  the Cloudflare zone, or an external balancer). Without it, promotion works but nobody can reach
  the new primary.
- Drill: a planned switchover and back, then a hard stop of `edge`'s control plane. Record RPO and
  time to promote against CLUSTERING §6.3 (≤ 1 s, about 45 s).

## Owner decisions

1. The standby host (P0).
2. Moving prod's control-DB replication to Litestream 0.5 and a new prefix (P1). It is the one
   change here that touches prod's only continuous copy of `yoal.db`.
3. The R2 cost of an idle follower, once P0 has measured it.

Until P4, the safer setting for prod is `CONTROL_STANDBY` off with `fanless` out of the `control`
role. The other HA flags, the R2 platform store and the `r2-platform` backup target stay as they
are.
