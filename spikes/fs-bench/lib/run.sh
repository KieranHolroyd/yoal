# bench / fail / net commands. Sourced by ./fsb after the target and lib/common.sh.

load_fs() {
  [ -f "fs/$1.sh" ] || { echo "no fs/$1.sh" >&2; exit 2; }
  FS=$1; unset -f fs_stop fs_start fs_health 2>/dev/null || true
  source "fs/$1.sh"
}

# Lima disks never shrink (no TRIM to the Mac), so stop before the Mac's disk fills.
guard_space() {
  [ "$TRANSPORT" = lima ] || return 0
  local free; free=$(df -g /System/Volumes/Data | awk 'NR==2{print $4}')
  [ "$free" -ge "${MIN_FREE_GB:-6}" ] || { echo "Mac has only ${free} GiB free; stopping" >&2; exit 1; }
}

drop_all() { for i in 1 2 3; do nrun "$i" "sync; echo 3 > /proc/sys/vm/drop_caches" & done; wait; }

# WAN emulation: netem delay on each node's interface towards the other nodes.
wan_on()  { for i in 1 2 3; do nsh "$i" PEER="$(ip_of $(( i % 3 + 1 )))" MS="$1" <<'EOF' & done; wait
dev=$(ip -o route get "$PEER" | sed -n 's/.* dev \([^ ]*\).*/\1/p')
tc qdisc replace dev "$dev" root netem delay "${MS}ms"
EOF
}
wan_off() { for i in 1 2 3; do nsh "$i" PEER="$(ip_of $(( i % 3 + 1 )))" <<'EOF' & done; wait
dev=$(ip -o route get "$PEER" | sed -n 's/.* dev \([^ ]*\).*/\1/p')
tc qdisc del dev "$dev" root 2>/dev/null || true
EOF
}

tag() { # add fs/profile to every JSON line on stdin
  python3 -c '
import json, sys
for line in sys.stdin:
    line = line.strip()
    if line.startswith("{"):
        o = json.loads(line); o.update(fs=sys.argv[1], profile=sys.argv[2], target=sys.argv[3]); print(json.dumps(o), flush=True)
    elif line:
        print(line, file=sys.stderr)' "$1" "$2" "$TARGET"
}

cmd_bench() {
  load_fs "$1"; local profile=${2:-lan}
  local out="$RES/$FS-$profile.jsonl"
  guard_space
  log "$FS ($profile): install"; fs_install
  trap 'log "teardown $FS"; wan_off; fs_down' EXIT
  fs_down >/dev/null 2>&1 || true
  log "$FS: up"; fs_up
  local tests="seqwrite seqread randread randwrite syncwrite"
  if [ "$profile" = wan ]; then
    log "WAN: +${WAN_MS:-10} ms each way between nodes"; wan_on "${WAN_MS:-10}"
    tests="seqwrite seqread syncwrite"
  fi
  : > "$out"
  nrun 1 "mkdir -p $FS_MNT/fsb"
  for t in $tests; do
    [ "$t" = seqwrite ] || drop_all
    log "$FS: fio $t"
    nrun 1 "/opt/fsb/fio.sh $FS_MNT/fsb ${SIZE:-1G} ${RUNTIME:-20} $t" | tag "$FS" "$profile" | tee -a "$out"
  done
  nrun 1 "/opt/fsb/fio.sh $FS_MNT/fsb 0 0 clean"
  log "$FS: small files"
  nrun 1 "python3 /opt/fsb/meta.py $FS_MNT/fsb ${META_FILES:-5000} ${FSYNC_FILES:-300}" | tag "$FS" "$profile" | tee -a "$out"
  guard_space
}

