//! The FUSE filesystem over a [`Pool`] (§3.2). Open files are handed to the kernel with
//! passthrough when available, so reads and writes do not come through here.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io;
use std::os::fd::RawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use fuser::{
    AccessFlags, BackingId, Errno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags,
    Generation, INodeNo, InitFlags, KernelConfig, LockOwner, OpenFlags, RenameFlags, ReplyAttr,
    ReplyCreate, ReplyData, ReplyDirectory, ReplyEmpty, ReplyEntry, ReplyIoctl, ReplyOpen,
    ReplyStatfs, ReplyStatx, ReplyWrite, ReplyXattr, Request, StatxMask, TimeOrNow, WriteFlags,
};
use log::{info, warn};
use parking_lot::Mutex;

use crate::bench::AlignedBuf;
use crate::changelog::{Attr, Op};
use crate::pool::{Pool, TMP_PREFIX, osstr_join};
use crate::sys;

const TTL: Duration = Duration::from_secs(1);
/// Dirty bytes on a handle after which written ranges are shipped without waiting (sync pools).
const EARLY_SHIP_BYTES: u64 = 8 << 20;

thread_local! {
    /// The highest sequence number the current handler logged (see `PoolFs::settle`).
    static PENDING: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
    /// Per-thread read buffers, reused across reads. Only the bytes a read returns are ever
    /// handed back, so a reused buffer needs no zeroing. Each grows to the largest read seen.
    static READ_BUF: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
    static READ_BUF_DIRECT: std::cell::RefCell<Option<AlignedBuf>> =
        const { std::cell::RefCell::new(None) };
}

/// A directory snapshot entry: (inode, kind, name).
type DirEntry = (u64, FileType, OsString);

struct Handle {
    ino: u64,
    rel: PathBuf,
    /// Shared so read/write can do their I/O after the handle table lock is released.
    file: Arc<File>,
    /// The fd is O_DIRECT (daemon I/O for an O_DIRECT open): I/O needs aligned buffers.
    direct: bool,
    /// Opened for writing: on release, a changed (or new) file is logged for replicas.
    write: bool,
    created: bool,
    /// (size, mtime, mtime_nsec) at open, to tell whether a write handle changed anything.
    at_open: (u64, i64, i64),
    /// Byte ranges written through the daemon since the last flush/fsync (sync replicas),
    /// sorted and non-overlapping.
    dirty: Vec<(u64, u64)>,
    /// Sum of the lengths in `dirty`, kept in step with it.
    dirty_bytes: u64,
    /// The size when ranges were last shipped (sync pools); None if nothing was shipped.
    shipped: Option<u64>,
    _backing: Option<Arc<BackingId>>,
}

pub struct PoolFs {
    pool: Arc<Pool>,
    passthrough: Arc<AtomicBool>,
    handles: Mutex<HashMap<u64, Handle>>,
    /// The live passthrough backing per inode.
    backing: Mutex<HashMap<u64, Weak<BackingId>>>,
    dirs: Mutex<HashMap<u64, Vec<DirEntry>>>,
    next_fh: AtomicU64,
}

fn errno(e: io::Error) -> Errno {
    Errno::from(e)
}

/// The caller's ids (fuser reports none for requests the kernel makes on its own behalf).
fn caller_uid(req: &Request) -> u32 {
    req.uid().unwrap_or(0)
}
fn caller_gid(req: &Request) -> u32 {
    req.gid().unwrap_or(0)
}

fn ts(secs: i64, nsec: i64) -> SystemTime {
    if secs >= 0 {
        UNIX_EPOCH + Duration::new(secs as u64, nsec as u32)
    } else {
        UNIX_EPOCH - Duration::from_secs(secs.unsigned_abs())
    }
}

fn kind(m: &fs::Metadata) -> FileType {
    let t = m.file_type();
    use std::os::unix::fs::FileTypeExt;
    if t.is_dir() {
        FileType::Directory
    } else if t.is_symlink() {
        FileType::Symlink
    } else if t.is_fifo() {
        FileType::NamedPipe
    } else if t.is_char_device() {
        FileType::CharDevice
    } else if t.is_block_device() {
        FileType::BlockDevice
    } else if t.is_socket() {
        FileType::Socket
    } else {
        FileType::RegularFile
    }
}

fn attr(ino: u64, m: &fs::Metadata) -> FileAttr {
    FileAttr {
        ino: INodeNo(ino),
        size: m.len(),
        blocks: m.blocks(),
        atime: ts(m.atime(), m.atime_nsec()),
        mtime: ts(m.mtime(), m.mtime_nsec()),
        ctime: ts(m.ctime(), m.ctime_nsec()),
        crtime: UNIX_EPOCH,
        kind: kind(m),
        perm: (m.mode() & 0o7777) as u16,
        nlink: m.nlink() as u32,
        uid: m.uid(),
        gid: m.gid(),
        rdev: m.rdev() as u32,
        flags: 0,
        blksize: m.blksize() as u32,
    }
}

impl PoolFs {
    /// `passthrough` starts as the configured wish and is cleared if the kernel refuses it.
    pub fn new(pool: Arc<Pool>, passthrough: Arc<AtomicBool>) -> Self {
        PoolFs {
            pool,
            passthrough,
            handles: Mutex::new(HashMap::new()),
            backing: Mutex::new(HashMap::new()),
            dirs: Mutex::new(HashMap::new()),
            next_fh: AtomicU64::new(1),
        }
    }

    fn rel(&self, ino: INodeNo) -> Result<PathBuf, Errno> {
        self.pool.inodes.lock().path(ino.0).ok_or(Errno::ENOENT)
    }

    fn child(&self, parent: INodeNo, name: &OsStr) -> Result<PathBuf, Errno> {
        // FUSE does not enforce NAME_MAX; the kernel's own filesystems answer ENAMETOOLONG.
        if name.len() > 255 {
            return Err(Errno::ENAMETOOLONG);
        }
        if name.as_bytes().starts_with(TMP_PREFIX.as_bytes()) {
            return Err(Errno::ENOENT); // mover temp files are invisible
        }
        Ok(osstr_join(&self.rel(parent)?, name))
    }

