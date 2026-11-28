#!/usr/bin/env bash
# Runs as root on a single test box with no KVM. Builds three benchmark "nodes" as privileged
# Incus system containers on a local bridge. Each node's data disk is a new LV from the volume
# group's FREE space (existing LVs are never touched), formatted XFS on the host and passed in at
# /srv/d1 (node 1 also gets /srv/d2). Idempotent.
#   VG=ubuntu-vg LV_SIZE=12G ./setup-incus.sh          set up
#   ./setup-incus.sh down                               delete containers and the fsb-* LVs
set -euo pipefail
VG=${VG:-ubuntu-vg}; LV_SIZE=${LV_SIZE:-12G}; IMAGE=${IMAGE:-images:ubuntu/24.04}
disks="n1a n1b n2 n3"
if [ "${1:-}" = down ]; then
  for n in 1 2 3; do incus delete -f "fsb-$n" 2>/dev/null || true; done
  for d in $disks; do
    umount "/srv/fsb/$d" 2>/dev/null || true
    sed -i "\#/srv/fsb/$d #d" /etc/fstab
    lvremove -fy "$VG/fsb-$d" 2>/dev/null || true
  done
  exit 0
fi
for d in $disks; do
  lvs "$VG/fsb-$d" >/dev/null 2>&1 || { lvcreate -qy -L "$LV_SIZE" -n "fsb-$d" "$VG" >/dev/null; mkfs.xfs -q -L "fsb-$d" "/dev/$VG/fsb-$d"; }
  mkdir -p "/srv/fsb/$d"
  grep -q " /srv/fsb/$d " /etc/fstab || echo "/dev/$VG/fsb-$d /srv/fsb/$d xfs noatime,nofail 0 0" >> /etc/fstab
  findmnt -rn "/srv/fsb/$d" >/dev/null || mount "/srv/fsb/$d"
done
# a half-finished init leaves no pool, bridge or root device, so check each piece
incus storage show default >/dev/null 2>&1 || incus storage create default dir >/dev/null
incus network show incusbr0 >/dev/null 2>&1 || incus network create incusbr0 >/dev/null
incus profile device show default | grep -q '^root:' || incus profile device add default root disk path=/ pool=default >/dev/null
incus profile device show default | grep -q '^eth0:' || incus profile device add default eth0 nic network=incusbr0 name=eth0 >/dev/null
for n in 1 2 3; do
  if ! incus info "fsb-$n" >/dev/null 2>&1; then
    incus init -q "$IMAGE" "fsb-$n" \
      -c security.privileged=true -c security.nesting=true \
      -c raw.lxc=$'lxc.mount.auto = proc:rw sys:rw cgroup:rw\nlxc.apparmor.profile = unconfined\nlxc.cap.drop ='
    incus config device add "fsb-$n" fuse unix-char source=/dev/fuse path=/dev/fuse >/dev/null
    disk=n$n; [ "$n" = 1 ] && disk=n1a
    incus config device add "fsb-$n" d1 disk source="/srv/fsb/$disk" path=/srv/d1 >/dev/null
    [ "$n" = 1 ] && incus config device add fsb-1 d2 disk source=/srv/fsb/n1b path=/srv/d2 >/dev/null
  fi
  incus start "fsb-$n" 2>/dev/null || true
done
for n in 1 2 3; do
  for _ in $(seq 30); do ip=$(incus list "fsb-$n" -c4 -f csv | cut -d' ' -f1); [ -n "$ip" ] && break; sleep 1; done
  echo "fsb-$n $ip"
done
