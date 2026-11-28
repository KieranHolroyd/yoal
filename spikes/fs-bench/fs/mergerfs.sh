# Single-node pool of two disks on node 1 (Unraid user-share equivalent, no parity).
FS_DESC=${FS_DESC:-"mergerfs 2 disks, page cache, no passthrough"}
FS_MNT=/mnt/mergerfs
MERGERFS_VERSION=${MERGERFS_VERSION:-2.42.0}
MERGERFS_OPTS=${MERGERFS_OPTS:-"cache.files=partial,category.create=pfrd,moveonenospc=true,func.getattr=newest"}
fs_install() {
  nsh 1 V="$MERGERFS_VERSION" <<'EOF2'
command -v mergerfs >/dev/null && mergerfs --version | grep -q "$V" && exit 0
. /etc/os-release; arch=$(dpkg --print-architecture)
cd /tmp
if curl -fsSLO "https://github.com/trapexit/mergerfs/releases/download/$V/mergerfs_$V.$ID-${VERSION_CODENAME}_$arch.deb"; then
  apt-get install -yq "./mergerfs_$V.$ID-${VERSION_CODENAME}_$arch.deb"
else
  curl -fsSL "https://github.com/trapexit/mergerfs/releases/download/$V/mergerfs-static-linux_$arch.tar.gz" | tar xz -C /
fi
mergerfs --version | head -1
EOF2
}
fs_up() {
  [ -n "${DEV2_1:-}" ] || { echo "mergerfs needs DEV2_1 (a second disk on node 1)" >&2; return 1; }
  nrun 1 "mkdir -p /srv/d1/mfs-pool /srv/d2/mfs-pool $FS_MNT && mergerfs -o $MERGERFS_OPTS /srv/d1/mfs-pool:/srv/d2/mfs-pool $FS_MNT && findmnt $FS_MNT"
}
fs_down() { nrun 1 "umount $FS_MNT 2>/dev/null || true; rm -rf /srv/d1/mfs-pool /srv/d2/mfs-pool"; }