    fn entry_for(&self, rel: &Path) -> Result<FileAttr, Errno> {
        let (_, m) = self.pool.locate(rel).ok_or(Errno::ENOENT)?;
        let ino = self.pool.inodes.lock().lookup(rel, Some(&m));
        Ok(attr(ino, &m))
    }

    /// The gid a new entry gets: the parent's when the parent is setgid, else the caller's.
    fn new_gid(&self, req: &Request, parent_rel: &Path) -> u32 {
        match self.pool.locate(parent_rel) {
            Some((_, m)) if m.mode() & libc::S_ISGID != 0 => m.gid(),
            _ => caller_gid(req),
        }
    }

    /// Open the backing file the way the caller asked (access mode, O_APPEND, O_DIRECT, sync
    /// flags), for daemon I/O.
    fn open_as_asked(dir: RawFd, rel: &Path, flags: i32) -> io::Result<File> {
        let keep = libc::O_ACCMODE
            | libc::O_APPEND
            | libc::O_DIRECT
            | libc::O_SYNC
            | libc::O_DSYNC
            | libc::O_NOATIME;
        sys::open(dir, rel, flags & keep, 0)
    }

    /// Log a handle's written ranges (sync pools). Returns the op's sequence for the caller to
    /// wait on: flush (close) waits until replicas applied it, fsync until it is on their disks.
    fn ship(&self, fh: u64) -> Option<u64> {
        if !self.pool.is_primary() || self.pool.sync_peers().is_empty() {
            return None;
        }
        let taken = {
            let mut handles = self.handles.lock();
            handles.get_mut(&fh).and_then(|h| {
                if h.dirty.is_empty() {
                    return None;
                }
                let size = h.file.metadata().map(|m| m.len()).unwrap_or(0);
                h.shipped = Some(size);
                h.dirty_bytes = 0;
                Some((h.rel.clone(), size, std::mem::take(&mut h.dirty)))
            })
        };
        let (rel, size, ranges) = taken?;
        self.pool.log_op(Op::Write {
            path: rel.as_path().into(),
            size,
            ranges,
        })
    }

    /// On a pool with sync replicas: ask them to flush, for an fsync. Returns the sequence to wait
    /// on as durable (after the local flush, so both disks work at once).
    fn sync_point(&self) -> Option<u64> {
        if !self.pool.is_primary() || self.pool.sync_peers().is_empty() {
            return None;
        }
        self.pool.log_op(Op::Sync)
    }

    /// Log a namespace change. On a pool with sync replicas the handler waits for them with
    /// `settle()`, after dropping the namespace lock: the replica may need to fetch from us
    /// (which takes that lock) before it can acknowledge.
    fn logged(&self, op: Op) {
        if let Some(seq) = self.pool.log_op(op) {
            PENDING.with(|p| p.set(Some(p.get().map_or(seq, |q: u64| q.max(seq)))));
        }
    }

    /// Wait for the sync replicas on what this handler logged (call with no locks held).
    fn settle(&self) {
        if let Some(seq) = PENDING.with(|p| p.take()) {
            self.pool.sync_wait(Some(seq), false);
        }
    }

    /// Register a handle for an opened (or just created) file and answer the kernel.
    ///
    /// The kernel allows one backing file per inode, and once an inode has one, every further
    /// open must be passthrough with that backing (anything else fails with EIO). So:
    /// - an inode that already has a backing file: reuse it (an O_DIRECT open is then served
    ///   buffered; the data is the same);
    /// - with `direct_io = "honor"`, an O_DIRECT open of an inode with none: daemon I/O on a real
    ///   O_DIRECT descriptor with FOPEN_DIRECT_IO, so the page cache is bypassed as asked
    ///   (passthrough opens may join such an inode later);
    /// - anything else: a new, shared, buffered read-write backing file.
    fn finish_open(
        &self,
        ino: u64,
        rel: PathBuf,
        branch: usize,
        flags: i32,
        created: Option<File>,
        reply: OpenReply,
    ) {
        let dir = self.pool.fd(branch);
        let was_created = created.is_some();
        let want_direct = flags & libc::O_DIRECT != 0;
        let honor_direct = want_direct && self.pool.cfg.direct_io == crate::config::DirectIo::Honor;
        let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
        let mut backing_id: Option<Arc<BackingId>> = None;
        let mut fopen = FopenFlags::empty();
        let file: io::Result<File>;

        if self.passthrough.load(Ordering::Relaxed) {
            let mut cache = self.backing.lock();
            match cache.get(&ino).and_then(Weak::upgrade) {
                Some(id) => {
                    // This handle's own fd serves fsync and fstat.
                    file = created
                        .map(Ok)
                        .unwrap_or_else(|| sys::open(dir, &rel, libc::O_RDONLY, 0));
                    backing_id = Some(id);
                }
                None if honor_direct => {
                    drop(cache);
                    file = Self::open_as_asked(dir, &rel, flags)
                        .or_else(|_| Self::open_as_asked(dir, &rel, flags & !libc::O_DIRECT));
                    fopen = FopenFlags::FOPEN_DIRECT_IO;
                }
                None => {
                    let bf = sys::open(dir, &rel, libc::O_RDWR, 0)
                        .or_else(|_| Self::open_as_asked(dir, &rel, flags & !libc::O_DIRECT));
                    match bf {
                        Ok(bf) => match reply.open_backing(&bf) {
                            Ok(id) => {
                                let id = Arc::new(id);
                                cache.insert(ino, Arc::downgrade(&id));
                                backing_id = Some(id);
                                file = Ok(bf);
                            }
                            Err(e) => {
                                warn!("passthrough unavailable ({e}); falling back to daemon I/O");
                                self.passthrough.store(false, Ordering::Relaxed);
                                drop(cache);
                                file = Self::open_as_asked(dir, &rel, flags);
                            }
                        },
                        Err(e) => file = Err(e),
                    }
                    drop(created);
                }
            }
        } else {
            file = match created {
                Some(f) if !want_direct && flags & libc::O_APPEND == 0 => Ok(f),
                _ => Self::open_as_asked(dir, &rel, flags),
            };
        }

        let file = match file {
            Ok(f) => f,
            Err(e) => return reply.error(errno(e)),
        };
        if flags & libc::O_TRUNC != 0 {
            // Through the path: this handle's own fd may be read-only (reused backing).
            if let Err(e) = sys::truncate(dir, &rel, 0) {
                return reply.error(errno(e));
            }
        }
        self.pool.opened(&rel);
        let id = backing_id.clone();
        let direct = backing_id.is_none() && fd_is_direct(&file);
        let write = flags & libc::O_ACCMODE != libc::O_RDONLY;
        let at_open = file
            .metadata()
            .map(|m| (m.len(), m.mtime(), m.mtime_nsec()))
            .unwrap_or_default();
        let created = was_created;
        self.handles.lock().insert(
            fh,
            Handle {
                ino,
                rel,
                file: Arc::new(file),
                direct,
                write,
                created,
                at_open,
                dirty: Vec::new(),
                dirty_bytes: 0,
                shipped: None,
                _backing: backing_id,
            },
        );
        reply.send(FileHandle(fh), fopen, id.as_deref());
    }
}

