# Shared helpers. Source after loading a target env file.

# nsh <i> [VAR=value ...] : run the bash script on stdin as root on node i.
nsh() {
  local i=$1; shift
  local node_var="NODE_$i"; local node=${!node_var}
  local pre=""
  for kv in "$@"; do pre+="export ${kv%%=*}=$(printf '%q' "${kv#*=}"); "; done
  { printf 'set -euo pipefail; %s\n' "$pre"; cat; } | case "$TRANSPORT" in
    incus) ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 "$BOX" "incus exec $node -- bash -s" ;;
    ssh)  ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 "$node" "${SSH_SUDO:-sudo -n} bash -s" ;;
    *) echo "unknown TRANSPORT $TRANSPORT" >&2; return 2 ;;
  esac
}

# nrun <i> <command...> : one-liner form of nsh
nrun() { local i=$1; shift; printf 'set +e; %s\n' "$*" | nsh "$i"; }   # no -e: teardown lines must run to the end

# npush <i> <local file> <remote path> : copy a text file to node i
npush() {
  local i=$1 src=$2 dst=$3
  { printf 'mkdir -p %q; base64 -d > %q <<"FSB_EOF"\n' "$(dirname "$dst")" "$dst"
    base64 < "$src"
    printf 'FSB_EOF\nchmod +x %q\n' "$dst"; } | nsh "$i"
}

ip_of() { local v="IP_$1"; echo "${!v}"; }
log() { printf '\033[1m[%s] %s\033[0m\n' "$(date +%H:%M:%S)" "$*" >&2; }
