# GlusterFS 11 "replica 2 arbiter 1": full copies on nodes 1 and 2, node 3 is a metadata-only
# arbiter (the witness pattern). Kernel-free FUSE client on node 1.
FS_DESC="GlusterFS 11: replica 2 + arbiter on n3"
FS_MNT=/mnt/glusterfs
fs_install() {
  for i in 1 2 3; do
    nrun "$i" "dpkg -s glusterfs-server >/dev/null 2>&1 || DEBIAN_FRONTEND=noninteractive apt-get install -yq glusterfs-server >/dev/null; systemctl enable --now glusterd" &
  done; wait
  nrun 1 "gluster peer probe $IP_2 >/dev/null; gluster peer probe $IP_3 >/dev/null; sleep 2; gluster pool list"
}
fs_up() {
  for i in 1 2 3; do nrun "$i" "mkdir -p /srv/d1/gluster/b"; done
  nsh 1 A="$IP_1" B="$IP_2" C="$IP_3" MNT="$FS_MNT" <<'EOF2'
gluster --mode=script volume create fsb replica 2 arbiter 1 $A:/srv/d1/gluster/b $B:/srv/d1/gluster/b $C:/srv/d1/gluster/b >/dev/null
gluster --mode=script volume start fsb >/dev/null
mkdir -p "$MNT"; mount -t glusterfs "$A:/fsb" "$MNT"; findmnt "$MNT"
EOF2
}
fs_down() {
  nrun 1 "umount -l $FS_MNT 2>/dev/null; gluster --mode=script volume stop fsb force >/dev/null 2>&1; gluster --mode=script volume delete fsb >/dev/null 2>&1; true"
  for i in 1 2 3; do nrun "$i" "rm -rf /srv/d1/gluster" & done; wait
}
fs_stop()  { nrun "$1" "pkill -9 glusterfsd || true"; }
fs_start() { nrun 1 "gluster --mode=script volume start fsb force >/dev/null"; }
fs_health() { nrun 1 "gluster volume heal fsb info summary 2>/dev/null | grep -E 'Total Number|Brick' | head -6"; }