/// `open` and `create` answer differently; this hides the difference from `finish_open`.
enum OpenReply {
    Open(ReplyOpen),
    Create(ReplyCreate, FileAttr),
}

impl OpenReply {
    fn open_backing(&self, f: &File) -> io::Result<BackingId> {
        match self {
            OpenReply::Open(r) => r.open_backing(f),
            OpenReply::Create(r, _) => r.open_backing(f),
        }
    }
    fn error(self, e: Errno) {
        match self {
            OpenReply::Open(r) => r.error(e),
            OpenReply::Create(r, _) => r.error(e),
        }
    }
    fn send(self, fh: FileHandle, flags: FopenFlags, id: Option<&BackingId>) {
        match (self, id) {
            (OpenReply::Open(r), Some(id)) => r.opened_passthrough(fh, flags, id),
            (OpenReply::Open(r), None) => r.opened(fh, flags),
            (OpenReply::Create(r, a), Some(id)) => {
                r.created_passthrough(&TTL, &a, Generation(0), fh, flags, id)
            }
            (OpenReply::Create(r, a), None) => r.created(&TTL, &a, Generation(0), fh, flags),
        }
    }
}

/// Add a written range, merging with overlapping or adjacent ones. `v` stays sorted and `bytes`
/// stays the sum of its lengths. Only the merged range is inserted, at its sorted position.
fn add_range(v: &mut Vec<(u64, u64)>, bytes: &mut u64, off: u64, len: u64) {
    if len == 0 {
        return;
    }
    let (mut s, mut e) = (off, off + len);
    let mut removed = 0u64;
    v.retain(|&(o, l)| {
        let (os, oe) = (o, o + l);
        if oe < s || os > e {
            true
        } else {
            s = s.min(os);
            e = e.max(oe);
            removed += l;
            false
        }
    });
    let merged = (s, e - s);
    *bytes = bytes.saturating_sub(removed) + merged.1;
    let at = v.partition_point(|r| *r < merged);
    v.insert(at, merged);
}

fn fd_is_direct(f: &File) -> bool {
    use std::os::fd::AsRawFd;
    let fl = unsafe { libc::fcntl(f.as_raw_fd(), libc::F_GETFL) };
    fl >= 0 && fl & libc::O_DIRECT != 0
}

fn reply_xattr(r: Result<Vec<u8>, Errno>, size: u32, reply: ReplyXattr) {
    match r {
        Ok(v) if size == 0 => reply.size(v.len() as u32),
        Ok(v) if v.len() > size as usize => reply.error(Errno::ERANGE),
        Ok(v) => reply.data(&v),
        Err(e) => reply.error(e),
    }
}

fn utime_spec(t: Option<TimeOrNow>) -> libc::timespec {
    match t {
        None => libc::timespec {
            tv_sec: 0,
            tv_nsec: libc::UTIME_OMIT,
        },
        Some(TimeOrNow::Now) => libc::timespec {
            tv_sec: 0,
            tv_nsec: libc::UTIME_NOW,
        },
        Some(TimeOrNow::SpecificTime(st)) => {
            let d = st.duration_since(UNIX_EPOCH).unwrap_or_default();
            libc::timespec {
                tv_sec: d.as_secs() as _,
                tv_nsec: d.subsec_nanos() as _,
            }
        }
    }
}

impl Filesystem for PoolFs {
    fn init(&mut self, _req: &Request, config: &mut KernelConfig) -> io::Result<()> {
        if self.passthrough.load(Ordering::Relaxed) {
            let ok = config.add_capabilities(InitFlags::FUSE_PASSTHROUGH).is_ok()
                && config.set_max_stack_depth(2).is_ok();
            // Daemon-I/O opens next to passthrough ones use FOPEN_DIRECT_IO; let them mmap.
            let _ = config.add_capabilities(InitFlags::FUSE_DIRECT_IO_ALLOW_MMAP);
            if !ok {
                warn!(
                    "kernel does not offer FUSE passthrough (needs Linux >= 6.9); using daemon I/O"
                );
                self.passthrough.store(false, Ordering::Relaxed);
            }
        }
        info!(
            "mounted; passthrough {}",
            if self.passthrough.load(Ordering::Relaxed) {
                "on"
            } else {
                "off"
            }
        );
        Ok(())
    }

