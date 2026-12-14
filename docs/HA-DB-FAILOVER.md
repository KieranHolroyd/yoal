# Automatic database failover (W11) — operator notes

Status: **built, off by default (2026-12-11).** The node member machine, the per-node arbiter
transport, the mTLS member RPC and dataplane consumer discovery are wired (D297). Nothing promotes
automatically until every gate below is on and a drill has passed; the default per-database policy
is `manual`. Lab evidence for the ≤ 30 s bound is still outstanding (the 2026-12-10 lab drills ran
in manual mode).

Spec: [`docs/build-plan/W11-SPEC.md`](./build-plan/W11-SPEC.md) Revision 4. The model is
[`docs/build-plan/W11-MODEL.md`](./build-plan/W11-MODEL.md). Timing work: [HA-FAST.md](./HA-FAST.md).

## What is wired

1. **Arbiter transport and peer channel.** Data nodes fetch scoped arbiter credentials
   (`GET /api/agent/ha/arbiter`, `apps/agent/src/arbiter-transport.ts`) and serve mTLS member RPCs
   on overlay port 25100 (`apps/agent/src/member-rpc.ts`). An agent advertises
   `db-member-self-fencing` only once its arbiter transport is ready; until then the member machine
   stays report-only.
2. **Consumer discovery.** Under `DB_AUTO_PROMOTE`, `yoal-dataplane` asks member agents for
   `{role, generation}` every 1.5 s and swaps `ServiceForwarder` upstreams in place
   (`apps/agent/src/dataplane.ts`), so consumers follow a promotion with the control plane down.
3. **Reporting.** A promotion or fence wakes the agent's heartbeat (D300), so the control plane
   records it within about a second when it is up.

## Enabling checklist (after the lab)

- Every data node advertises **both** `db-member` and `db-member-self-fencing`.
- The operator has set `YOAL_DB_MEMBER_SELF_FENCING=1` after the lab proved node-side fencing. The
  capability is the real signal; the environment variable is an additional assertion. Neither alone
  installs the controller.
- `DB_AUTO_PROMOTE` is on **and** the per-database policy is `auto`. `manual` is the default and is
  never promoted automatically.
- Arming refuses unless all W11-SPEC §3 conditions hold: engine Postgres; `sync`, or `async` with
  `acceptDataLoss`; at least three data nodes in two zones; a cross-node streaming replica; every
  member `db-member`; every data node `db-member-self-fencing`; no planned switchover or open sync
  change; a passed drill within 30 days that measured ≤30 s and proved an arbiter CAS.

## Arming, disarming, drilling

```sh
yoal db failover <database>                     # policy, evidence, every refusal
yoal db failover <database> --arm --yes         # sync: no extra flag
yoal db failover <database> --arm --yes --accept-data-loss   # async only
yoal db failover <database> --disarm            # immediate; never fences a healthy primary
yoal db failover <database> --drill --target <disposable-database>
```

A drill **never promotes the production database**: it must name a disposable target with a
cross-node replica. The drill records the measured time to writable; `arbiterTested` is set only
when the drill's acquired generation is actually held by its target in the arbiter. `lostCommits`
is measured (D306): before the promotion the target's primary writes 20 rows to
`yoal_drill_commits` in the disposable database, each its own autocommit, and records how many it
acknowledged (`probing`); the promotion starts only once all 20 were, and the time-to-writable clock
is read then, so the probe never counts (`promoting`); after it completes the new primary counts the
rows up to the highest acknowledged one (`counting`), and `lostCommits = acknowledged − counted`.
Both run as the internal `database.drillProbe` node task, on agents that advertise
`db-drill-probe`. A probe or count with no answer within 2 minutes ends the drill; a failed or
missing count, or an older agent, leaves `lostCommits` `null`, and a `sync` drill only passes with a
measured 0, so `auto` stays refused (`drill-lost-commits`) rather than claiming RPO 0. An async drill
records the measured loss as evidence; arming it still needs `acceptDataLoss`.

Every arm, disarm, drill start/completion, reconciled promotion, invalid promotion and two-primary
observation is audited (`database.failover.*`). Member events (`fence-failed`,
`fence-notice-missed`, `promotion-failed`, …) ride the heartbeat and are audited and alerted.

## What the node machine does

- Replica: a candidate only when its stream is down for 5 s, the lease has expired by the arbiter's
  clock, the policy is armed and it is the named sync member (or async with data-loss acceptance),
  and it has not answered the primary's keep-alive within one TTL. A valid `fencing {generation,
  epoch}` notice from the lease holder waives the debounce and the TTL block for **that generation
  only**; it never waives the stream-down fact, an unexpired lease or eligibility.
- Candidate: CAS `generation + 1`, `pg_ctl promote` on the replica workload, clear the sync setting
  **on that same promoted workload**, report the generation/LSN. A lost CAS re-follows. A CAS win
  whose promote fails keeps renewing the `changing` lease and retries; it never leaves a won
  generation with no promoter, and it fences if the lease moves while `pg_ctl promote` runs. The 2 s
  fence-notice window starts after the fence is confirmed; fence and fan-out times are reported
  separately.
- Primary: renews from the arbiter; on a higher generation/other holder, an unprovable lease beyond
  one TTL without the failsafe, or an expired lease, it stops writes/read-only **first and confirms**
  it, then sends the notice within 2 s (including the peer lookup), and only then reports `fenced`.
  A fence that cannot be confirmed is retried and reported (`fence-failed`).
- Old primary: never resumes; desired state's rewind/rebuild re-attaches it as a replica.
- Control plane: only a reader here — it reconciles a promotion reported while it was down, never
  lowers a generation, alerts/audits invalid promotions and two primaries, and re-points the
  row/endpoints/PITR stanza.
