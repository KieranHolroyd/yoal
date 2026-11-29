#!/bin/sh
#
# Yoal monthly restore drill.
#
#   sudo yoal-restore-drill           # normal, drives the systemd timer too
#   sudo yoal-restore-drill --quiet   # what yoal-restore-drill.service runs
#
# Restores the latest Litestream snapshot + WAL frames from R2 into a scratch directory,
# then compares it with the live database: table list, row counts and a SHA-256 over every
# row (ordered by primary key). Any difference, a missing backup, or an integrity failure
# exits non-zero (which is what the timer's failure alert keys off).
#
# The control plane and Litestream are briefly stopped so the comparison is deterministic
# (Litestream flushes its final WAL frames on SIGTERM). Agents and Caddy keep serving the
# last desired state, so sites stay up. Set YOAL_DRILL_NO_QUIESCE=1 for a best-effort
# comparison while everything keeps running (it can produce false mismatches).

set -eu

ENV_FILE="${YOAL_ENV_FILE:-/etc/yoal/yoal.env}"
# Which Litestream and config the platform database replicates with: the installed unit's ExecStart
# (scripts/release/litestream-lineage.ts). The 0.3 and 0.5 lineages live under different prefixes,
# so a restore must read the one that is replicating, never whichever files exist on disk.
LITESTREAM_UNIT_FILE="${YOAL_LITESTREAM_UNIT_FILE:-/etc/systemd/system/yoal-litestream.service}"
LITESTREAM_BIN="${YOAL_LITESTREAM_BIN:-}"
LITESTREAM_CONFIG="${YOAL_LITESTREAM_CONFIG:-}"
if [ -z "$LITESTREAM_CONFIG" ] && [ -r "$LITESTREAM_UNIT_FILE" ]; then
	_ls_exec=$(sed -n 's/^ExecStart=//p' "$LITESTREAM_UNIT_FILE" | head -n 1)
	[ -n "$LITESTREAM_BIN" ] || LITESTREAM_BIN=${_ls_exec%% *}
	LITESTREAM_CONFIG=$(printf '%s\n' "$_ls_exec" | sed -n 's/.*-config \([^ ]*\).*/\1/p')
fi
LITESTREAM_CONFIG="${LITESTREAM_CONFIG:-/etc/yoal/litestream.yml}"
LITESTREAM_BIN="${LITESTREAM_BIN:-litestream}"
# Installer layout: /opt/yoal/current/{runtime/bun,repo/scripts}. Release-bundle layout:
# $YOAL_APP_DIR/{runtime/bun,tools}. Both are supported.
ROOT="${YOAL_ROOT:-/opt/yoal/current}"
APP_DIR="${YOAL_APP_DIR:-$ROOT/control-plane}"
CONTROL_SOCKET="${YOAL_CONTROL_SOCKET:-/run/yoal/control.sock}"
DRILL_DIR="${YOAL_RESTORE_DRILL_DIR:-/var/lib/yoal/drill}"
KEEP="${YOAL_RESTORE_DRILL_KEEP:-3}"
STATUS_FILE="$DRILL_DIR/status.json"

QUIET=0
NO_QUIESCE="${YOAL_DRILL_NO_QUIESCE:-0}"

