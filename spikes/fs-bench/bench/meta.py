#!/usr/bin/env python3
"""Small-file and metadata benchmark. Runs on the client node.
Usage: meta.py <dir> <files> <fsync_files>
Phases over <files> 4 KiB files in 20 directories: create, stat, read, rename, unlink (ops/s).
Then create+fsync of <fsync_files> files: ops/s and p50/p99 commit latency in ms.
Prints one JSON object per phase."""
import json, os, sys, time, statistics

root, n, nsync = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
base = os.path.join(root, "meta")
data = os.urandom(4096)
dirs = [os.path.join(base, f"d{i:02d}") for i in range(20)]
paths = [os.path.join(dirs[i % 20], f"f{i:06d}") for i in range(n)]

def phase(name, fn, items):
    t = time.perf_counter()
    for x in items:
        fn(x)
    dt = time.perf_counter() - t
    print(json.dumps({"test": f"meta_{name}", "ops": round(len(items) / dt), "secs": round(dt, 2)}), flush=True)

def mkdirs(d): os.makedirs(d, exist_ok=True)
def create(p):
    with open(p, "wb") as f: f.write(data)
def read(p):
    with open(p, "rb") as f: f.read()
def rename(p): os.rename(p, p + "r")
def unlink(p): os.unlink(p + "r")

phase("mkdir", mkdirs, dirs)
phase("create", create, paths)
os.system("sync; echo 3 > /proc/sys/vm/drop_caches")
phase("stat", os.stat, paths)
phase("read", read, paths)
phase("rename", rename, paths)
phase("unlink", unlink, paths)

lat = []
t0 = time.perf_counter()
for i in range(nsync):
    p = os.path.join(dirs[0], f"s{i:05d}")
    t = time.perf_counter()
    fd = os.open(p, os.O_CREAT | os.O_WRONLY, 0o644)
    os.write(fd, data); os.fsync(fd); os.close(fd)
    lat.append((time.perf_counter() - t) * 1000)
dt = time.perf_counter() - t0
q = statistics.quantiles(lat, n=100)
print(json.dumps({"test": "meta_create_fsync", "ops": round(nsync / dt),
                  "lat_p50_ms": round(q[49], 2), "lat_p99_ms": round(q[98], 2)}), flush=True)
for i in range(nsync):
    os.unlink(os.path.join(dirs[0], f"s{i:05d}"))
for d in dirs:
    os.rmdir(d)
os.rmdir(base)