# Node-loss test: copy a random file onto the pool, kill FAIL_NODE's storage daemon two seconds in,
# check the write finished and the data reads back identical, then restart and time the heal.
cmd_fail() {
  load_fs "$1"; local victim=${FAIL_NODE:-2} out="$RES/$1-fail.jsonl"
  type fs_stop >/dev/null 2>&1 || { echo "$FS has no fs_stop; nothing to fail" >&2; exit 2; }
  guard_space
  fs_install
  trap 'log "teardown $FS"; fs_start '"$victim"' >/dev/null 2>&1; fs_down' EXIT
  fs_down >/dev/null 2>&1 || true
  fs_up
  nrun 1 "head -c ${FAIL_SIZE:-512M} /dev/urandom > /root/fsb-src; sha256sum /root/fsb-src | cut -d' ' -f1 > /root/fsb-src.sha; mkdir -p $FS_MNT/fsb; rm -f $FS_MNT/fsb/f"
  log "$FS: writing ${FAIL_SIZE:-512M}; node $victim dies in 2 s"
  local tw=$SECONDS
  ( nrun 1 "start=\$(date +%s%N); if timeout 300 dd if=/root/fsb-src of=$FS_MNT/fsb/f bs=1M conv=fsync status=none; then rc=0; else rc=\$?; fi; echo \"rc=\$rc ms=\$(( (\$(date +%s%N) - start) / 1000000 ))\"" > "$RES/.fail-write" 2>&1 ) &
  local wpid=$!
  sleep 2; fs_stop "$victim"; log "node $victim storage killed"
  wait "$wpid" || true
  local write; write=$(tail -1 "$RES/.fail-write"); log "write: $write (wall $((SECONDS - tw)) s)"
  drop_all
  local readback; readback=$(nrun 1 "if timeout 300 sha256sum $FS_MNT/fsb/f 2>/dev/null | cut -d' ' -f1 | cmp -s - /root/fsb-src.sha; then echo identical; else echo DIFFERENT-or-unreadable; fi")
  log "degraded read-back: $readback"
  local wsecs=$SECONDS
  local write2; write2=$(nrun 1 "if timeout 120 dd if=/root/fsb-src of=$FS_MNT/fsb/g bs=1M count=64 conv=fsync status=none; then echo ok; else echo failed; fi")
  log "new write while degraded: $write2 ($((SECONDS - wsecs)) s)"
  fs_start "$victim"; log "node $victim back"
  local healed="n/a" t0=$SECONDS
  if type fs_health >/dev/null 2>&1; then
    healed="not within 180 s"
    while [ $((SECONDS - t0)) -lt 180 ]; do
      local h; h=$(fs_health 2>/dev/null || true)
      if ! grep -qE '[1-9]' <<<"$(grep -iE 'undergoal|missing|endangered|Total Number' <<<"$h")"; then healed="$((SECONDS - t0)) s"; break; fi
      sleep 5
    done
  fi
  log "healed: $healed"
  python3 -c 'import json,sys; print(json.dumps(dict(test="node_loss", fs=sys.argv[1], target=sys.argv[2], victim=int(sys.argv[3]), write=sys.argv[4], readback=sys.argv[5], degraded_write=sys.argv[6], healed=sys.argv[7])))' \
    "$FS" "$TARGET" "$victim" "$write" "$readback" "$write2" "$healed" | tee "$out"
  nrun 1 "rm -f /root/fsb-src /root/fsb-src.sha"
}

cmd_net() {
  local out="$RES/net.jsonl"; : > "$out"
  for i in 1 2 3; do nrun "$i" "pkill iperf3 || true; sleep 0.5; iperf3 -s -D"; done
  for a in 1 2 3; do for b in 1 2 3; do [ "$a" = "$b" ] && continue
    nsh "$a" PEER="$(ip_of "$b")" A="$a" B="$b" <<'EOF' | tee -a "$out"
rtt=$(ping -c 5 -q "$PEER" | sed -n 's|.*= [0-9.]*/\([0-9.]*\)/.*|\1|p')
gbps=$(iperf3 -c "$PEER" -t 5 -P 4 -J 2>/dev/null | jq '.end.sum_received.bits_per_second/1e9*100|round/100')
echo "{\"test\":\"net\",\"from\":$A,\"to\":$B,\"rtt_ms\":${rtt:-null},\"gbps\":${gbps:-null}}"
EOF
  done; done
  for i in 1 2 3; do nrun "$i" "pkill iperf3 || true"; done
}