say() { [ "$QUIET" = "1" ] || printf '%s\n' "$*"; }
warn() { printf 'yoal-drill: warning: %s\n' "$*" >&2; }
die() { printf 'yoal-drill: error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# Read only the named keys from the systemd EnvironmentFile and export them. The file is never
# executed: values such as `Yoal <noreply@…>` or passwords containing `$`, `;` or spaces are not
# shell syntax. Double-quoted values use systemd escapes (\" \\ \` \$).
load_env() {
	_file="$1"
	shift
	while IFS= read -r _line || [ -n "$_line" ]; do
		case "$_line" in '' | '#'* | ';'*) continue ;; esac
		_key=${_line%%=*}
		[ "$_key" != "$_line" ] || continue
		_val=${_line#*=}
		for _want in "$@"; do
			[ "$_key" = "$_want" ] || continue
			case "$_val" in
				\"*\")
					_val=${_val#\"}
					_val=${_val%\"}
					_val=$(printf '%s' "$_val" | sed 's/\\\(["\\`$]\)/\1/g')
					;;
				\'*\')
					_val=${_val#\'}
					_val=${_val%\'}
					;;
			esac
			export "$_key=$_val"
		done
	done <"$_file"
}

find_bun() {
	for _candidate in "${YOAL_BUN:-}" "$ROOT/runtime/bun" "$ROOT/runtime/bin/bun" "$APP_DIR/runtime/bun"; do
		if [ -n "$_candidate" ] && [ -x "$_candidate" ]; then
			printf '%s\n' "$_candidate"
			return 0
		fi
	done
	command -v bun 2>/dev/null
}

for _arg in "$@"; do
	case "$_arg" in
		--quiet | -q) QUIET=1 ;;
		--no-quiesce) NO_QUIESCE=1 ;;
		-h | --help)
			cat <<'EOF'
Usage: yoal-restore-drill [--quiet] [--no-quiesce]

  --quiet       only print on failure (used by the systemd timer)
  --no-quiesce  do not stop the control plane/Litestream; comparison is best-effort
EOF
			exit 0
			;;
		*) die "unknown argument '$_arg'" ;;
	esac
done

[ "$(id -u)" -eq 0 ] || die "run as root"
[ -r "$ENV_FILE" ] || die "missing $ENV_FILE"
[ -r "$LITESTREAM_CONFIG" ] || die "missing $LITESTREAM_CONFIG"
have "$LITESTREAM_BIN" || die "litestream is not installed"
have sqlite3 || die "sqlite3 is not installed"
have cmp || die "cmp is not installed"
have curl || die "curl is not installed"

load_env "$ENV_FILE" YOAL_DATA_DIR R2_ACCOUNT_ID R2_BUCKET R2_ENDPOINT R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
if [ -z "${R2_ENDPOINT:-}" ] && [ -n "${R2_ACCOUNT_ID:-}" ]; then
	export R2_ENDPOINT="https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com"
fi

DB_PATH="${YOAL_DATA_DIR:-/var/lib/yoal/data}/yoal.db"
[ -f "$DB_PATH" ] || die "live database $DB_PATH does not exist"

SELF_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
FINGERPRINT="$SELF_DIR/yoal-db-fingerprint.ts"
if [ ! -f "$FINGERPRINT" ]; then
	# Release bundles put shared helpers in control-plane/tools/.
	FINGERPRINT="$APP_DIR/tools/yoal-db-fingerprint.ts"
fi
[ -f "$FINGERPRINT" ] || die "missing fingerprint helper (looked in $SELF_DIR and $APP_DIR/tools)"

BUN=$(find_bun || true)
[ -n "$BUN" ] || die "no Bun runtime (looked for $ROOT/runtime/bun, $APP_DIR/runtime/bun and bun on PATH)"

mkdir -p "$DRILL_DIR"
RUN_DIR="$DRILL_DIR/run-$(date -u +%Y%m%dT%H%M%SZ)-$$"
mkdir -p "$RUN_DIR"

CP_WAS_ACTIVE=0
LS_WAS_ACTIVE=0
SERVICES_STOPPED=0

wait_for_control_plane() {
	_i=0
	while [ "$_i" -lt "${YOAL_HEALTH_TIMEOUT:-60}" ]; do
		_code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 \
			--unix-socket "$CONTROL_SOCKET" http://localhost/ 2>/dev/null || true)
		case "$_code" in
			2* | 3* | 4*) return 0 ;;
		esac
		_i=$((_i + 1))
		sleep 1
	done
	return 1
}

# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup() {
	if [ "$SERVICES_STOPPED" = "1" ]; then
		if [ "$CP_WAS_ACTIVE" = "1" ]; then
			systemctl start yoal-control-plane.service >/dev/null 2>&1 || true
			wait_for_control_plane >/dev/null 2>&1 || true
		fi
		if [ "$LS_WAS_ACTIVE" = "1" ]; then
			systemctl start yoal-litestream.service >/dev/null 2>&1 || true
		fi
	fi
}
trap cleanup EXIT HUP INT TERM

write_status() {
	_ok="$1"
	_reason="$2"
	_tmp="$STATUS_FILE.tmp.$$"
	printf '{"ok":%s,"at":"%s","live":"%s","restored":"%s","reason":"%s"}\n' \
		"$_ok" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$DB_PATH" "$RUN_DIR/restored.db" "$_reason" \
		>"$_tmp"
	mv "$_tmp" "$STATUS_FILE"
}

