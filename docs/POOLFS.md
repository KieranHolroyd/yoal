# Yoal Pool — pooled filesystem across disks and nodes

Status: **P1, P2a and P4 built** (`crates/yoal-pool`, 2026-11-27/28): the single-node pool, tiering
and speed test (§3, measurements and conformance in §3.7); one primary with replicas, quorum
leases, failover, fencing, async and sync replication and the witness (§4.1–4.5, §5); draining a
disk out of a pool (§3.4.1); the faster sync durability split (§4.5.1); and the Yoal integration
behind `DISK_POOLS` (§7), with external witnesses, failover following and the CLI. P2b (every
node writes, §4.6) is the plan. Decisions D258–D269.

Yoal Pool makes many disks of different sizes and speeds, on one machine and later on several,
look like one filesystem, and moves files to faster disks when they get hot. It is the
Unraid-style storage the homelab-plus-VPS fleet needs, built on the results of the 2026-11-27
bake-off ([spikes/fs-bench/RESULTS.md](../spikes/fs-bench/RESULTS.md)).

## 1. Goals and non-goals

| Goal | How |
|---|---|
| Use mixed-size disks as one pool, add one disk at a time | Each disk is a **branch**: a directory on an ordinary filesystem. The pool is their union (§3). |
| A dead disk loses only its own files, and every disk is readable without Yoal | Files are stored **whole, as plain files at the same relative path** (D259). No custom on-disk format. |
| Fast | Data goes kernel → backing file with **FUSE passthrough** (D260); the bake-off measured mergerfs passthrough at native speed. Metadata stays local (§3.3). |
| Hot data on fast disks | Per-file heat, promotion on the second access, demotion at a watermark, a rate-limited mover that never touches an open file (D261, §4). |
| Survive a node | P2: whole-file copies on N nodes, synchronous inside a private network, asynchronous across the WAN (D262), with a Pi-class witness as tiebreaker (D263). |
| Know your hardware | A built-in disk and node-to-node **speed test** (D264, §6). |

Non-goals: parity across machines (every write would touch the parity node; the research and
bake-off both rule it out), striping a file across disks (breaks "readable alone"), POSIX
semantics over the WAN without a loss window, block devices.

## 2. Why Rust, and why FUSE

Yoal is Bun everywhere except Caddy (D6). Yoal Pool is the second exception (D258): it sits on the
data path of every file read and write, needs the kernel's FUSE passthrough API, and must not pause
for garbage collection. FUSE (not a kernel module) keeps it out of kernel space, where a bug is a
crashed box; passthrough removes FUSE's data-path cost on Linux ≥ 6.9.

The bake-off numbers that shaped this design (GCP e2-standard-2, pd-ssd):

| | XFS | mergerfs + passthrough | MooseFS / SaunaFS |
|---|---|---|---|
| Sequential read | 240 MB/s | 240 MB/s | 372 / 320 MB/s |
| Random 4 KiB read | 6.1k IOPS | 5.9k IOPS | 2.8k / 2.0k IOPS |
| Flush | 0.59 ms | 0.66 ms | 2.2 / 2.9 ms |
| Creates | 24.7k/s | 2.6k/s | 290 / 225/s |
| Flush at +20 ms RTT | — | — | 24 / 23 ms |

Data via passthrough is close to free; metadata is the cost; anything synchronous over distance
costs a round trip. Hence: local metadata, passthrough data, synchronous replication only on a
fast private network.

## 3. P1: one node

### 3.1 Branches and tiers

```toml
# /etc/yoal/pool.toml
mount = "/mnt/pool"
state_dir = "/var/lib/yoal-pool"
passthrough = true                # needs Linux >= 6.9; falls back to userspace reads/writes

[[branch]]
name = "nvme"
path = "/srv/d1/pool"             # a directory on an ordinary filesystem (XFS, ext4, btrfs, ZFS)
tier = "fast"
[[branch]]
name = "hdd1"
path = "/srv/d2/pool"
tier = "bulk"

[placement]
min_free = "10GiB"                # a branch below this takes no new files
[tiering]
enabled = true
fast_high_watermark = 0.85        # demote coldest files above this fill level
fast_low_watermark = 0.70         # ...down to this
promote_after_hits = 2            # opens within the window before a file is promoted
promote_window = "1h"
min_residency = "10m"             # a file stays on a tier at least this long (no ping-pong)
max_file_size = "64GiB"           # bigger files are never moved
mover_rate = "200MiB"             # per second
interval = "60s"
```

