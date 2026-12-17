#!/usr/bin/env bash
# Idle profile of a Yoal node (docs/IDLE-COST.md). Read-only: it samples /proc and, when
# bpftrace is installed, traces exec() calls and the control plane's inbound HTTP request lines.
# It changes nothing on the node.
#
#   sudo bash scripts/idle-profile.sh [window-seconds]     # default 60
#
# Sections:
#   1. CPU per process over the window (own + reaped children), % of one core.
#   2. Bun processes split by thread: HeapHelper (GC markers) vs the JS thread vs the rest.
#   3. exec() calls by parent process (bpftrace).
#   4. HTTP requests the local control plane received, by method and path (bpftrace).
# Sections 3 and 4 run after the CPU window, one after the other, each for the same window.
# The sampler forks only a handful of processes per snapshot, so it barely shows up itself.
set -euo pipefail

WINDOW="${1:-60}"
HZ="$(getconf CLK_TCK)"

# pid|ticks(own)|ticks(children)|cmdline, using bash builtins only (no fork per process).
snapshot_processes() {
	local p stat rest cmd args comm
	for p in /proc/[0-9]*; do
		{ read -r stat <"$p/stat"; } 2>/dev/null || continue
		rest="${stat##*) }"
		# shellcheck disable=SC2086
		set -- $rest
		args=()
		{ mapfile -d '' -t args <"$p/cmdline"; } 2>/dev/null || true
		comm="${stat#*(}"
		cmd="${args[*]:-[${comm%%) *}]}"
		echo "${p#/proc/}|$((${12} + ${13}))|$((${14} + ${15}))|${cmd:0:100}"
	done
}

# pid/tid|thread-name|ticks for every thread of the given pids.
snapshot_threads() {
	local pid t stat rest comm
	for pid in "$@"; do
		for t in /proc/"$pid"/task/*; do
			{ read -r stat <"$t/stat"; } 2>/dev/null || continue
			{ read -r comm <"$t/comm"; } 2>/dev/null || continue
			rest="${stat##*) }"
			# shellcheck disable=SC2086
			set -- $rest
			echo "$pid/${t##*/}|$comm|$((${12} + ${13}))"
		done
	done
}

bun_pids() {
	local p cmd
	for p in /proc/[0-9]*; do
		cmd=""
		{ IFS= read -r -d '' cmd <"$p/cmdline" || true; } 2>/dev/null
		case "$cmd" in */bun) echo "${p#/proc/}" ;; esac
	done
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

mapfile -t BUN < <(bun_pids)
forks1="$(awk '/^processes/{print $2}' /proc/stat)"
snapshot_processes >"$tmp/p1"
snapshot_threads "${BUN[@]}" >"$tmp/t1"
sleep "$WINDOW"
snapshot_processes >"$tmp/p2"
snapshot_threads "${BUN[@]}" >"$tmp/t2"
forks2="$(awk '/^processes/{print $2}' /proc/stat)"

echo "== $(hostname) $(date -u +%FT%TZ) window=${WINDOW}s nproc=$(nproc) load=$(cut -d' ' -f1-3 /proc/loadavg)"
echo "== new tasks (fork+clone, threads included): $(((forks2 - forks1) / WINDOW))/s"
echo
echo "== 1. CPU per process, % of one core (own+children)"
join -t'|' <(sort -t'|' -k1,1 "$tmp/p1") <(sort -t'|' -k1,1 "$tmp/p2") |
	awk -F'|' -v W="$WINDOW" -v HZ="$HZ" '{ own = $5 - $2; ch = $6 - $3; if (own + ch > 0) printf "%6.2f%%  own=%5.2f%%  children=%5.2f%%  %s\n", 100 * (own + ch) / HZ / W, 100 * own / HZ / W, 100 * ch / HZ / W, $7 }' |
	sort -rn | head -25

