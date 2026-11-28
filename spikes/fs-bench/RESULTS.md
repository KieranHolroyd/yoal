# Pooled filesystem bake-off: results (2026-11-27)

Before building an Unraid-style pooled filesystem in Rust ([pooled FS research](../../docs/) is not
yet a design doc), we measured what existing systems cost against a plain disk. Two environments:

| | **GCP testbed** (primary) | **Box** (secondary) |
|---|---|---|
| Machines | 3 × e2-standard-2 (2 vCPU, 8 GiB), europe-west2-b, Ubuntu 24.04, kernel 7.0 (gcp) | 1 Proxmox VM (4 vCPU, 7 GiB), kernel 7.0 HWE; 3 privileged Incus containers on a local bridge |
| Disks | per node 100 GB pd-ssd (used) + 200 GB pd-standard | one 12 GiB XFS LV per node, all on one virtual disk |
| Network | 0.5 ms RTT, 4 Gbit/s, MTU 1460 | 0.08 ms, 30 Gbit/s (software bridge) |
| Harness | `tests/testbed` (Terraform + Ansible), run `full1` | `spikes/fs-bench` (bash) |

The box shares one CPU pool and one disk across all "nodes", so its distributed numbers measure
software cost, not cluster throughput. Treat GCP as the reference; the box mainly confirms patterns.

**Method.** Every test runs from node 1, with page caches dropped on every node before each read
test. fio `psync`: sequential 1 MiB write/read of a 16 GiB file (2× client RAM); random 4 KiB
read/write, 4 jobs, `O_DIRECT` (a filesystem that refuses it is rerun buffered and marked);
"flush" = 4 KiB writes with `fdatasync` after each, p50 of the fdatasync. Small files: 10,000 ×
4 KiB in 20 directories (create, stat, read, rename, unlink), then create + fsync of 300 files.
**+20 ms** = netem 10 ms each way between nodes (a long-distance link). **Node loss** = write
2 GiB of random data, SIGKILL node 2's storage daemon 2 s in, check the write, a degraded
read-back, a new write, then the time until the system reports every chunk at its copy count.
Every distributed system keeps **2 copies**.

## GCP results

| | XFS | mergerfs | mergerfs + passthrough | MooseFS 4 | MooseFS, fsync on | SaunaFS 5.12 | GlusterFS 11 (2 + arbiter) | SeaweedFS 4.55 |
|---|---|---|---|---|---|---|---|---|
| Seq write MB/s | 234 | 235 | 239 | 288 | 296 | 299 | 193 | 159 |
| Seq read MB/s | 240 | 230 | 240 | 372 | 378 | 320 | 202 | 389 |
| Rand read IOPS | 6,131 | 2,459 (cached) | 5,941 | 2,846 | 2,865 | 1,962 | 4,029 | 403 |
| Rand write IOPS | 7,278 | 1,485 (cached) | 1,814 | 2,232 | 2,080 | 1,759 | 1,440 | **hung** (> 690 s) |
| Flush p50 | 0.59 ms | 0.73 ms | 0.66 ms | 2.21 ms | 2.28 ms | 2.87 ms | 2.74 ms | **stalled** (0 in 30 s, after the hang) |
| Creates/s | 24,687 | 1,829 | 2,588 | 290 | 295 | 225 | 189 | 123 |
| Stats/s | 28,464 | 10,050 | 10,118 | 5,322 | 5,245 | 5,320 | 919 | 5,912 |
| Renames/s | 4,945 | 2,144 | 2,227 | 1,926 | 1,936 | 1,399 | 179 | 422 |
| Create + fsync p50 | 1.55 ms | 2.01 ms | 1.89 ms | 3.18 ms | 3.32 ms | 3.64 ms | 8.56 ms | 6.69 ms |
| **+20 ms:** flush p50 | — | — | — | 24.0 ms | 22.9 ms | 23.5 ms | 44.3 ms | 317 ms (3 per s) |
| **+20 ms:** creates/s | — | — | — | 20 | 19 | 20 | 6 | 19 |
| **+20 ms:** create + fsync p50 | — | — | — | 49 ms | 44 ms | 44 ms | 151 ms | 68 ms |
| Node loss: 2 GiB write | — | — | — | done, 12.3 s | done, 17.2 s | done, 11.5 s | done, 22.7 s | done, 20.8 s |
| Node loss: read back / new write | — | — | — | identical / ok | identical / ok | identical / ok | identical / ok | identical / ok |
| Node loss: healed after restart | — | — | — | 1 s | 2 s | 1 s | 44 s | 2 s |