say "Restore drill starting; scratch directory: $RUN_DIR"

systemctl is-active --quiet yoal-control-plane.service && CP_WAS_ACTIVE=1
systemctl is-active --quiet yoal-litestream.service && LS_WAS_ACTIVE=1

if [ "$NO_QUIESCE" = "1" ]; then
	warn "YOAL_DRILL_NO_QUIESCE=1: the comparison may differ because writes are in flight"
else
	say "Quiescing control plane and Litestream for a consistent comparison"
	systemctl stop yoal-control-plane.service >/dev/null 2>&1 || true
	systemctl stop yoal-litestream.service >/dev/null 2>&1 || true
	SERVICES_STOPPED=1
fi

say "Restoring the latest snapshot from R2"
if ! "$LITESTREAM_BIN" restore -config "$LITESTREAM_CONFIG" -o "$RUN_DIR/restored.db" "$DB_PATH"; then
	write_status false "litestream restore failed"
	die "litestream restore failed (is R2 reachable and configured?)"
fi
[ -s "$RUN_DIR/restored.db" ] || {
	write_status false "restored database is empty"
	die "restored database is empty"
}

CHECK=$(sqlite3 "$RUN_DIR/restored.db" 'PRAGMA integrity_check;' 2>&1 || true)
[ "$CHECK" = "ok" ] || {
	write_status false "integrity_check failed"
	die "restored database failed integrity_check: $CHECK"
}

say "Fingerprinting live and restored databases"
# Fingerprint a copy of the live database (and its WAL), taken while quiesced. Even a read-only open
# of a WAL database creates its -shm, and a root-owned -shm or -wal in the yoal-owned data directory
# would lock the control plane out of its own database.
LIVE_COPY="$RUN_DIR/live.db"
cp "$DB_PATH" "$LIVE_COPY"
if [ -f "$DB_PATH-wal" ]; then cp "$DB_PATH-wal" "$LIVE_COPY-wal"; fi
"$BUN" "$FINGERPRINT" "$LIVE_COPY" >"$RUN_DIR/live.json" ||
	{
		write_status false "live fingerprint failed"
		die "could not fingerprint the live database"
	}
rm -f "$LIVE_COPY" "$LIVE_COPY-wal" "$LIVE_COPY-shm"
"$BUN" "$FINGERPRINT" "$RUN_DIR/restored.db" >"$RUN_DIR/restored.json" ||
	{
		write_status false "restored fingerprint failed"
		die "could not fingerprint the restored database"
	}

if ! cmp -s "$RUN_DIR/live.json" "$RUN_DIR/restored.json"; then
	write_status false "table counts/checksum differ"
	if have diff; then
		diff -u "$RUN_DIR/live.json" "$RUN_DIR/restored.json" >&2 || true
	fi
	die "restore drill FAILED: restored data does not match the live database (artifacts in $RUN_DIR)"
fi

TABLES=$(grep -c '"rows"' "$RUN_DIR/live.json" || true)
CHECKSUM=$(grep '"sha256"' "$RUN_DIR/live.json" | tail -n 1 | sed -E 's/.*"sha256": *"([0-9a-f]+)".*/\1/')
write_status true "ok"
say "Restore drill PASSED: $TABLES tables, checksum $CHECKSUM"

# Restart services now rather than waiting for the EXIT trap so the health check can fail
# the drill if the control plane does not come back.
if [ "$SERVICES_STOPPED" = "1" ]; then
	if [ "$CP_WAS_ACTIVE" = "1" ]; then
		say "Restarting the control plane"
		systemctl start yoal-control-plane.service
		if ! wait_for_control_plane; then
			write_status false "control plane unhealthy after drill"
			die "control plane did not become healthy after the drill"
		fi
	fi
	if [ "$LS_WAS_ACTIVE" = "1" ]; then
		systemctl start yoal-litestream.service
	fi
	SERVICES_STOPPED=0
fi

# Keep the newest N run directories. Failures are kept regardless by returning above.
if [ "$KEEP" -gt 0 ]; then
	_i=0
	for _dir in $(ls -1dt "$DRILL_DIR"/run-* 2>/dev/null || true); do
		_i=$((_i + 1))
		[ "$_i" -le "$KEEP" ] && continue
		rm -rf "$_dir"
	done
fi

exit 0