echo
echo "== 2. Bun processes by thread, % of one core"
# Threads join on pid/tid; threads that started or ended inside the window are left out.
join -t'|' <(sort -t'|' -k1,1 "$tmp/t1") <(sort -t'|' -k1,1 "$tmp/t2") |
	awk -F'|' -v W="$WINDOW" -v HZ="$HZ" '{
		split($1, a, "/"); pid = a[1]; name = $2; d = $5 - $3;
		if (name == "HeapHelper") gc[pid] += d; else if (name == "bun") js[pid] += d; else if (name == "mi-scavenger") mi[pid] += d; else other[pid] += d; seen[pid] = 1
	} END { for (p in seen) printf "%s|%.2f|%.2f|%.2f|%.2f\n", p, 100*gc[p]/HZ/W, 100*js[p]/HZ/W, 100*mi[p]/HZ/W, 100*other[p]/HZ/W }' |
	while IFS='|' read -r pid gc js mi other; do
		cmd=""
		{ IFS= read -r -d '' cmd <"/proc/$pid/cmdline" || true; } 2>/dev/null
		rest="$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | cut -d' ' -f2-3 || true)"
		rss="$(awk '/^VmRSS/{print int($2/1024)}' "/proc/$pid/status" 2>/dev/null || echo '?')"
		unit="$(awk -F/ '/^0::/{print $NF}' "/proc/$pid/cgroup" 2>/dev/null || true)"
		max="$(cat "/sys/fs/cgroup/system.slice/$unit/memory.max" 2>/dev/null || echo '?')"
		[ "$max" != "?" ] && [ "$max" != "max" ] && max="$((max / 1048576))M"
		printf "  gc=%5.2f%%  js=%5.2f%%  mimalloc=%5.2f%%  other=%5.2f%%  rss=%sM limit=%s  %s\n" "$gc" "$js" "$mi" "$other" "$rss" "$max" "$rest"
	done

if ! command -v bpftrace >/dev/null 2>&1; then
	echo
	echo "(bpftrace not installed: skipping exec and request tracing)"
	exit 0
fi

echo
echo "== 3. exec() calls in ${WINDOW}s, by parent and program (systemctl: also the verb and unit kind)"
# argv is read from the new image (arg_start), because Bun spawns from pool threads and the
# execve tracepoints miss those calls. argv[0] is "/usr/bin/systemctl" (19 bytes with its NUL),
# so argv[1] starts at +19; for "show" (5 bytes) the unit name starts at +24.
# shellcheck disable=SC2016 # bpftrace variables, not shell ones
timeout -s INT "$WINDOW" bpftrace -q -e '
tracepoint:sched:sched_process_exec { @exec[curtask->real_parent->comm, str(args->filename)] = count(); }
tracepoint:sched:sched_process_exec /str(args->filename) == "/usr/bin/systemctl"/ {
	$a = curtask->mm->arg_start; @systemctl[str(uptr($a + 19), 16), str(uptr($a + 24), 22)] = count();
}' 2>/dev/null |
	sed -E 's/(wld|db|st|mq|reg|csh)_[0-9a-z]+/\1_*/g' |
	sed -nE 's/^@(exec|systemctl)\[(.*)\]: ([0-9]+)$/\1|\2|\3/p' |
	awk -F'|' '{ c[$1 ": " $2] += $3 } END { for (k in c) printf "%5d  %s\n", c[k], k }' | sort -rn | head -25 || true

cp_pid=""
for p in /proc/[0-9]*; do
	cmd=""
	{ IFS= read -r -d '' cmd <"$p/cmdline" || true; } 2>/dev/null
	case "$cmd" in */bun) ;; *) continue ;; esac
	args=()
	{ mapfile -d '' -t args <"$p/cmdline"; } 2>/dev/null || true
	case "${args[*]}" in *control-plane/build/index.js*)
		cp_pid="${p#/proc/}"
		break
		;;
	esac
done
if [ -z "$cp_pid" ]; then
	echo
	echo "(no control plane on this node: skipping the request mix)"
	exit 0
fi

echo
echo "== 4. Requests the control plane (pid $cp_pid) received in ${WINDOW}s"
timeout -s INT "$WINDOW" bpftrace -q -e "
tracepoint:syscalls:sys_enter_read /pid == $cp_pid/ { @buf[tid] = (uint64)args->buf; }
tracepoint:syscalls:sys_enter_recvfrom /pid == $cp_pid/ { @buf[tid] = (uint64)args->ubuf; }
tracepoint:syscalls:sys_exit_read, tracepoint:syscalls:sys_exit_recvfrom /pid == $cp_pid && @buf[tid]/ {
	if (args->ret > 12) { \$s = str(@buf[tid], 96); if (strncmp(\$s, \"GET \", 4) == 0 || strncmp(\$s, \"POST \", 5) == 0 || strncmp(\$s, \"PUT \", 4) == 0) { printf(\"%s\n\", \$s); } }
	delete(@buf[tid]);
} END { clear(@buf); }" 2>/dev/null |
	grep -aE '^(GET|POST|PUT) ' | sed -E 's/ HTTP\/1\.1.*//; s/\?.*//; s/[0-9a-f]{32}/<id>/g' | sort | uniq -c | sort -rn | head -25 || true
