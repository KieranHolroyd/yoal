# fs-bench: pooled and distributed filesystems, side by side

Bake-off for the pooled filesystem research (2026-11-27): what existing systems cost against a
plain XFS disk before Yoal builds its own. Runs from a workstation against three Linux nodes over
SSH; nothing runs locally.

| fs | What it is |
|---|---|
| `native` | XFS on one disk of node 1 (baseline) |
| `mergerfs`, `mergerfs-pt` | Two disks on node 1 pooled by mergerfs, without and with FUSE passthrough |
| `moosefs` | MooseFS 4 CE, master on node 1, chunkservers on all three, 2 copies |
| `seaweedfs` | SeaweedFS, master + filer on node 1, volume servers on all three, 2 copies on different racks |
| `glusterfs` | GlusterFS 11, replica 2 with node 3 as a metadata-only arbiter (the witness pattern) |

SaunaFS ships x86_64 Ubuntu packages only; MooseFS (its ancestor) covers the design on other hosts.

```sh
cp targets/example.env targets/box.env   # fill in nodes, storage IPs and spare disks
./fsb box prep                           # tools + XFS on the data disks (refuses non-blank disks)
./fsb box net                            # RTT and iperf3 between every pair on the storage IPs
for fs in native mergerfs mergerfs-pt moosefs seaweedfs glusterfs; do ./fsb box bench $fs; done
for fs in moosefs seaweedfs glusterfs; do ./fsb box bench $fs wan; ./fsb box fail $fs; done
./fsb box report
```

**Tests** (all from node 1, caches dropped on every node before each read test): fio sequential
write/read 1 MiB, random read/write 4 KiB × 4 jobs with O_DIRECT, 4 KiB writes with `fdatasync`
after each (the commit cost), and a small-file run (create, stat, read, rename, unlink of 4 KiB
files, then create + fsync latency). `wan` adds `WAN_MS` of netem delay each way between nodes and
reruns the latency-sensitive tests. `fail` writes `FAIL_SIZE` of random data, SIGKILLs node
`FAIL_NODE`'s storage daemon two seconds in, then checks that the write finished, that the file
reads back identical while degraded, that new writes still work, and how long healing takes once the
daemon is back.
