#!/bin/sh
# Print how many CPU threads yoal-tasks should use (D469, docs/AI.md §4.3).
#
#  1. YOAL_CPU_THREADS when the platform set it: the server's CPU claim (`threadsFor` in
#     packages/core/src/ai/engines.ts). A value that is not a positive integer is ignored.
#  2. The container's CPU quota: cgroup v2 `cpu.max` ("<quota> <period>", or "max"), else cgroup v1
#     `cpu.cfs_quota_us` / `cpu.cfs_period_us` (-1 means no quota), rounded up.
#  3. The CPUs this process may run on (`nproc`, else `getconf`).
#  4. 4.
#
# A quota never yields more threads than there are CPUs to run them, and the answer is 1-128.
# YOAL_CGROUP_ROOT points at another cgroup root, for the tests.
set -eu

is_count() {
	case "$1" in '' | *[!0-9]*) return 1 ;; esac
	[ "$1" -gt 0 ] 2>/dev/null
}

clamp() {
	n=$1
	[ "$n" -gt 128 ] && n=128
	[ "$n" -lt 1 ] && n=1
	echo "$n"
}

if is_count "${YOAL_CPU_THREADS:-}"; then
	clamp "$YOAL_CPU_THREADS"
	exit 0
fi

cpus=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || true)
is_count "$cpus" || cpus=''

root=${YOAL_CGROUP_ROOT:-/sys/fs/cgroup}
quota=''
period=''
if [ -r "$root/cpu.max" ]; then
	read -r quota period < "$root/cpu.max" || true
else
	for dir in "$root/cpu" "$root/cpu,cpuacct" "$root/cpuacct,cpu" "$root"; do
		if [ -r "$dir/cpu.cfs_quota_us" ] && [ -r "$dir/cpu.cfs_period_us" ]; then
			read -r quota < "$dir/cpu.cfs_quota_us" || true
			read -r period < "$dir/cpu.cfs_period_us" || true
			break
		fi
	done
fi

threads=''
if is_count "$quota" && is_count "$period"; then
	threads=$(( (quota + period - 1) / period ))
	if [ -n "$cpus" ] && [ "$threads" -gt "$cpus" ]; then threads=$cpus; fi
elif [ -n "$cpus" ]; then
	# "max", -1 or no cgroup file: no quota, so every CPU the process may use.
	threads=$cpus
fi

clamp "${threads:-4}"
