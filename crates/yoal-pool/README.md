# yoal-pool

Pooled, tiered filesystem over plain disks: the P1 of [docs/POOLFS.md](../../docs/POOLFS.md).
Many disks of different sizes become one FUSE mount; every file is stored whole as a plain file
on one disk (readable without this software); new files land on the fast tier; hot files are
promoted on their second open and cold ones demoted when the fast tier passes a watermark. Open
files are handed to the kernel with FUSE passthrough (Linux ≥ 6.9), so data I/O runs at native
speed.

```sh
cargo build --release                      # Linux; the host needs /dev/fuse (fuse3 package)
sudo install target/release/yoal-pool /usr/local/bin/
sudo install -m 644 yoal-pool/dist/pool.example.toml /etc/yoal/pool.toml   # edit branches
sudo install -m 644 yoal-pool/dist/yoal-pool.service /etc/systemd/system/
sudo systemctl enable --now yoal-pool

yoal-pool status        # branches, fill, passthrough, mover counters
yoal-pool heat          # hottest files
yoal-pool plan          # what the mover would do now
yoal-pool move          # run one mover pass
yoal-pool fsck          # offline: temp files and duplicate copies
yoal-pool bench disk /srv/nvme/pool          # sequential, random read, flush latency
yoal-pool bench serve 10.0.0.5:19950 --token t   # on one node
yoal-pool bench net 10.0.0.5:19950 --token t     # on another: RTT and Gbit/s both ways
```

Several nodes (P2a, docs/POOLFS.md §4): add a `[cluster]` section (`dist/pool.example.toml` has
one, commented) on every node. One node is primary, the others keep full plain-file replicas and
mount read-only; leases from a majority of nodes plus an optional witness
(`yoal-pool witness <addr> --token-file …`) decide who that is, so a dead primary is replaced
automatically and a cut-off one fences itself.

Tests: `cargo test` (unit tests anywhere; the mount tests in `tests/mount.rs` need Linux, root
and `/dev/fuse`, and are skipped otherwise). Conformance and benchmark results are in
[docs/POOLFS.md §3.7](../../docs/POOLFS.md); `bench-results/` holds the raw benchmark rows.