A branch is a directory, not a device, so a disk can be shared with other uses and an existing
Unraid/mergerfs layout can be adopted as-is. Tiers are ordered `fast` before `bulk`.

### 3.2 The namespace

The pool is the union of the branch trees. A **file** lives on exactly one branch at a time; a
**directory** may exist on several (each branch has the directories its files need). Lookups search
branches in tier order; a file found on two branches (only possible after a crash mid-move or a
hand-copied file) is resolved at start-up (§3.5). Inode numbers belong to pool paths, not branches,
so a file keeps its inode when the mover changes its branch.

| Operation | Rule |
|---|---|
| create, mkdir, symlink, mknod | On the **placement** branch: the first fast branch with `min_free` to spare (most free first), else the first bulk branch; the parent directory chain is cloned onto it (owner, mode, times). |
| open | The backing file is opened and handed to the kernel with passthrough, so reads, writes and mmap bypass the daemon. Without passthrough the daemon does the I/O. See §3.2.1 for `O_DIRECT`. |
| unlink, rmdir | Every branch that has the entry; `rmdir` only when the union directory is empty. |
| rename | On the branch that holds the source; the destination's parent chain is cloned there; copies of the destination elsewhere are removed. A directory is renamed on every branch that has it. `RENAME_NOREPLACE` is honoured, `RENAME_EXCHANGE` is refused (`EINVAL`). |
| link | Same branch as the source only (hard links cannot cross filesystems). Files with more than one link are never moved. |
| statfs | The sum of the branches. |
| permissions | Mounted with `default_permissions,allow_other`; the kernel checks modes, the daemon (root) creates files owned by the caller. |

#### 3.2.1 Passthrough and O_DIRECT

The kernel allows **one backing file per inode**, and once an inode has one, every further open
must be passthrough with that same backing (anything else fails with `EIO`). The daemon therefore
keeps one shared, buffered, read-write backing file per open inode, and:

- `direct_io = "passthrough"` (default): an `O_DIRECT` open uses the shared buffered backing like
  any other. Data and `fsync` durability are the same; the I/O goes through the page cache and
  needs no alignment. Measured on the box: 15.6k random-read IOPS.
- `direct_io = "honor"`: an `O_DIRECT` open of an inode with no backing yet gets **daemon I/O on a
  real `O_DIRECT` descriptor** (`FOPEN_DIRECT_IO`, aligned buffers), so a database that bypasses
  the page cache really does, at daemon-I/O speed (3.7k IOPS on the box). A passthrough open may
  join that inode later (the kernel allows that order); an `O_DIRECT` open of an inode that already
  has a buffered backing reuses it.
- any other open uses (or creates) the buffered backing.

Writes run out of space on the branch the file was created on (passthrough sends them straight to
the backing file). `min_free` is therefore the guard: set it above the largest file you expect to
write.

### 3.3 Metadata

P1 has no metadata database: the branch trees *are* the metadata, so there is nothing to lose or
corrupt beyond what the underlying filesystems keep. The daemon caches inode ↔ path and file
location in memory, and keeps heat in `state_dir/heat.json` (snapshotted every interval; losing it
only costs tiering history).

### 3.4 Tiering (D261)

Heat is per file: an exponentially decayed open count (half-life `promote_window`) plus the recent
open timestamps. The mover runs every `interval`:

1. **Demote** while the fast tier is above `fast_high_watermark`: coldest first, down to
   `fast_low_watermark`.
2. **Promote** files on bulk that were opened `promote_after_hits` times within `promote_window`,
   hottest first, while the fast tier stays below `fast_low_watermark`.
3. Skip a file that is open, hard-linked, bigger than `max_file_size`, or moved within
   `min_residency`.

A file has **one authoritative copy on a node**: the mover moves, it does not cache. A move is
crash-safe and never races a writer:

1. copy to `<dest>/.yoal-pool-tmp-<id>` at `mover_rate`, preserving mode, owner, times and xattrs,
   then `fsync`;
2. **commit, under the namespace lock:** abort if the file was opened, or its size or mtime changed,
   since the copy started; otherwise `rename` the temp file into place, `fsync` the directory, and
   `unlink` the source.

Opens are not blocked during the copy; an open simply makes the commit abort, and the file is tried
again later. Second-access promotion keeps one-off scans (backups, scrubs, `find`) from filling the
fast tier.

#### 3.4.1 Draining a disk

`drain = true` on a `[[branch]]` takes a disk out of a pool without losing a file:

