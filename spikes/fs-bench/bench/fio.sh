#!/usr/bin/env bash
# Runs on the client node as root. Usage: fio.sh <dir> <size> <runtime-seconds> <tests...>
# tests: seqwrite seqread randread randwrite syncwrite clean
# Prints one JSON object per test. Random tests use O_DIRECT so the page cache can't serve them;
# a filesystem that refuses O_DIRECT is rerun buffered and marked "direct": false.
# syncwrite reports the fdatasync latency (the commit cost), not the write() latency.
set -euo pipefail
dir=$1 size=$2 runtime=$3; shift 3
f="$dir/fio.dat"
summ='.jobs[0] as $j |
  (if ($j.write.io_bytes > 0) then $j.write else $j.read end) as $s |
  (if $sync then $j.sync.lat_ns else $s.clat_ns end) as $l |
  {test:$t, direct:$direct, mbps:(($s.bw_bytes/1048576*10|round)/10), iops:($s.iops|round),
   lat_p50_us:((($l.percentile["50.000000"] // $l.mean // 0)/1000)|round),
   lat_p99_us:((($l.percentile["99.000000"] // 0)/1000)|round)}'
run() { # name direct(0|1) fio-args...
  local name=$1 direct=$2; shift 2
  local sync=false; [ "$name" = syncwrite ] && sync=true
  local out
  # hard stop: a hung mount is a result, not a reason to wait forever
  if out=$(timeout -k 10 "${FIO_TIMEOUT:-$(( runtime * 3 + 300 ))}" fio --name="$name" --filename="$f" --size="$size" --ioengine=psync --direct="$direct" \
      --output-format=json --group_reporting "$@" 2>/dev/null) && [ "$(jq '.jobs[0].error' <<<"$out")" = 0 ]; then
    jq -c --arg t "$name" --argjson direct "$([ "$direct" = 1 ] && echo true || echo false)" --argjson sync "$sync" "$summ" <<<"$out"
  elif [ "$direct" = 1 ]; then
    run "$name" 0 "$@"
  else
    local rc=$?
    # timeout only signals the parent; fio's forked job processes would keep the mount busy
    pkill -9 -f "fio --name=$name --filename=$f" 2>/dev/null || true
    echo "{\"test\":\"$name\",\"error\":\"$([ $rc = 124 ] || [ $rc = 137 ] && echo "hung, killed after timeout" || echo "fio exit $rc")\"}"
  fi
}
for t in "$@"; do
  case $t in
    seqwrite)  rm -f "$f"; run seqwrite 0 --rw=write --bs=1M --end_fsync=1 ;;
    seqread)   run seqread   0 --rw=read --bs=1M ;;
    randread)  run randread  1 --rw=randread --bs=4k --numjobs=4 --time_based --runtime="$runtime" ;;
    randwrite) run randwrite 1 --rw=randwrite --bs=4k --numjobs=4 --time_based --runtime="$runtime" ;;
    syncwrite) run syncwrite 0 --rw=randwrite --bs=4k --fdatasync=1 --time_based --runtime="$runtime" ;;
    clean)     rm -f "$f" ;;
  esac
done
