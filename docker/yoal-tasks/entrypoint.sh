#!/bin/sh
# yoal-tasks entrypoint (D469): settle the thread count once, then run the server.
#
# YOAL_CPU_THREADS comes from the platform (the server's CPU claim) or from the container's CPU
# quota (cpu-threads.sh). The thread pools the server's libraries size themselves from get the
# same number unless the platform set them: OMP_NUM_THREADS (onnxruntime, OpenMP) and
# OPENBLAS_NUM_THREADS (numpy).
set -eu

here=$(dirname "$0")
YOAL_CPU_THREADS=$("$here/cpu-threads.sh")
export YOAL_CPU_THREADS
export OMP_NUM_THREADS="${OMP_NUM_THREADS:-$YOAL_CPU_THREADS}"
export OPENBLAS_NUM_THREADS="${OPENBLAS_NUM_THREADS:-$YOAL_CPU_THREADS}"

exec python /app/server.py "$@"