Single-node rows (XFS, mergerfs) have no +20 ms or node-loss result; their +20 ms runs matched the
local ones, as expected. "Healed" for MooseFS/SaunaFS is fast because the killed node's chunks are
still on its disk and chunks written during the outage already had two copies on the other nodes.

## Box results (where they differ)

| | XFS | mergerfs | mergerfs + passthrough | MooseFS | MooseFS, fsync on | GlusterFS | SeaweedFS |
|---|---|---|---|---|---|---|---|
| Seq write / read MB/s | 997 / 1,482 | 384 / 619 | 1,004 / 1,353 | 204 / 375 | 204 / 375 | 131 / 269 | 96 / 306 |
| Rand read / write IOPS | 15.6k / 19.4k | 10.1k / 8.9k (cached) | 15.2k / 6.5k | 2.8k / 1.2k | 2.8k / 0.9k | 3.4k / 1.2k | 1.1k / fio error (hung on first run) |
| Flush p50 | 2.31 ms | 2.38 ms | 2.38 ms | **1.94 ms** | 2.47 ms | 7.24 ms | 100 ms |
| Creates/s | 7,997 | 1,097 | 1,237 | 220 | 182 | 126 | 100 |
| +20 ms flush / creates/s | — | — | — | 25.6 ms / 19 | — | 46.9 ms / 6 | 135 ms / 22 |

SaunaFS was not run on the box (its packages were first installed wrongly there; fixed for GCP).

## What this tells us

1. **FUSE passthrough makes a pooled data path nearly free.** mergerfs with `passthrough.io=rw`
   (Linux ≥ 6.9) matched raw XFS for sequential I/O, random reads and flushes on both
   environments. Without passthrough it lost up to 60 % of sequential throughput on the fast box.
   Random 4 KiB `O_DIRECT` writes are the exception (a quarter to a third of native) and need a
   look before relying on it. **Our filesystem should hand open files to the kernel this way.**
2. **Metadata is where everything is slow.** Every FUSE layer is about 10× slower than XFS at
   creating files, even with passthrough (it covers reads and writes, not metadata). Systems with a
   network master (MooseFS, SaunaFS) are 85–110× slower, because every create is a round trip.
   **Fast metadata is the hard part of the design, not data movement.**
3. **Every synchronous operation over distance costs one or more round trips.** With 20 ms RTT,
   MooseFS and SaunaFS flushes go from ~2.5 ms to ~23 ms and creates fall to ~20/s; GlusterFS pays
   two round trips (44 ms flush, 6 creates/s). This confirms the decision to replicate
   **synchronously only within a private network and asynchronously across the WAN**, and it means
   metadata must not need a remote round trip per operation either.
4. **"Acknowledged" does not always mean "on disk".** MooseFS ships `HDD_FSYNC_BEFORE_CLOSE = 0`:
   on the box its flush (1.94 ms) beat raw XFS (2.31 ms), i.e. it acknowledges from chunkserver
   memory. With it on, flush rose to 2.47 ms; on GCP the difference vanished into network latency
   (2.21 vs 2.28 ms). Our system must define and test exactly when a write is durable.
5. **The witness/arbiter pattern works.** GlusterFS "replica 2 + arbiter" (two full copies, a
   metadata-only third node) survived losing a data node with no data loss; it is just slow.
   This is the shape of the Raspberry-Pi witness agent.
6. **Node loss was handled correctly by all five systems**: writes finished,
   data read back identical while degraded, new writes worked, and healing finished.
7. **Ranking.** MooseFS and SaunaFS (same lineage) are the strongest existing options: highest
   throughput (they read both copies at once, beating a single disk), clean failover, but a
   central master and ~85× slower metadata. GlusterFS is consistently slowest and worst over
   distance. **SeaweedFS is disqualified for general use**: random rewrites of a large file hung
   the mount on both environments (three times), leaving it unable to complete flushes afterwards.

## Next

- A Rust spike of the data path: FUSE passthrough over plain XFS files, benchmarked against these
  numbers with the same harness (`./tb <testbed> fsbench`).
- Investigate passthrough's random-write gap, and design metadata so a create never needs a
  network round trip (local log + async replication, Raft only for membership/locks).
- Bigger machines for throughput: e2-standard-2 caps at 4 Gbit/s and two vCPUs, which already
  limits MooseFS/SaunaFS sequential reads.

Raw results: `tests/testbed/results/fsb/full1/*.jsonl` (GCP; `invalid/` holds rows discarded
after harness bugs) and `spikes/fs-bench/results/box/*.jsonl` (box).
