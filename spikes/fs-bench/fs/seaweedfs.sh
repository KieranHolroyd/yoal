# SeaweedFS: master + filer on node 1, a volume server per node (one rack each), weed mount on
# node 1, replication 010 (2 copies on different racks). Every daemon is a transient systemd unit.
FS_DESC="SeaweedFS: master+filer n1, volume n1-n3, replication 010"
FS_MNT=/mnt/seaweedfs
WEED_VERSION=${WEED_VERSION:-4.55}
fs_install() {
  for i in 1 2 3; do
    nsh "$i" V="$WEED_VERSION" <<'EOF2' &
command -v weed >/dev/null && weed version 2>/dev/null | grep -q "$V" && exit 0
arch=$(dpkg --print-architecture)
curl -fsSL "https://github.com/seaweedfs/seaweedfs/releases/download/$V/linux_$arch.tar.gz" | tar xz -C /usr/local/bin weed
weed version | head -1
EOF2
  done; wait
}
_weed_unit() { # node unit-name command...
  local i=$1 u=$2; shift 2
  nrun "$i" "printf '#!/bin/sh\nexec %s\n' '$*' > /opt/fsb/$u.sh; chmod +x /opt/fsb/$u.sh; systemctl reset-failed $u 2>/dev/null || true; systemd-run -q --collect --unit=$u /opt/fsb/$u.sh"
}
fs_up() {
  nrun 1 "mkdir -p /srv/d1/weed/m /srv/d1/weed/f $FS_MNT"
  _weed_unit 1 fsb-weed-master weed master -mdir=/srv/d1/weed/m -ip="$IP_1" -defaultReplication=010 -volumeSizeLimitMB=256
  sleep 3
  for i in 1 2 3; do
    nrun "$i" "mkdir -p /srv/d1/weed/v"
    _weed_unit "$i" fsb-weed-volume weed volume -dir=/srv/d1/weed/v -max=0 -mserver="$IP_1:9333" -ip="$(ip_of "$i")" -dataCenter=dc1 -rack="r$i"
  done
  sleep 3
  _weed_unit 1 fsb-weed-filer weed filer -master="$IP_1:9333" -ip="$IP_1" -defaultStoreDir=/srv/d1/weed/f
  sleep 4
  _weed_unit 1 fsb-weed-mount weed mount -filer="$IP_1:8888" -dir="$FS_MNT" -replication=010
  nrun 1 "for _ in \$(seq 30); do findmnt $FS_MNT >/dev/null && break; sleep 1; done; findmnt $FS_MNT"
}
fs_down() {
  nrun 1 "umount -l $FS_MNT 2>/dev/null; systemctl stop fsb-weed-mount fsb-weed-filer 2>/dev/null; true"
  for i in 1 2 3; do nrun "$i" "systemctl stop fsb-weed-volume fsb-weed-master 2>/dev/null; rm -rf /srv/d1/weed; true" & done; wait
}
fs_stop()  { nrun "$1" "systemctl kill -s KILL fsb-weed-volume"; }
fs_start() { nrun "$1" "systemctl reset-failed fsb-weed-volume 2>/dev/null || true; systemd-run -q --collect --unit=fsb-weed-volume /opt/fsb/fsb-weed-volume.sh"; }
