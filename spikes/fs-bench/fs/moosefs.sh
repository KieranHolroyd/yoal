# MooseFS 4 CE: master on node 1, chunkservers on all three, client on node 1, 2 copies.
FS_DESC=${FS_DESC:-"MooseFS 4: master n1, chunkservers n1-n3, 2 copies"}
MFS_FSYNC=${MFS_FSYNC:-0}   # HDD_FSYNC_BEFORE_CLOSE on the chunkservers (MooseFS default 0)
FS_MNT=/mnt/moosefs
fs_install() {
  for i in 1 2 3; do
    nsh "$i" ROLE=$([ "$i" = 1 ] && echo master || echo chunk) <<'EOF2' &
. /etc/os-release
if [ ! -f /etc/apt/sources.list.d/moosefs.list ]; then
  command -v gpg >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -yq gnupg >/dev/null
  mkdir -p /etc/apt/keyrings
  curl -fsSL https://repository.moosefs.com/moosefs.key | gpg --batch --yes -o /etc/apt/keyrings/moosefs.gpg --dearmor
  echo "deb [signed-by=/etc/apt/keyrings/moosefs.gpg] https://repository.moosefs.com/moosefs-4/apt/$ID/$VERSION_CODENAME $VERSION_CODENAME main" > /etc/apt/sources.list.d/moosefs.list
  apt-get update -q
fi
pk="moosefs-chunkserver"; [ "$ROLE" = master ] && pk="$pk moosefs-master moosefs-client moosefs-cli"
dpkg -s $pk >/dev/null 2>&1 || DEBIAN_FRONTEND=noninteractive apt-get install -yq $pk
systemctl disable --now moosefs-master moosefs-chunkserver 2>/dev/null || true
EOF2
  done; wait
}
fs_up() {
  nsh 1 <<'EOF2'
cd /etc/mfs; for f in *.sample; do [ -f "${f%.sample}" ] || cp "$f" "${f%.sample}"; done
[ -f /var/lib/mfs/metadata.mfs ] || cp /var/lib/mfs/metadata.mfs.empty /var/lib/mfs/metadata.mfs
chown -R mfs:mfs /var/lib/mfs
systemctl start moosefs-master
EOF2
  for i in 1 2 3; do
    nsh "$i" M="$IP_1" FS="$MFS_FSYNC" <<'EOF2' &
cd /etc/mfs; for f in *.sample; do [ -f "${f%.sample}" ] || cp "$f" "${f%.sample}"; done
sed -i '/^MASTER_HOST/d; /^HDD_FSYNC_BEFORE_CLOSE/d' mfschunkserver.cfg
printf 'MASTER_HOST = %s\nHDD_FSYNC_BEFORE_CLOSE = %s\n' "$M" "$FS" >> mfschunkserver.cfg
mkdir -p /srv/d1/mfs; chown mfs:mfs /srv/d1/mfs; echo /srv/d1/mfs > mfshdd.cfg
systemctl start moosefs-chunkserver
EOF2
  done; wait
  nsh 1 M="$IP_1" MNT="$FS_MNT" <<'EOF2'
mkdir -p "$MNT"; mfsmount "$MNT" -H "$M" >/dev/null
for _ in $(seq 30); do [ "$(mfscli -H "$M" -SCS 2>/dev/null | grep -c "$M\|chunk")" -ge 1 ] && break; sleep 1; done
sleep 5
(mfssetgoal -r 2 "$MNT" 2>/dev/null || mfssetsclass -r 2 "$MNT") >/dev/null 2>&1 || true
echo "storage class: $(mfsgetsclass "$MNT" 2>/dev/null | tail -1)"
EOF2
}
fs_down() {
  nrun 1 "umount -l $FS_MNT 2>/dev/null || true"
  for i in 1 2 3; do nrun "$i" "systemctl stop moosefs-chunkserver moosefs-master 2>/dev/null || true; rm -rf /srv/d1/mfs; rm -f /var/lib/mfs/*.mfs /var/lib/mfs/*.mfs.back* /var/lib/mfs/changelog* 2>/dev/null; true" & done; wait
}
fs_stop()  { nrun "$1" "systemctl kill -s KILL moosefs-chunkserver"; }
fs_start() { nrun "$1" "systemctl reset-failed moosefs-chunkserver 2>/dev/null || true; systemctl start moosefs-chunkserver"; }
fs_health() { nrun 1 "mfscli -H $IP_1 -SIG 2>/dev/null | grep -iE 'undergoal|missing|endangered' | head -5"; }
