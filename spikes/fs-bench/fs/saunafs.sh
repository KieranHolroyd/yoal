# SaunaFS (Leil, MooseFS/LizardFS lineage): master on node 1, chunkservers on all three, client on
# node 1, goal 2. Leil publishes x86_64 Ubuntu 22.04/24.04 packages only.
FS_DESC="SaunaFS: master n1, chunkservers n1-n3, goal 2"
FS_MNT=/mnt/saunafs
fs_install() {
  for i in 1 2 3; do
    nsh "$i" ROLE=$([ "$i" = 1 ] && echo master || echo chunk) <<'EOF2' &
. /etc/os-release
[ "$ID" = ubuntu ] && [ "$(dpkg --print-architecture)" = amd64 ] || { echo "SaunaFS packages are Ubuntu amd64 only" >&2; exit 1; }
if [ ! -f /etc/apt/sources.list.d/saunafs.list ]; then
  command -v gpg >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -yq gnupg >/dev/null
  mkdir -p /etc/apt/keyrings
  gpg --batch --no-default-keyring --keyring /etc/apt/keyrings/saunafs.gpg --keyserver hkps://keyserver.ubuntu.com --recv-keys 0xA80B96E2C79457D4 >/dev/null 2>&1
  echo "deb [signed-by=/etc/apt/keyrings/saunafs.gpg] https://repo.leil.io/repository/saunafs-ubuntu-$VERSION_ID/ $VERSION_CODENAME main" > /etc/apt/sources.list.d/saunafs.list
  apt-get update -q >/dev/null
fi
pk="saunafs-chunkserver"; [ "$ROLE" = master ] && pk="$pk saunafs-master saunafs-client saunafs-adm"
dpkg -s $pk >/dev/null 2>&1 || DEBIAN_FRONTEND=noninteractive apt-get install -yq $pk >/dev/null
systemctl disable --now saunafs-master saunafs-chunkserver 2>/dev/null || true
EOF2
  done; wait
}
_sfs_cfg() { # copy shipped examples into place once
  echo 'cd /etc/saunafs; for f in *.dist *.sample; do [ -e "$f" ] || continue; t=${f%.dist}; t=${t%.sample}; [ -f "$t" ] || cp "$f" "$t"; done'
}
fs_up() {
  { _sfs_cfg; cat <<'EOF2'; } | nsh 1
d=/var/lib/saunafs; [ -f $d/metadata.sfs ] || cp $d/metadata.sfs.empty $d/metadata.sfs
chown -R saunafs:saunafs $d 2>/dev/null || chown -R sfs:sfs $d
systemctl start saunafs-master
EOF2
  for i in 1 2 3; do
    { _sfs_cfg; cat <<'EOF2'; } | nsh "$i" M="$IP_1" &
cd /etc/saunafs
sed -i '/^MASTER_HOST/d' sfschunkserver.cfg; echo "MASTER_HOST = $M" >> sfschunkserver.cfg
u=$(stat -c %U /var/lib/saunafs)
mkdir -p /srv/d1/sfs; chown "$u:" /srv/d1/sfs; echo /srv/d1/sfs > sfshdd.cfg
systemctl start saunafs-chunkserver
EOF2
  done; wait
  nsh 1 M="$IP_1" MNT="$FS_MNT" <<'EOF2'
mkdir -p "$MNT"; sfsmount "$MNT" -H "$M" >/dev/null
sleep 8
saunafs setgoal -r 2 "$MNT" >/dev/null
echo "goal: $(saunafs getgoal "$MNT")"
EOF2
}
fs_down() {
  nrun 1 "umount -l $FS_MNT 2>/dev/null || true"
  for i in 1 2 3; do nrun "$i" "systemctl stop saunafs-chunkserver saunafs-master 2>/dev/null || true; rm -rf /srv/d1/sfs; rm -f /var/lib/saunafs/metadata.sfs /var/lib/saunafs/metadata.sfs.back* /var/lib/saunafs/changelog* 2>/dev/null; true" & done; wait
}
fs_stop()  { nrun "$1" "systemctl kill -s KILL saunafs-chunkserver"; }
fs_start() { nrun "$1" "systemctl reset-failed saunafs-chunkserver 2>/dev/null || true; systemctl start saunafs-chunkserver"; }
fs_health() { nrun 1 "saunafs-admin chunks-health $IP_1 9421 2>/dev/null | grep -iE 'missing|endangered|undergoal' | head -5"; }
