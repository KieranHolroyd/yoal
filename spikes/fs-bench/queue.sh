#!/usr/bin/env bash
# Run a list of fsb jobs one after another, each logged to results/<target>/.<job>.log.
# Usage: ./queue.sh <target> "bench glusterfs" "fail moosefs" ...
cd "$(dirname "$0")"; t=$1; shift
for job in "$@"; do
  log="results/$t/.${job// /-}.log"
  echo "[$(date +%T)] start $job" >> "results/$t/.queue.log"
  ./fsb "$t" $job > "$log" 2>&1; rc=$?
  echo "[$(date +%T)] end $job rc=$rc" >> "results/$t/.queue.log"
done
