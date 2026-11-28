# mergerfs with FUSE passthrough (Linux 6.9+): reads/writes go straight to the branch file.
FS_DESC="mergerfs 2 disks, FUSE passthrough"
MERGERFS_OPTS="cache.files=full,passthrough.io=rw,category.create=pfrd,moveonenospc=true"
source fs/mergerfs.sh