    fn lookup(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        let _g = self.pool.ns.read();
        match self
            .child(parent, name)
            .and_then(|rel| self.entry_for(&rel))
        {
            Ok(a) => reply.entry(&TTL, &a, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn forget(&self, _req: &Request, ino: INodeNo, nlookup: u64) {
        self.pool.inodes.lock().forget(ino.0, nlookup);
    }

    fn getattr(&self, _req: &Request, ino: INodeNo, fh: Option<FileHandle>, reply: ReplyAttr) {
        if let Some(fh) = fh
            && let Some(h) = self.handles.lock().get(&fh.0)
        {
            return match h.file.metadata() {
                Ok(m) => reply.attr(&TTL, &attr(ino.0, &m)),
                Err(e) => reply.error(errno(e)),
            };
        }
        let _g = self.pool.ns.read();
        let r = self
            .rel(ino)
            .and_then(|rel| self.pool.locate(&rel).ok_or(Errno::ENOENT));
        match r {
            Ok((_, m)) => reply.attr(&TTL, &attr(ino.0, &m)),
            Err(e) => {
                // Unlinked while open: the open handle still describes it.
                let m = self
                    .handles
                    .lock()
                    .values()
                    .find(|h| h.ino == ino.0)
                    .map(|h| h.file.metadata());
                match m {
                    Some(Ok(m)) => reply.attr(&TTL, &attr(ino.0, &m)),
                    _ => reply.error(e),
                }
            }
        }
    }

    fn setattr(
        &self,
        _req: &Request,
        ino: INodeNo,
        mode: Option<u32>,
        uid: Option<u32>,
        gid: Option<u32>,
        size: Option<u64>,
        atime: Option<TimeOrNow>,
        mtime: Option<TimeOrNow>,
        _ctime: Option<SystemTime>,
        fh: Option<FileHandle>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<fuser::BsdFileFlags>,
        _kill_suid_gid: bool,
        reply: ReplyAttr,
    ) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        let _g = self.pool.ns.read();
        let run = || -> Result<fs::Metadata, Errno> {
            let rel = self.rel(ino)?;
            let targets = self.pool.locate_all(&rel);
            if targets.is_empty() {
                return Err(Errno::ENOENT);
            }
            for (b, m) in &targets {
                let dir = self.pool.fd(*b);
                if let Some(sz) = size {
                    let via_handle = fh
                        .and_then(|fh| self.handles.lock().get(&fh.0).map(|h| h.file.set_len(sz)));
                    match via_handle {
                        Some(r) => r.map_err(errno)?,
                        None => sys::truncate(dir, &rel, sz).map_err(errno)?,
                    }
                }
                if let Some(mode) = mode
                    && !m.file_type().is_symlink()
                {
                    sys::chmod(dir, &rel, mode & 0o7777).map_err(errno)?;
                }
                if uid.is_some() || gid.is_some() {
                    sys::chown(dir, &rel, uid.unwrap_or(u32::MAX), gid.unwrap_or(u32::MAX))
                        .map_err(errno)?;
                }
                if atime.is_some() || mtime.is_some() {
                    sys::utimens(dir, &rel, &[utime_spec(atime), utime_spec(mtime)])
                        .map_err(errno)?;
                }
            }
            let m = sys::lstat(self.pool.fd(targets[0].0), &rel).map_err(errno)?;
            self.logged(Op::Attr {
                path: rel.as_path().into(),
                attr: Attr::of(&m),
            });
            if size.is_some() && m.is_file() {
                self.pool.log_op(Op::File {
                    path: rel.as_path().into(),
                });
            }
            Ok(m)
        };
        let res = run();
        drop(_g);
        self.settle();
        match res {
            Ok(m) => reply.attr(&TTL, &attr(ino.0, &m)),
            Err(e) => reply.error(e),
        }
    }

    fn readlink(&self, _req: &Request, ino: INodeNo, reply: ReplyData) {
        let r = self.rel(ino).and_then(|rel| {
            let (b, _) = self.pool.locate(&rel).ok_or(Errno::ENOENT)?;
            sys::readlink(self.pool.fd(b), &rel).map_err(errno)
        });
        match r {
            Ok(t) => reply.data(t.as_os_str().as_bytes()),
            Err(e) => reply.error(e),
        }
    }

    fn mknod(
        &self,
        req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        umask: u32,
        rdev: u32,
        _owner: fuser::Owner,
        reply: ReplyEntry,
    ) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        let _g = self.pool.ns.write();
        let run = || -> Result<FileAttr, Errno> {
            let rel = self.child(parent, name)?;
            if self.pool.locate(&rel).is_some() {
                return Err(Errno::EEXIST);
            }
            let b = self.pool.place().map_err(errno)?;
            self.pool.ensure_parent(b, &rel).map_err(errno)?;
            let dir = self.pool.fd(b);
            sys::mknod(dir, &rel, mode & !umask, rdev as u64).map_err(errno)?;
            sys::chown(
                dir,
                &rel,
                caller_uid(req),
                self.new_gid(req, rel.parent().unwrap_or(Path::new(""))),
            )
            .map_err(errno)?;
            let m = sys::lstat(dir, &rel).map_err(errno)?;
            self.logged(Op::Mknod {
                path: rel.as_path().into(),
                mode: m.mode(),
                rdev: m.rdev(),
                attr: Attr::of(&m),
            });
            self.entry_for(&rel)
        };
        let res = run();
        drop(_g);
        self.settle();
        match res {
            Ok(a) => reply.entry(&TTL, &a, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn mkdir(
        &self,
        req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        umask: u32,
        _owner: fuser::Owner,
        reply: ReplyEntry,
    ) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        let _g = self.pool.ns.write();
        let run = || -> Result<FileAttr, Errno> {
            let rel = self.child(parent, name)?;
            if self.pool.locate(&rel).is_some() {
                return Err(Errno::EEXIST);
            }
            let prel = rel.parent().unwrap_or(Path::new("")).to_path_buf();
            let pm = self.pool.locate(&prel).ok_or(Errno::ENOENT)?.1;
            let b = self.pool.place().map_err(errno)?;
            self.pool.ensure_parent(b, &rel).map_err(errno)?;
            let dir = self.pool.fd(b);
            let mut perm = mode & !umask & 0o7777;
            if pm.mode() & libc::S_ISGID != 0 {
                perm |= libc::S_ISGID;
            }
            sys::mkdir(dir, &rel, perm & 0o777).map_err(errno)?;
            sys::chown(dir, &rel, caller_uid(req), self.new_gid(req, &prel)).map_err(errno)?;
            sys::chmod(dir, &rel, perm).map_err(errno)?;
            let m = sys::lstat(dir, &rel).map_err(errno)?;
            self.logged(Op::Mkdir {
                path: rel.as_path().into(),
                attr: Attr::of(&m),
            });
            self.entry_for(&rel)
        };
        let res = run();
        drop(_g);
        self.settle();
        match res {
            Ok(a) => reply.entry(&TTL, &a, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn unlink(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        let _g = self.pool.ns.write();
        let run = || -> Result<(), Errno> {
            let rel = self.child(parent, name)?;
            let all = self.pool.locate_all(&rel);
            if all.is_empty() {
                return Err(Errno::ENOENT);
            }
            if all.iter().any(|(_, m)| m.is_dir()) {
                return Err(Errno::EISDIR);
            }
            for (b, _) in all {
                sys::unlink(self.pool.fd(b), &rel).map_err(errno)?;
            }
            self.logged(Op::Unlink {
                path: rel.as_path().into(),
            });
            self.pool.inodes.lock().unlink(&rel);
            self.pool.heat.lock().remove(&rel);
            Ok(())
        };
        let res = run();
        drop(_g);
        self.settle();
        match res {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn rmdir(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        let _g = self.pool.ns.write();
        let run = || -> Result<(), Errno> {
            let rel = self.child(parent, name)?;
            let all = self.pool.locate_all(&rel);
            if all.is_empty() {
                return Err(Errno::ENOENT);
            }
            if !all.iter().all(|(_, m)| m.is_dir()) {
                return Err(Errno::ENOTDIR);
            }
            if !self.pool.list_dir(&rel).map_err(errno)?.is_empty() {
                return Err(Errno::ENOTEMPTY);
            }
            for (b, _) in all {
                let dir = self.pool.fd(b);
                // A mover temp file left behind would make rmdir fail; it is never user data.
                if let Ok(entries) = sys::read_dir(dir, &rel) {
                    for (name, _) in entries {
                        if name.as_bytes().starts_with(TMP_PREFIX.as_bytes()) {
                            let _ = sys::unlink(dir, &rel.join(&name));
                        }
                    }
                }
                sys::rmdir(dir, &rel).map_err(errno)?;
            }
            self.logged(Op::Rmdir {
                path: rel.as_path().into(),
            });
            self.pool.inodes.lock().unlink(&rel);
            Ok(())
        };
        let res = run();
        drop(_g);
        self.settle();
        match res {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn symlink(
        &self,
        req: &Request,
        parent: INodeNo,
        link_name: &OsStr,
        target: &Path,
        _owner: fuser::Owner,
        reply: ReplyEntry,
    ) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        let _g = self.pool.ns.write();
        let run = || -> Result<FileAttr, Errno> {
            let rel = self.child(parent, link_name)?;
            if self.pool.locate(&rel).is_some() {
                return Err(Errno::EEXIST);
            }
            let b = self.pool.place().map_err(errno)?;
            self.pool.ensure_parent(b, &rel).map_err(errno)?;
            let dir = self.pool.fd(b);
            sys::symlink(target, dir, &rel).map_err(errno)?;
            sys::chown(
                dir,
                &rel,
                caller_uid(req),
                self.new_gid(req, rel.parent().unwrap_or(Path::new(""))),
            )
            .map_err(errno)?;
            let m = sys::lstat(dir, &rel).map_err(errno)?;
            self.logged(Op::Symlink {
                path: rel.as_path().into(),
                target: target.into(),
                attr: Attr::of(&m),
            });
            self.entry_for(&rel)
        };
        let res = run();
        drop(_g);
        self.settle();
        match res {
            Ok(a) => reply.entry(&TTL, &a, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn rename(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        newparent: INodeNo,
        newname: &OsStr,
        flags: RenameFlags,
        _owner: Option<fuser::Owner>,
        reply: ReplyEmpty,
    ) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        let _g = self.pool.ns.write();
        let run = || -> Result<(), Errno> {
            if flags.contains(RenameFlags::RENAME_EXCHANGE) {
                return Err(Errno::EINVAL);
            }
            let from = self.child(parent, name)?;
            let to = self.child(newparent, newname)?;
            if from == to {
                return Ok(());
            }
            if to.starts_with(&from) {
                return Err(Errno::EINVAL); // moving a directory into itself
            }
            let srcs = self.pool.locate_all(&from);
            if srcs.is_empty() {
                return Err(Errno::ENOENT);
            }
            let src_is_dir = srcs[0].1.is_dir();
            let dsts = self.pool.locate_all(&to);
            if let Some((_, tm)) = dsts.first() {
                if flags.contains(RenameFlags::RENAME_NOREPLACE) {
                    return Err(Errno::EEXIST);
                }
                if src_is_dir && !tm.is_dir() {
                    return Err(Errno::ENOTDIR);
                }
                if !src_is_dir && tm.is_dir() {
                    return Err(Errno::EISDIR);
                }
                if tm.is_dir() && !self.pool.list_dir(&to).map_err(errno)?.is_empty() {
                    return Err(Errno::ENOTEMPTY);
                }
            }
            let src_branches: Vec<usize> = srcs.iter().map(|(b, _)| *b).collect();
            // Remove destination copies on branches the source is not on (same-branch ones are
            // replaced atomically by rename).
            for (b, m) in &dsts {
                if !src_branches.contains(b) {
                    let dir = self.pool.fd(*b);
                    if m.is_dir() {
                        sys::rmdir(dir, &to)
                    } else {
                        sys::unlink(dir, &to)
                    }
                    .map_err(errno)?;
                }
            }
            for b in &src_branches {
                self.pool.ensure_parent(*b, &to).map_err(errno)?;
                let dir = self.pool.fd(*b);
                sys::rename(dir, &from, dir, &to, 0).map_err(errno)?;
            }
            self.logged(Op::Rename {
                from: from.as_path().into(),
                to: to.as_path().into(),
            });
            self.pool.inodes.lock().rename(&from, &to, src_is_dir);
            self.pool.heat.lock().rename(&from, &to, src_is_dir);
            self.pool.rename_open(&from, &to, src_is_dir);
            for h in self.handles.lock().values_mut() {
                if if src_is_dir {
                    h.rel.starts_with(&from)
                } else {
                    h.rel == from
                } {
                    let suffix = h.rel.strip_prefix(&from).unwrap().to_path_buf();
                    h.rel = if suffix.as_os_str().is_empty() {
                        to.clone()
                    } else {
                        to.join(suffix)
                    };
                }
            }
            Ok(())
        };
        let res = run();
        drop(_g);
        self.settle();
        match res {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn link(
        &self,
        _req: &Request,
        ino: INodeNo,
        newparent: INodeNo,
        newname: &OsStr,
        reply: ReplyEntry,
    ) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        let _g = self.pool.ns.write();
        let run = || -> Result<FileAttr, Errno> {
            let rel = self.rel(ino)?;
            let to = self.child(newparent, newname)?;
            if self.pool.locate(&to).is_some() {
                return Err(Errno::EEXIST);
            }
            let (b, _) = self.pool.locate(&rel).ok_or(Errno::ENOENT)?;
            self.pool.ensure_parent(b, &to).map_err(errno)?;
            let dir = self.pool.fd(b);
            sys::link(dir, &rel, &to).map_err(errno)?;
            // The new name is the same inode, not a new one.
            let m = sys::lstat(dir, &to).map_err(errno)?;
            self.logged(Op::Link {
                from: rel.as_path().into(),
                to: to.as_path().into(),
            });
            self.pool.inodes.lock().link(ino.0, &to, &m);
            Ok(attr(ino.0, &m))
        };
        let res = run();
        drop(_g);
        self.settle();
        match res {
            Ok(a) => reply.entry(&TTL, &a, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn open(
        &self,
        _req: &Request,
        ino: INodeNo,
        flags: OpenFlags,
        _kill_suid_gid: bool,
        reply: ReplyOpen,
    ) {
        if flags.0 & libc::O_ACCMODE != libc::O_RDONLY && !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        let _g = self.pool.ns.read();
        let prep = || -> Result<(PathBuf, usize), Errno> {
            let rel = self.rel(ino)?;
            let (b, m) = self.pool.locate(&rel).ok_or(Errno::ENOENT)?;
            if m.is_dir() {
                return Err(Errno::EISDIR);
            }
            Ok((rel, b))
        };
        match prep() {
            Ok((rel, b)) => self.finish_open(ino.0, rel, b, flags.0, None, OpenReply::Open(reply)),
            Err(e) => reply.error(e),
        }
    }

    fn read(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        size: u32,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyData,
    ) {
        // Take the fd out of the table and drop the lock before the I/O, so a slow branch
        // does not stall every other handle in the pool.
        let (file, direct) = {
            let handles = self.handles.lock();
            let Some(h) = handles.get(&fh.0) else {
                return reply.error(Errno::EBADF);
            };
            (h.file.clone(), h.direct)
        };
        let need = size as usize;
        if direct {
            // One aligned pread; the kernel already split the request into aligned chunks.
            READ_BUF_DIRECT.with(|cell| {
                let mut slot = cell.borrow_mut();
                if slot.as_ref().is_none_or(|b| b.as_slice().len() < need) {
                    *slot = Some(AlignedBuf::zeroed(need));
                }
                let buf = slot.as_mut().expect("buffer set above");
                match file.read_at(&mut buf.as_mut()[..need], offset) {
                    Ok(n) => reply.data(&buf.as_slice()[..n]),
                    Err(e) => reply.error(errno(e)),
                }
            });
            return;
        }
        READ_BUF.with(|cell| {
            let mut scratch = cell.borrow_mut();
            if scratch.len() < need {
                scratch.resize(need, 0);
            }
            let buf = &mut scratch[..need];
            let mut got = 0;
            while got < buf.len() {
                match file.read_at(&mut buf[got..], offset + got as u64) {
                    Ok(0) => break,
                    Ok(n) => got += n,
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) => return reply.error(errno(e)),
                }
            }
            reply.data(&buf[..got]);
        });
    }

    fn write(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        data: &[u8],
        _write_flags: WriteFlags,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyWrite,
    ) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        // The write runs without the table lock (bug #71); it lands before the op is logged
        // (bug #72), because an early-shipped range makes replicas read the primary's bytes.
        let (file, direct) = {
            let handles = self.handles.lock();
            let Some(h) = handles.get(&fh.0) else {
                return reply.error(Errno::EBADF);
            };
            (h.file.clone(), h.direct)
        };
        let written = if direct {
            let mut buf = AlignedBuf::zeroed(data.len());
            buf.as_mut()[..data.len()].copy_from_slice(data);
            file.write_all_at(&buf.as_slice()[..data.len()], offset)
        } else {
            file.write_all_at(data, offset)
        };
        if let Err(e) = written {
            return reply.error(errno(e));
        }
        if self.pool.log.is_some() {
            let mut handles = self.handles.lock();
            if let Some(h) = handles.get_mut(&fh.0) {
                add_range(&mut h.dirty, &mut h.dirty_bytes, offset, data.len() as u64);
                // Ship big backlogs early (no wait), so fsync only waits for the tail.
                if h.dirty_bytes > EARLY_SHIP_BYTES
                    && self.pool.is_primary()
                    && !self.pool.sync_peers().is_empty()
                {
                    let size = h
                        .file
                        .metadata()
                        .map(|m| m.len())
                        .unwrap_or(0)
                        .max(offset + data.len() as u64);
                    let ranges = std::mem::take(&mut h.dirty);
                    h.dirty_bytes = 0;
                    h.shipped = Some(size);
                    self.pool.log_op(Op::Write {
                        path: h.rel.as_path().into(),
                        size,
                        ranges,
                    });
                }
            }
        }
        reply.written(data.len() as u32);
    }

    fn flush(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _lock_owner: LockOwner,
        reply: ReplyEmpty,
    ) {
        let seq = self.ship(fh.0);
        self.pool.sync_wait(seq, false);
        reply.ok();
    }

    fn release(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        _flush: bool,
        reply: ReplyEmpty,
    ) {
        // Take the handle out first: the sync wait below must not hold the handles lock.
        let taken = self.handles.lock().remove(&fh.0);
        if let Some(h) = taken {
            if h.write && self.pool.log.is_some() {
                let now = h
                    .file
                    .metadata()
                    .map(|m| (m.len(), m.mtime(), m.mtime_nsec()))
                    .unwrap_or_default();
                // Sync pools shipped the ranges at flush; a new or truncated file still needs
                // its whole content (size, empty files) on the replica.
                let sync = !self.pool.sync_peers().is_empty();
                // Sync pools shipped written ranges at flush; the whole file is needed only for a
                // new file nothing was shipped for (empty) or a size change ranges do not cover.
                let sync_needs_file = match h.shipped {
                    None => h.created || now.0 != h.at_open.0,
                    Some(size) => size != now.0,
                };
                if (!sync && (h.created || now != h.at_open)) || (sync && sync_needs_file) {
                    let seq = self.pool.log_op(Op::File {
                        path: h.rel.as_path().into(),
                    });
                    if sync {
                        self.pool.sync_wait(seq, false);
                    }
                }
            }
            self.pool.closed(&h.rel);
        }
        reply.ok();
    }

    fn fsync(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        datasync: bool,
        reply: ReplyEmpty,
    ) {
        if self.pool.is_fenced() {
            // This node lost its lease: nothing written now will reach the other copies.
            return reply.error(Errno::EIO);
        }
        let (r, logged) = {
            let handles = self.handles.lock();
            match handles.get(&fh.0) {
                Some(h) => (h.file.try_clone(), h.write.then(|| h.rel.clone())),
                None => return reply.error(Errno::EBADF),
            }
        };
        if let Some(rel) = logged {
            if self.pool.sync_peers().is_empty() {
                self.pool.log_op(Op::File {
                    path: rel.as_path().into(),
                });
            } else {
                self.ship(fh.0);
            }
        }
        // The replicas flush while this node does (D267: fsync returns once both have it).
        let durable = self.sync_point();
        let r = r.and_then(|f| {
            if datasync {
                f.sync_data()
            } else {
                f.sync_all()
            }
        });
        self.pool.sync_wait(durable, true);
        match r {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(errno(e)),
        }
    }

    fn opendir(&self, _req: &Request, ino: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
        let _g = self.pool.ns.read();
        let run = || -> Result<u64, Errno> {
            let rel = self.rel(ino)?;
            let list = self.pool.list_dir(&rel).map_err(errno)?;
            let mut inodes = self.pool.inodes.lock();
            let parent_ino = match rel.parent() {
                Some(p) => inodes.ino(p, None),
                None => crate::pool::ROOT_INO,
            };
            let mut entries = vec![
                (ino.0, FileType::Directory, OsString::from(".")),
                (parent_ino, FileType::Directory, OsString::from("..")),
            ];
            for (name, _b, m) in list {
                let child = osstr_join(&rel, &name);
                entries.push((inodes.ino(&child, Some(&m)), kind(&m), name));
            }
            drop(inodes);
            let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
            self.dirs.lock().insert(fh, entries);
            Ok(fh)
        };
        match run() {
            Ok(fh) => reply.opened(FileHandle(fh), FopenFlags::empty()),
            Err(e) => reply.error(e),
        }
    }

    fn readdir(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        mut reply: ReplyDirectory,
    ) {
        let dirs = self.dirs.lock();
        let Some(entries) = dirs.get(&fh.0) else {
            return reply.error(Errno::EBADF);
        };
        for (i, (ino, kind, name)) in entries.iter().enumerate().skip(offset as usize) {
            if reply.add(INodeNo(*ino), (i + 1) as u64, *kind, name) {
                break;
            }
        }
        reply.ok();
    }

    fn fsyncdir(
        &self,
        _req: &Request,
        ino: INodeNo,
        _fh: FileHandle,
        _datasync: bool,
        reply: ReplyEmpty,
    ) {
        if self.pool.is_fenced() {
            return reply.error(Errno::EIO);
        }
        let rel = match self.rel(ino) {
            Ok(r) => r,
            Err(e) => return reply.error(e),
        };
        let durable = self.sync_point();
        // A directory may exist on several branches: flush every copy.
        let targets = {
            let _g = self.pool.ns.read();
            self.pool.locate_all(&rel)
        };
        let mut r = Ok(());
        for (b, m) in targets {
            if m.is_dir()
                && let Err(e) = sys::fsync_dir(self.pool.fd(b), &rel)
            {
                r = Err(e);
            }
        }
        self.pool.sync_wait(durable, true);
        match r {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(errno(e)),
        }
    }

    fn releasedir(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _flags: OpenFlags,
        reply: ReplyEmpty,
    ) {
        self.dirs.lock().remove(&fh.0);
        reply.ok();
    }

    fn statfs(&self, _req: &Request, _ino: INodeNo, reply: ReplyStatfs) {
        const BS: u64 = 4096;
        let (mut total, mut free, mut files, mut ffree) = (0u64, 0u64, 0u64, 0u64);
        for (_, s) in self.pool.spaces() {
            total += s.total;
            free += s.free;
            files += s.files;
            ffree += s.files_free;
        }
        reply.statfs(
            total / BS,
            free / BS,
            free / BS,
            files,
            ffree,
            BS as u32,
            255,
            BS as u32,
        );
    }

    fn access(&self, _req: &Request, _ino: INodeNo, _mask: AccessFlags, reply: ReplyEmpty) {
        reply.ok(); // default_permissions: the kernel checks modes
    }

    fn create(
        &self,
        req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        umask: u32,
        flags: i32,
        _kill_suid_gid: bool,
        _owner: fuser::Owner,
        reply: ReplyCreate,
    ) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        let _g = self.pool.ns.write();
        let prep = || -> Result<(u64, PathBuf, usize, Option<File>, FileAttr), Errno> {
            let rel = self.child(parent, name)?;
            if let Some((b, m)) = self.pool.locate(&rel) {
                if flags & libc::O_EXCL != 0 {
                    return Err(Errno::EEXIST);
                }
                let ino = self.pool.inodes.lock().lookup(&rel, Some(&m));
                let mut a = attr(ino, &m);
                if flags & libc::O_TRUNC != 0 {
                    a.size = 0;
                }
                return Ok((ino, rel, b, None, a));
            }
            let b = self.pool.place().map_err(errno)?;
            self.pool.ensure_parent(b, &rel).map_err(errno)?;
            let dir = self.pool.fd(b);
            let file = sys::open(
                dir,
                &rel,
                libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
                mode & !umask & 0o7777,
            )
            .map_err(errno)?;
            let gid = self.new_gid(req, rel.parent().unwrap_or(Path::new("")));
            if let Err(e) = sys::chown(dir, &rel, caller_uid(req), gid) {
                let _ = sys::unlink(dir, &rel);
                return Err(errno(e));
            }
            let m = file.metadata().map_err(errno)?;
            let ino = self.pool.inodes.lock().lookup(&rel, Some(&m));
            Ok((ino, rel, b, Some(file), attr(ino, &m)))
        };
        match prep() {
            Ok((ino, rel, b, created, a)) => {
                self.finish_open(ino, rel, b, flags, created, OpenReply::Create(reply, a))
            }
            Err(e) => reply.error(e),
        }
    }

    fn setxattr(
        &self,
        _req: &Request,
        ino: INodeNo,
        name: &OsStr,
        value: &[u8],
        flags: i32,
        _position: u32,
        reply: ReplyEmpty,
    ) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        let _g = self.pool.ns.read();
        let run = || -> Result<(), Errno> {
            let rel = self.rel(ino)?;
            let all = self.pool.locate_all(&rel);
            if all.is_empty() {
                return Err(Errno::ENOENT);
            }
            for (b, _) in all {
                sys::setxattr(self.pool.fd(b), &rel, name, value, flags).map_err(errno)?;
            }
            self.logged(Op::Xattr {
                path: rel.as_path().into(),
                name: name.as_bytes().to_vec(),
                value: Some(value.to_vec()),
            });
            Ok(())
        };
        let res = run();
        drop(_g);
        self.settle();
        match res {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn getxattr(&self, _req: &Request, ino: INodeNo, name: &OsStr, size: u32, reply: ReplyXattr) {
        let run = || -> Result<Vec<u8>, Errno> {
            let rel = self.rel(ino)?;
            let (b, _) = self.pool.locate(&rel).ok_or(Errno::ENOENT)?;
            let dir = self.pool.fd(b);
            sys::read_xattr(|buf| sys::getxattr(dir, &rel, name, buf)).map_err(errno)
        };
        reply_xattr(run(), size, reply);
    }

    fn listxattr(&self, _req: &Request, ino: INodeNo, size: u32, reply: ReplyXattr) {
        let run = || -> Result<Vec<u8>, Errno> {
            let rel = self.rel(ino)?;
            let (b, _) = self.pool.locate(&rel).ok_or(Errno::ENOENT)?;
            let dir = self.pool.fd(b);
            sys::read_xattr(|buf| sys::listxattr(dir, &rel, buf)).map_err(errno)
        };
        reply_xattr(run(), size, reply);
    }

    fn removexattr(&self, _req: &Request, ino: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        let _g = self.pool.ns.read();
        let run = || -> Result<(), Errno> {
            let rel = self.rel(ino)?;
            let all = self.pool.locate_all(&rel);
            if all.is_empty() {
                return Err(Errno::ENOENT);
            }
            let mut removed = false;
            let mut last = Errno::ENODATA;
            for (b, _) in all {
                match sys::removexattr(self.pool.fd(b), &rel, name) {
                    Ok(()) => removed = true,
                    Err(e) => last = errno(e),
                }
            }
            if removed {
                self.logged(Op::Xattr {
                    path: rel.as_path().into(),
                    name: name.as_bytes().to_vec(),
                    value: None,
                });
                Ok(())
            } else {
                Err(last)
            }
        };
        let res = run();
        drop(_g);
        self.settle();
        match res {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn ioctl(
        &self,
        _req: &Request,
        _ino: INodeNo,
        _fh: FileHandle,
        _flags: fuser::IoctlFlags,
        _cmd: u32,
        _in_data: &[u8],
        _out_size: u32,
        reply: ReplyIoctl,
    ) {
        // No ioctls are forwarded; ENOTTY is what isatty() and friends expect from a plain file.
        reply.error(Errno::ENOTTY);
    }

    fn statx(
        &self,
        _req: &Request,
        _ino: INodeNo,
        _fh: Option<FileHandle>,
        _flags: u32,
        _mask: StatxMask,
        reply: ReplyStatx,
    ) {
        // ENOSYS makes the kernel fall back to getattr for good.
        reply.error(Errno::ENOSYS);
    }

    fn fallocate(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        length: u64,
        mode: i32,
        reply: ReplyEmpty,
    ) {
        if !self.pool.writable() {
            return reply.error(Errno::EROFS);
        }
        use std::os::fd::AsRawFd;
        let handles = self.handles.lock();
        let Some(h) = handles.get(&fh.0) else {
            return reply.error(Errno::EBADF);
        };
        if unsafe { libc::fallocate(h.file.as_raw_fd(), mode, offset as i64, length as i64) } != 0 {
            return reply.error(errno(io::Error::last_os_error()));
        }
        reply.ok();
    }
}

#[cfg(test)]
mod tests {
    use super::add_range;

    fn total(v: &[(u64, u64)]) -> u64 {
        v.iter().map(|r| r.1).sum()
    }

    #[test]
    fn dirty_ranges_merge_stay_sorted_and_count_bytes() {
        let (mut v, mut bytes) = (Vec::new(), 0u64);
        let ops = [
            (100, 10),
            (0, 10),
            (50, 10),
            (10, 40),
            (200, 0),
            (300, 5),
            (45, 80),
        ];
        for (off, len) in ops {
            add_range(&mut v, &mut bytes, off, len);
            assert_eq!(bytes, total(&v), "counter drifted after ({off}, {len})");
            assert!(v.windows(2).all(|w| w[0] < w[1]), "not sorted: {v:?}");
        }
        assert_eq!(v, vec![(0, 125), (300, 5)]);
        assert_eq!(bytes, 130);
    }
}
