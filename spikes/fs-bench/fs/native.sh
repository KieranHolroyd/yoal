# Baseline: XFS on one disk of node 1, no pooling.
FS_DESC="XFS on one disk (baseline)"
FS_MNT=/srv/d1/native
fs_install() { :; }
fs_up()   { nrun 1 "mkdir -p $FS_MNT"; }
fs_down() { nrun 1 "rm -rf $FS_MNT"; }
