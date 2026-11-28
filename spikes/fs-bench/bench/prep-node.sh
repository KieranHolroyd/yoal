#!/usr/bin/env bash
# Runs on each node as root. Installs tools and formats the data disk(s) as XFS at /srv/d1 (/srv/d2).
# Env: DEV (required), DEV2 (optional), FORCE_WIPE=1 to format a device that already has a
# filesystem or partitions. Never touches a mounted device.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
if ! command -v fio >/dev/null || ! command -v jq >/dev/null || ! command -v mkfs.xfs >/dev/null; then
  apt-get update -q && apt-get install -yq fio xfsprogs fuse3 iproute2 iperf3 python3 jq curl attr rsync
fi
grep -q '^user_allow_other' /etc/fuse.conf 2>/dev/null || echo user_allow_other >> /etc/fuse.conf
fmt() { # dev mountpoint
  local dev=$1 mp=$2
  if findmnt -rno TARGET "$mp" >/dev/null; then echo "$mp already mounted"; return; fi
  [ -b "$dev" ] || { echo "no block device $dev" >&2; exit 1; }
  if lsblk -no MOUNTPOINTS "$dev" | grep -q .; then echo "$dev is mounted somewhere; refusing" >&2; exit 1; fi
  if [ "$(blkid -o value -s TYPE "$dev" 2>/dev/null)" != "xfs" ] || [ "$(blkid -o value -s LABEL "$dev")" != "fsbench" ]; then
    if [ -n "$(blkid -o value -s TYPE "$dev" 2>/dev/null)" ] || [ "$(lsblk -no NAME "$dev" | wc -l)" -gt 1 ]; then
      [ "${FORCE_WIPE:-0}" = 1 ] || { echo "$dev has data (type $(blkid -o value -s TYPE "$dev")); set FORCE_WIPE=1 to format it" >&2; exit 1; }
    fi
    mkfs.xfs -f -L fsbench "$dev" >/dev/null
  fi
  mkdir -p "$mp" && mount -o noatime "$dev" "$mp"
}
fmt "$DEV" /srv/d1
[ -n "${DEV2:-}" ] && fmt "$DEV2" /srv/d2
echo "$(hostname): $(uname -m) $(uname -r) $(nproc) cpu $(free -g | awk '/Mem/{print $2}') GiB; $(df -h --output=target,size /srv/d* | tail -n +2 | tr '\n' ' ')"
