#!/usr/bin/env python3
"""Markdown tables from results/<target>/*.jsonl. Usage: report.py <results dir>"""
import json, pathlib, sys

rows = []
for p in sorted(pathlib.Path(sys.argv[1]).glob("*.jsonl")):
    rows += [json.loads(l) for l in p.read_text().splitlines() if l.startswith("{")]

def cell(r):
    if r is None: return "—"
    if "error" in r: return "fail"
    t = r["test"]
    if t in ("seqwrite", "seqread"): return f'{r["mbps"]:.0f} MB/s'
    if t in ("randread", "randwrite"): return f'{r["iops"]:,} IOPS' + ("" if r.get("direct", True) else " (cached)")
    if t == "syncwrite": return f'{r["iops"]:,}/s, p50 {r["lat_p50_us"]/1000:.2f} ms'
    if t == "meta_create_fsync": return f'{r["ops"]:,}/s, p50 {r["lat_p50_ms"]} ms, p99 {r["lat_p99_ms"]} ms'
    return f'{r["ops"]:,}/s'

bench = [r for r in rows if r["test"] not in ("node_loss", "net")]
cols = list(dict.fromkeys(f'{r["fs"]}/{r["profile"]}' for r in bench))
tests = ["seqwrite", "seqread", "randread", "randwrite", "syncwrite", "meta_create", "meta_stat",
         "meta_read", "meta_rename", "meta_unlink", "meta_create_fsync"]
if cols:
    idx = {(f'{r["fs"]}/{r["profile"]}', r["test"]): r for r in bench}
    print("| test | " + " | ".join(cols) + " |")
    print("|---|" + "---|" * len(cols))
    for t in tests:
        print(f"| {t} | " + " | ".join(cell(idx.get((c, t))) for c in cols) + " |")

fails = [r for r in rows if r["test"] == "node_loss"]
if fails:
    print("\n| node loss | write during loss | degraded read-back | new write while degraded | healed after restart |")
    print("|---|---|---|---|---|")
    for r in fails:
        print(f'| {r["fs"]} (node {r["victim"]}) | {r["write"]} | {r["readback"]} | {r["degraded_write"]} | {r["healed"]} |')

net = [r for r in rows if r["test"] == "net"]
if net:
    print("\n| link | RTT ms | Gbit/s (4 streams) |\n|---|---|---|")
    for r in net:
        print(f'| {r["from"]} → {r["to"]} | {r["rtt_ms"]} | {r["gbps"]} |')