- placement never picks it (new files, and a replica's new copies, go elsewhere), and tiering
  ignores it as a source and a target;
- a drain pass (every `min(interval, 10s)`) walks it and moves everything to the other branches,
  same tier first, then any with `min_free` to spare: files with the mover's crash-safe move, hard
  links **as a group** (one copy, the other names linked on the target, all checked unchanged
  under the namespace lock), symlinks and device nodes recreated with their owner and times; a
  directory that exists only there is created on another branch first, so an empty directory is
  not lost either;
- an open file is skipped and retried (passthrough writes go straight to its backing file);
- `status` reports, per draining branch, `remaining_entries`, `remaining_bytes`, `blocked`
  reasons and `done`. Once `done`, the branch can leave the config; the daemon must restart for
  that (a remount).

Inode numbers belong to pool paths, so nothing open through the mount notices; hard-link groups
keep one inode. Move journals name branches, not indices, so removing a drained branch never
confuses recovery (§3.5). Tested in `tests/mount.rs` (`drains_a_branch_onto_the_others`).

### 3.5 Start-up recovery

Before mounting, every branch is walked once: stray `.yoal-pool-tmp-*` files are deleted, and a file
present on two branches is resolved: identical size, mtime and BLAKE3 hash → the copy on the slower
tier is removed; otherwise the newer is kept and the older is renamed
`<name>.yoal-pool-conflict-<unix time>` (never deleted).

### 3.6 Control and observability

A unix socket (`state_dir/control.sock`, root only) answers line-delimited JSON: `status` (branches,
fill, tier usage, open files, passthrough on/off), `heat` (top N files), `plan` (what the mover would
do now), `move` (run the mover once). `yoal-pool status` prints it.

### 3.7 P1 measurements (2026-11-27)

Box: Proxmox VM, 4 vCPU, 7 GiB, kernel 7.0, both branches on the root ext4 disk (so this measures
the pool's software cost, not disk speed). Same scripts as the bake-off; raw rows in
`crates/yoal-pool/bench-results/`.

| | ext4 | mergerfs 2.42 + passthrough | yoal-pool + passthrough | yoal-pool, no passthrough |
|---|---|---|---|---|
| Sequential write / read | 945 / 1,449 MB/s | 952 / 1,453 | 801 / 1,461 | 378 / 638 |
| Random 4 KiB read (O_DIRECT) | 15.5k IOPS | 15.1k | 15.5k | 3.6k |
| Random 4 KiB write (O_DIRECT) | 19.7k IOPS | 6.4k | 3.7k | 5.1k |
| Flush p50 | 2.31 ms | 2.38 ms | 2.41 ms | 2.41 ms |
| Creates / stats / renames / unlinks per s | 7.6k / 31.9k / 16.2k / 20.7k | 1.3k / 7.1k / 2.0k / 2.9k | 1.2k / 7.7k / 2.2k / 3.1k | 1.2k / 7.2k / 2.3k / 3.1k |

**POSIX conformance** (pjdfstest 85a8aea, inside a pool over two ext4 branches): **all 8,798 tests
pass**. Every branch operation is relative to an `O_PATH` descriptor of the branch root
(`openat`, `mkdirat`, `renameat2`, `*xattrat` on Linux ≥ 6.13; `crates/yoal-pool/src/sys.rs`),
so pool paths up to `PATH_MAX` work even when `<branch root>/<pool path>` would not, and a symlink
swapped into a branch prefix cannot redirect the daemon. Getting there fixed: hard links sharing an
inode across names, `fstat` on an unlinked open file, and `ENAMETOOLONG` for names over 255 bytes.

Reads, flushes and metadata match mergerfs. Known gaps: sequential writes are ~15 % behind (every
write still costs one `getxattr security.capability` round trip: the kernel's kill-priv check,
which must stay because passthrough writes run with the daemon's credentials), and O_DIRECT random
writes, which in the default `direct_io = "passthrough"` mode go through the page cache.

## 4. P2: several nodes

P2 comes in two steps. **P2a** (D265–D267) mirrors one writable pool to replicas on other nodes,
with automatic failover; **P2b** (plan) lets every node write.

### 4.1 P2a: primary and replicas

One node is the **primary**: it mounts the pool read-write. Every other storage node is a
**replica**: it keeps a full copy on its own branches (still plain files, placed by its own tiers)
and mounts the pool read-only. The primary streams a **change log** to each replica:

| Op | When the primary logs it | What a replica does |
|---|---|---|
| `mkdir`, `symlink`, `mknod`, `link`, `unlink`, `rmdir`, `rename`, `setattr` | after the local change succeeds | the same change on its branches |
| `file` | a file opened for writing is flushed, fsynced or closed | fetches the current content (whole file), verifies its BLAKE3 hash, renames it into place |
| `write` (sync replicas only) | at `fsync` / close, the byte ranges written since the last one | writes the ranges in place, fsyncs, acknowledges |

Ops carry a sequence number and the primary's **epoch**. A replica remembers the last sequence it
applied and resumes from there; one that is too far behind (the log is trimmed past it) gets a full
resync: the primary walks its namespace and sends everything as ops. Repeated `file` ops for the
same path collapse: the content sent is always the file as it is at send time.

**Replication mode per replica** (D262), from `[cluster.peer] mode`:

- `async`: the primary never waits. Status shows each replica's lag (ops, bytes, seconds): the loss
  window. Passthrough stays on.
- `sync` (for replicas on the same private network): `fsync`, close-after-write and every namespace
  op return only after the replica acknowledged. Passthrough writes cannot be intercepted, so on a
  pool with a sync replica, files opened for writing use daemon I/O (reads stay passthrough); the
  daemon records written ranges and ships them as `write` ops. A sync replica that does not answer
  within `sync_timeout` (default 5 s) is **demoted to async** (and the status says so) rather than
  blocking writers; it is promoted back once caught up.

### 4.2 P2a: leases, failover, fencing (D266)

Writes need a **lease** from a majority of the voters: every storage node plus the witness (§5).
Each voter persists one promise `(epoch, holder, expires_at)` and grants a request
`(epoch, candidate, last_seq)` when the epoch is higher than its promise and the promise has
expired or belongs to the candidate (renewal), and the candidate is not behind the voter's own
applied sequence (a replica never votes for a less up-to-date one). The primary renews every
`lease/3`. If it cannot renew before `expires_at − skew`, it **fences itself**: the pool turns
read-only (`EROFS` for new writes and opens for writing, `EIO` for `fsync`). A replica that sees no
primary for a whole lease asks for epoch + 1; with a majority it becomes primary, remounts
read-write and starts its own log. The old primary, when it returns, sees the higher epoch, becomes
a replica and resyncs (anything it wrote after fencing was never acknowledged).

### 4.3 P2a: transport (D267)

Node-to-node traffic is one TCP connection per replica, framed as length-prefixed JSON headers
followed by raw data, authenticated with a pool token. It binds to the address in `[cluster]`
(the D215 private-network address when two nodes share one); TLS is added when the path is not a
private network or the overlay. The same listener answers the D264 network speed test.

### 4.4 Configuration

```toml
[cluster]
node = "nas"                        # this node
listen = "10.0.0.5:19940"           # bind the private-network address (D215)
token_file = "/etc/yoal/pool.token" # the same secret on every node and the witness
role = "primary"                    # "primary" asks for the lease at start; "replica" follows
lease = "10s"
sync_timeout = "5s"

[[cluster.peer]]
node = "edge"
addr = "10.0.0.6:19940"
mode = "sync"                       # same private network: fsync waits for it
[[cluster.peer]]
node = "hel1"
addr = "10.47.1.2:19940"
mode = "async"                      # across the WAN: the lag is the loss window
[[cluster.peer]]
node = "pi"
addr = "10.0.0.9:19941"
role = "witness"                    # `yoal-pool witness 10.0.0.9:19941 --token-file …`
```

`yoal-pool status` adds a `cluster` block: role, epoch, log head, each replica's acknowledged
sequence and ops behind, degraded sync replicas, and on a replica the primary it follows, the
sequence applied and how far behind it is. A replica in a full resync also reports
`resyncing: true` and `resync` with the entries and bytes done and left. The primary counts its
tree before it sends `SnapBegin { entries, bytes }`. Both fields are optional on the wire, so mixed
versions still resync; an older primary's resync shows only what has been copied (D477). The
dashboard shows "Rebuilding from primary" on that member. Each pool gets one health line
(healthy, degraded, rebuilding, draining), derived from what its members last reported. Every
reason links to its member (D478).

### 4.5 What the tests cover (2026-11-27)

`crates/yoal-pool/tests/` runs real daemons on one host, each on its own tmpfs branches:

| Test | What it proves |
|---|---|
| `cluster` | Every op type reaches the replica; its branch trees end up identical to the primary's (contents, modes, owners, symlinks, hard links, xattrs); the replica mount reads and refuses writes (`EROFS`); a restarted replica resumes from its sequence; a restarted primary forces a full resync that converges and prunes files only the replica had. |
| `failover` | With a witness: killing the primary promotes the replica (≈7 s with a 2 s lease); the old primary returns, cannot win the epoch and rejoins as a replica that converges; a primary that loses both other voters fences itself (read-only, still serving reads). |
| `sync` | When `fsync` or close returns on the primary, the sync replica has the bytes on disk (including an in-place overwrite shipped as a 7-byte range); namespace ops too; with the replica down, `fsync` returns after `sync_timeout` and status shows it degraded; it is promoted back once caught up. |

Behaviour under load: `sync_timeout` bounds the time **without progress**, so a replica whose
acknowledgements keep advancing is waited for, however long its backlog; a write handle with more
than 8 MiB unshipped ships it early without waiting, so `fsync` only waits for the tail; a replica
skips a whole-file op that a later op in the same batch supersedes.

Measured on the box (primary and replica as two daemons on one VM and one virtual disk, so the
replica's writes compete with the primary's; raw rows in `crates/yoal-pool/bench-results/`):

| | single node | async replica | sync replica |
|---|---|---|---|
| Sequential write / read | 801 / 1,461 MB/s | 643 / 1,044 | 303 / 559 |
| Random 4 KiB read / write | 15.5k / 3.7k IOPS | 8.2k / 3.6k | 2.0k / 2.0k |
| fdatasync p50 | 2.41 ms | 2.74 ms | 6.26 ms |
| Creates / renames per s | 1,246 / 2,212 | 909 / 1,477 | 72 / 836 |
| Create + fsync p50 | 4.58 ms | 5.34 ms | 14.1 ms |

The sync column was the price of every acknowledged change being on the second disk: each create
waited for the replica to fetch the file and fsync it and its directory (about 2.3 ms per fsync on
this virtual disk). §4.5.1 removed most of it.

#### 4.5.1 Applied versus durable (built 2026-11-28)

A replica acknowledges two positions: **applied** (the change is visible there, maybe only in its
page cache) and **durable** (flushed to its disks). The primary waits for the one the caller's
own call promises locally:

| On the primary | Waits for the sync replicas to have it |
|---|---|
| close after writing, namespace ops (create, rename, unlink, …) | applied |
| `fsync`, `fdatasync`, `fsync` on a directory | durable: a `Sync` op is logged, the replica flushes and acknowledges; the primary's own flush runs meanwhile |

- The replica flushes at every `Sync` op and at least once a second. It fsyncs exactly what it
  changed (files' data, entries, and the directories above them, deepest first); past 128 paths it
  uses one `syncfs` per filesystem instead.
- Its restart point is the durable position, written only after the flush it names. A state file
  that lags only replays more, and every op is idempotent.
- After a **machine** restart (a new `boot_id`), a copy that lost its data may still have the
  primary's size and mtime. The replica fetches every file whole until it has replayed past the head
  it saw at reconnect, or through a whole resync. A test corrupts a copy and checks this.
- The primary trims its log at the lowest **durable** position, never past what a replica could
  need after a crash.
- **Small files travel inline.** For each `File` or `Write` op in a batch whose file is at most
  64 KiB (4 MiB per batch), the primary sends the file's current content right after the batch,
  with its attributes, xattrs and BLAKE3 hash. The replica writes it without a fetch round trip,
  and earlier ranges of that path in the batch are skipped.
- `status` shows each replica's `durable` position (and on a replica: `durable`, `inline_files`,
  `fetched_files`, `flushes`).

Directories now honour `fsync` too: before, the FUSE `fsyncdir` call was not implemented, so an
`fsync` on a directory through the pool was a no-op. It now flushes the directory on every branch
that has it.

Measured on the box like the table above, sync replica only (raw rows:
`bench-results/yoal-pool-repl-sync.jsonl`; P2a's in `yoal-pool-repl-sync-p2a.jsonl`):

| | sync, P2a | sync, now |
|---|---|---|
| fdatasync p50 / p99 | 6.26 / 21.4 ms | 5.47 / 9.0 ms |
| Creates per s | 72 | 603 |
| Create + fsync p50 | 14.1 ms | 8.9 ms |
| Renames / unlinks per s | 836 / 1,063 | 969 / 1,512 |
| Random 4 KiB read / write | 2.0k / 2.0k IOPS | 3.1k / 2.0k IOPS |
| Sequential write / read | 303 / 559 MB/s | 312 / 455 MB/s |

Sequential read (no replication involved) varied between 455 and 499 MB/s across runs on the
shared virtual disk. One wrong turn is worth recording: flushing with `syncfs` alone made `fsync`
*slower* (15.8 ms), because on a disk shared with the primary it flushed the primary's dirty data
too. That is why only the changed paths are flushed.

Known limits of P2a: in async mode a changed file is re-sent whole (passthrough hides which bytes
changed), so a large file that is fsynced constantly keeps the replica busy re-copying it; rsync-style
block deltas are the fix. The change log lives in memory, so a primary restart means a full resync
(metadata walk; file content only where size or mtime differ); directory mtimes on replicas are
approximate; in async mode a file reaches replicas when it is closed or fsynced; with a sync replica,
passthrough is off (D267). Node-to-node traffic is not yet TLS-wrapped (§4.3): run it on a private
network or the overlay.

### 4.6 P2b: every node writes (plan)

- **Copies.** Each file has a replica count (default 2) and lives whole on branches of that many
  nodes.
- **Metadata.** Each node keeps a local index of the files it holds (redb). Membership, the replica
  map and leases live in a small Raft group of the storage nodes plus the witness. Creating a file
  never waits on Raft: a node owns the directories it creates (directory leases), so the hot path
  stays local, which is the cost the bake-off measured in MooseFS (85× slower creates).
- **Failure.** Losing a node degrades files to their remaining copies; a returning node catches up
  from a per-pair change log; a node gone longer than `replace_after` has its files re-copied.

## 5. P3: the witness

`yoal-pool witness` (D263) is a voter that stores no file data. In P2a it holds only its lease
promise (§4.2); in P2b it becomes a Raft voter for membership, leases and the replica map. It is a static binary under 10 MB RSS, runs on a Raspberry Pi or any small VPS,
and turns two storage nodes into a quorum of three, the same shape as GlusterFS's arbiter, which the
bake-off showed survives losing a data node.

The witness can be a Yoal node (a `witness` member) or **any machine outside Yoal** (§7.6). A
primary's `status` lists every voter it polls, with the time it last answered and the last error
(`cluster.voters`), so a witness that is unreachable shows before it is needed.

## 6. Speed test (D264)

`yoal-pool bench disk <dir>` and `yoal-pool bench net serve|run` are built into the binary:

| Test | What |
|---|---|
| disk: sequential write / read | 1 MiB blocks, `O_DIRECT`, MB/s |
| disk: random read | 4 KiB `O_DIRECT` reads, IOPS |
| disk: flush | 4 KiB writes with `fdatasync` after each: p50 / p99 latency |
| net: throughput | N TCP streams for T seconds, Gbit/s each way |
| net: latency | 50 request/response round trips: p50 / p99 |

All results are JSON. `bench serve --for <seconds>` exits on its own, for one-off listeners. The
dashboard runs them per pool (§7.4): the disk test through the pool's own mount (each disk on its
own keeps the existing **Benchmark**, docs/STORAGE.md §5.1), the network test between two members
over the addresses the pool replicates on.

## 7. P4: Yoal integration (D268)

Built 2026-11-28, behind the opt-in **`DISK_POOLS`** flag (System → Environment → Switches, Storage; off by
default). With the flag off nothing about pools reaches a node, the Pool card is hidden and every
pool write is refused; a pool that already runs is left alone, because apps may keep data on it.

### 7.1 Shipping the binary

`yoal-pool` is **not in the node bundle**: that bundle is exactly `yoal-agent` + `yoal-helper`
and every deployed helper refuses anything else (`NODE_BUNDLE_FILES`), so a third file would break
the next update of every node. Instead `publish.yml` (and `.yoal/workflows/publish.yml`) builds a
**static musl** binary per architecture (one binary runs on any glibc) into
`yoal-pool-<version>-linux-<arch>.tar.gz` with exactly one entry, and `scripts/release/manifest.ts`
signs it as `poolArtifacts`. The release tarball no longer carries `crates/`.

The helper (`apps/helper/src/pools.ts`, `PoolInstaller`) downloads it only on a node that is
given a pool, and checks it like the node bundle: manifest signature, repo, version, size, sha256,
exactly `yoal-pool`. Versions live side by side under `/opt/yoal/pool/<version>/`; each pool runs
through `/opt/yoal/pool/by-pool/<id>/yoal-pool`, a link to its version. A pool moves to a newer
binary only when an operator presses **Update** (each upgrade remounts the filesystem).
`YOAL_HELPER_POOL_BINARY` points a lab node at a local build instead.

### 7.2 Model and desired state

| Piece | Where |
|---|---|
| Tables (0145) | `disk_pools` (name, tier, state, version, generation, tiering, port, sealed token, the disk row it is registered as), `disk_pool_members` (node, role `primary`/`replica`/`witness`, mode `sync`/`async`, network `overlay`/`private`, last status), `disk_pool_branches` (a disk is in at most one pool), `disk_pool_benches` |
| Service | `PoolService` (`packages/core/src/pools.ts`): create/update/delete, validation, rendering, heartbeat ingest, alerts |
| Desired state | `pools` (`packages/contracts/src/pool.ts`): this node's part of each pool: role, generation, release, branch disk ids with tiers, tiering, and for a clustered pool the listen address and every peer with role and mode. Present only while the flag is on and only to agents with `disk-pools`; **absent means "leave pools alone"**, an empty list means "run none". `poolBenchTasks` carries speed tests |
| Token | One random token per clustered pool, sealed; agents read it from `GET /api/agent/pool-state`, never from desired state |
| Heartbeat | `poolStatus` (state, role, epoch, branch fill, mover counters, replica lag, degraded replicas, last heard) and `poolBenchResults` |

Rules the service enforces, because the daemon would follow a bad configuration blindly:

- exactly one primary, at most one witness, at most nine members; every member's agent has
  `disk-pools`;
- branches are ready, local disks on that member's node, in no other pool, and never a pool;
- the **configured primary never changes**: a replica resyncing from a primary that lacks files
  deletes them too (§4.1). A disk leaves any member only after its daemon drained it (§7.6);
- `sync` replicas only on a **named private network shared with the primary**; `private`
  addressing only when every member names the same network (D215). Otherwise `overlay`;
- a pool something is stored on cannot be deleted; deleting one leaves every file on its disks
  under `yoal/pool/<pool id>/`;
- an edit that changes nothing does not restart anything; a real change bumps `generation`.

### 7.3 On the node

The helper verbs are `/v1/pool/apply`, `/v1/pool/status` and `/v1/pool/bench`, validated by hand
like the rest of the helper (no `@yoal/contracts` at runtime). `apply` resolves each disk id from
the helper's own registry, proves it mounted (D76), and only then creates
`<disk>/yoal/pool/<pool id>`, so a disk that failed to mount never becomes a directory on the
system disk. It writes `/etc/yoal/pools/<id>.toml` (0600), the token file, and starts
`yoal-pool@<id>.service` (a witness: `yoal-pool-witness@<id>.service`) from fixed template units.
Units are **started, never enabled**: after a reboot the agent starts them again once the disks
are back. A pool is restarted only when its rendered configuration changes; one that is no longer
desired is stopped and its configuration removed. The agent (`apps/agent/src/pools.ts`) applies on
every change and at least once a minute, and reads status in between.

The daemon mounts with the FUSE source `yoal-pool:<pool id>`. The volume inventory names a mount
like that **made by root** (`user_id=0`) `pool:<pool id>`, and once the primary reports the pool
mounted the control plane registers it as a disk (`pool-<name>`, with the pool's tier). From then
on the pool is a storage target like any disk: defaults, tiers, named targets, holds and the
volume registry all work unchanged, and the disks inside the pool stop being targets of their own.
Only the primary's mount is registered: a replica's mount is read-only. After a failover the disk
row follows the member that holds the lease (§7.6).

### 7.4 Dashboard and speed test (D264)

System → Disks & shares shows a **Disk pools** card while the flag is on: each pool's state, members
with role, mode, network and address, disks with fill, the daemon's report (role, epoch, replica
lag, last heard, errors), mover counters, **Test pool speed** (sequential, random-read and flush
through the pool's own mount on the primary) and **Test network** between two members over the
pool's own addresses (the listener runs `yoal-pool bench serve --for 90` on the bench port 19939,
the other side measures once it reports listening). The same is in the API under
`/platform/storage/pools` (docs/API.md). The Connections page (`/fleet`) keeps the D216 link tests for any node pair.

Alerts (failover controller tick): a member's daemon failed (critical on the primary), a
clustered pool with no primary, a sync replica demoted to async, a replica more than 100,000
operations behind or silent for 5 minutes.

### 7.5 Tests and limits

`packages/core/src/pools.test.ts` (flag, validation, rendering, placement, registration, alerts,
speed tests), `apps/helper/src/pools.test.ts` (wire validation, rendering, apply/remove against a
fake systemctl, the installer against a signed fake release, status parsing),
`apps/agent/src/pools.test.ts`, and `apps/helper/src/pools.e2e.test.ts`, which drives real systemd
and a real `yoal-pool` (root on Linux, `YOAL_POOL_E2E_BINARY=<binary>`): mount, write through the
pool, inventory key, speed test, restart on a new generation, removal keeping the files.

The second step (§7.6) added drains, external witnesses, failover following and the CLI, tested in
the same files (`removing a disk`, `an external witness`, `after a failover`) and
`apps/cli/src/disk-pools.test.ts`.

Not yet: changing a pool's name, a witness's own status beyond what the primary hears, live
reconfiguration without a remount (a config change, including starting and finishing a drain,
restarts each affected daemon), and P2b (§4.6).

### 7.6 Drains, external witnesses and failover following (D269, 0146)

**Removing a disk.** Untick a disk of any member (or `yoal disk-pool remove-disk`). It is not
dropped. It becomes **draining** (`disk_pool_branches.draining`), desired state marks it
`drain: true`, and the daemon restarts and empties it (§3.4.1). The dashboard shows entries and
bytes left and what blocks it. Once the member's daemon, running the current generation, reports
it `done`, the control plane deletes the row and bumps the generation, and the daemon restarts
without it. This is what made removing a disk from the primary safe: the files move first, so
the pool's namespace and every replica stay whole. Ticking a draining disk again keeps it. A member
left out entirely still leaves at once (the others hold every file). A member must keep one disk
that is not draining.

**External witness.** `externalWitness: { name, host }` on create or update: an IP literal every
storage member can reach. It listens on the pool's port. Every storage member gets it as a peer
(`witness-<name>`). It needs two storage members and no witness member, and it cannot be a
member's own address. `GET /platform/storage/pools/:id/witness` (and **Install script** on the
card, and `yoal disk-pool witness <pool>`) returns:

- the release's static `yoal-pool` download (amd64 only; the script refuses another CPU);
- a hardened systemd unit;
- a script that installs both, writes the pool token to a root-only file and enables the unit.

The token is the pool's cluster secret, so this needs the write permission and is audited
(`storage.pool.witness.setup`). Its card shows when the acting primary last heard from it.

**Failover following.** After a failover the writable copy is on the replica that won the lease,
but the pool's disk row, and everything stored on it, is still on the old node, which sees the
mount read-only. A pool **follows** when two things hold:

- another storage member reports `primary`, with the pool mounted and the highest epoch;
- the node the disk row is on is lost (silent past `failover.graceSeconds`) or answers as a replica.

Following moves the pool's disk row to that node; the mount path is the same on every member.
Things stored on it are **re-pointed, never copied or purged** (the pool already holds the files;
a purge on the old node would delete its replica):

- databases, object storage and queues get a fresh port on the new node;
- app volumes change node;
- the apps attached to them move with reason `failover` (no surge, so never two writers on one
  volume);
- service endpoints are reconciled.

A database with replicas of its own is left to the database failover. With automatic failover on
(`failover.enabled`), the failover controller does this in its tick, holding its lease, before it
moves workload copies. With it off, it raises a critical alert and the card shows **Move apps to
<node>** (`POST …/follow`, `yoal disk-pool follow`). It waits while a project on the pool is
mid-relocation or quiesced for a database move. `acting_node_id` records which member holds the
lease. The member view marks it, and the pool's configured roles do not change.

### 7.7 CLI

`yoal disk-pool` (`apps/cli/src/commands/disk-pool.ts`; `yoal pool` is user pools):

- `list` and `show`;
- `create <name> --primary node:disk,… [--replica node:disk,…[:sync|async][:private|overlay]]
  [--witness <node> | --external-witness name@ip]`;
- `add-disk` and `remove-disk` (drains);
- `witness <pool> [--set name@ip | --remove]` (prints the install script);
- `bench [--net <from> <to>]`;
- `follow`, `upgrade` and `delete`.

Nodes and disks are named by name or id.

## 8. Testing

Unit tests cover placement, heat and the mover plan. Integration tests mount a real pool over
temporary branches (Linux, root) and exercise every namespace operation, moves under open files,
and start-up recovery. Benchmarks reuse the bake-off harness so the numbers compare directly.
