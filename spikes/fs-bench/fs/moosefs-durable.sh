# MooseFS with HDD_FSYNC_BEFORE_CLOSE = 1: chunkservers fsync chunk files instead of acknowledging
# from page cache.
FS_DESC="MooseFS 4, chunkservers fsync before close"
MFS_FSYNC=1
source fs/moosefs.sh
