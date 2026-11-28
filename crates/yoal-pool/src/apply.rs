//! Replica side of the change log (docs/POOLFS.md §4.1): apply ops to this node's branches.
//!
//! Every op is idempotent and converging: applying it twice, or after a resync, ends in the same
//! state, so a replica can replay from its last acknowledged sequence without bookkeeping.

use std::collections::HashSet;
use std::ffi::OsStr;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

use crate::changelog::{Attr, Op};
use crate::pool::{Pool, TMP_PREFIX, now_secs, osstr_join};
use crate::repl::{Fetcher, Inline};
use crate::sys;

fn ignore_enoent(r: io::Result<()>) -> io::Result<()> {
    match r {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        r => r,
    }
}

fn set_attr(pool: &Pool, b: usize, rel: &Path, a: &Attr, symlink: bool) -> io::Result<()> {
    let dir = pool.fd(b);
    sys::chown(dir, rel, a.uid, a.gid)?;
    if !symlink {
        sys::chmod(dir, rel, a.mode)?;
    }
    sys::utimens(
        dir,
        rel,
        &[
            sys::timespec(a.atime.0, a.atime.1),
            sys::timespec(a.mtime.0, a.mtime.1),
        ],
    )
}

/// Remove whatever is at `rel` on every branch (files, links, or whole directory trees).
fn remove_all(pool: &Pool, rel: &Path) -> io::Result<()> {
    for (b, m) in pool.locate_all(rel) {
        if m.is_dir() {
            remove_tree(pool.fd(b), rel)?;
        } else {
            ignore_enoent(sys::unlink(pool.fd(b), rel))?;
        }
    }
    Ok(())
}

fn remove_tree(dir: std::os::fd::RawFd, rel: &Path) -> io::Result<()> {
    for (name, m) in sys::read_dir(dir, rel)? {
        let child = rel.join(&name);
        if m.is_dir() {
            remove_tree(dir, &child)?;
        } else {
            ignore_enoent(sys::unlink(dir, &child))?;
        }
    }
    ignore_enoent(sys::rmdir(dir, rel))
}

/// What this replica changed since it last flushed, as pool paths (resolved to branches at flush
/// time, so a move or rename in between does not matter). Few changes are flushed one by one;
/// many, or a prune, flush whole filesystems.
#[derive(Debug, Default)]
pub struct Unsynced {
    /// Entries whose content or attributes changed.
    entries: HashSet<PathBuf>,
    /// Files only written in place (`Write` ranges): their data, no directory.
    data: HashSet<PathBuf>,
    /// Directories whose listing changed.
    dirs: HashSet<PathBuf>,
    /// Flush every branch's filesystem instead.
    all: bool,
}

/// Above this many paths a flush uses `syncfs` (one call per filesystem) instead of an fsync each.
const FLUSH_ONE_BY_ONE: usize = 128;

impl Unsynced {
    fn entry(&mut self, rel: &Path) {
        self.entries.insert(rel.to_path_buf());
        self.parents(rel);
    }
    /// Every directory above `rel`: a parent chain may have just been created.
    fn parents(&mut self, rel: &Path) {
        let mut p = rel.parent();
        while let Some(d) = p {
            if !self.dirs.insert(d.to_path_buf()) {
                break;
            }
            p = d.parent();
        }
    }
    fn renamed(&mut self, from: &Path, to: &Path) {
        for set in [&mut self.entries, &mut self.data, &mut self.dirs] {
            let moved: Vec<PathBuf> = set
                .iter()
                .filter(|p| p.starts_with(from))
                .cloned()
                .collect();
            for p in moved {
                set.remove(&p);
                set.insert(to.join(p.strip_prefix(from).unwrap()));
            }
        }
    }
    fn note(&mut self, op: &Op) {
        match op {
            Op::Mkdir { path, .. }
            | Op::Symlink { path, .. }
            | Op::Mknod { path, .. }
            | Op::File { path }
            | Op::Write { path, .. }
            | Op::Attr { path, .. }
            | Op::Xattr { path, .. } => self.entry(&path.0),
            Op::Link { to, .. } => self.entry(&to.0),
            Op::Unlink { path } | Op::Rmdir { path } => self.parents(&path.0),
            Op::Rename { from, to } => {
                self.parents(&from.0);
                self.renamed(&from.0, &to.0);
                self.entry(&to.0);
            }
            Op::Sync => {}
        }
    }

    /// Make everything noted durable, and forget it.
    pub fn flush(&mut self, pool: &Pool) -> Result<()> {
        if self.all || self.entries.len() + self.data.len() + self.dirs.len() > FLUSH_ONE_BY_ONE {
            let mut done = HashSet::new();
            for b in &pool.branches {
                use std::os::unix::fs::MetadataExt;
                let dev = sys::lstat(b.fd(), Path::new(""))
                    .map(|m| m.dev())
                    .unwrap_or(0);
                if done.insert(dev) {
                    sys::syncfs(b.fd()).with_context(|| format!("flushing branch {}", b.name))?;
                }
            }
        } else {
            let gone = |e: &io::Error| {
                matches!(
                    e.raw_os_error(),
                    Some(libc::ENOENT) | Some(libc::ELOOP) | Some(libc::ENOTDIR)
                )
            };
            for rel in &self.entries {
                for (b, m) in pool.locate_all(rel) {
                    let r = if m.is_dir() {
                        sys::fsync_dir(pool.fd(b), rel)
                    } else if m.is_file() {
                        sys::open(pool.fd(b), rel, libc::O_RDONLY, 0).and_then(|f| f.sync_all())
                    } else {
                        Ok(()) // a symlink or device: its directory entry is what matters
                    };
                    match r {
                        Err(e) if !gone(&e) => {
                            return Err(e).with_context(|| format!("flushing {}", rel.display()));
                        }
                        _ => {}
                    }
                }
            }
            for rel in self.data.difference(&self.entries) {
                if let Some((b, _)) = pool.locate(rel).filter(|(_, m)| m.is_file()) {
                    match sys::open(pool.fd(b), rel, libc::O_RDONLY, 0).and_then(|f| f.sync_data())
                    {
                        Err(e) if !gone(&e) => {
                            return Err(e).with_context(|| format!("flushing {}", rel.display()));
                        }
                        _ => {}
                    }
                }
            }
            let mut dirs: Vec<&PathBuf> = self.dirs.iter().collect();
            // Deepest first: a new directory's entry in its parent is flushed after it.
            dirs.sort_by_key(|d| std::cmp::Reverse(d.components().count()));
            for rel in dirs {
                for (b, m) in pool.locate_all(rel) {
                    if !m.is_dir() {
                        continue;
                    }
                    match sys::fsync_dir(pool.fd(b), rel) {
                        Err(e) if !gone(&e) => {
                            return Err(e).with_context(|| format!("flushing {}/", rel.display()));
                        }
                        _ => {}
                    }
                }
            }
        }
        *self = Unsynced::default();
        Ok(())
    }
}

/// The paths an op leaves in place (for pruning after a resync).
pub fn paths(op: &Op) -> Vec<PathBuf> {
    match op {
        Op::Mkdir { path, .. }
        | Op::Symlink { path, .. }
        | Op::Mknod { path, .. }
        | Op::File { path }
        | Op::Write { path, .. }
        | Op::Attr { path, .. }
        | Op::Xattr { path, .. } => vec![path.0.clone()],
        Op::Link { to, .. } => vec![to.0.clone()],
        Op::Rename { to, .. } => vec![to.0.clone()],
        Op::Unlink { .. } | Op::Rmdir { .. } | Op::Sync => vec![],
    }
}

/// Apply one op. Holds the namespace lock while it changes the tree (not while it downloads).
/// Nothing is flushed here: the follower flushes every branch at a `Sync` op and at least once a
/// second, and only then records the sequence as durable (§4.5). `inline`: a small file's
/// content that came with the op. `trust`: a copy with the primary's size and mtime is current
/// (false while replaying after a machine restart, when it may have lost its data).
pub fn apply(
    pool: &Pool,
    op: &Op,
    fetch: &mut Fetcher,
    inline: Option<Inline>,
    trust: bool,
    unsynced: &mut Unsynced,
) -> Result<()> {
    match op {
        // In place into a copy this node has: only its data needs flushing.
        Op::Write { path, .. }
            if inline.is_none() && pool.locate(&path.0).is_some_and(|(_, m)| m.is_file()) =>
        {
            unsynced.data.insert(path.0.clone());
        }
        _ => unsynced.note(op),
    }
    apply_op(pool, op, fetch, inline, trust)
}

fn apply_op(
    pool: &Pool,
    op: &Op,
    fetch: &mut Fetcher,
    inline: Option<Inline>,
    trust: bool,
) -> Result<()> {
    match op {
        Op::File { path } => return apply_file(pool, &path.0, fetch, inline, trust),
        // The whole (small) file came inline: that covers any ranges.
        Op::Write { path, .. } if inline.is_some() => {
            return apply_file(pool, &path.0, fetch, inline, trust);
        }
        Op::Write { path, size, ranges } => {
            return apply_write(pool, &path.0, *size, ranges, fetch, trust);
        }
        Op::Sync => return Ok(()),
        _ => {}
    }
    let _g = pool.ns.write();
    match op {
        Op::Mkdir { path, attr } => {
            let rel = &path.0;
            match pool.locate_all(rel).first() {
                Some((_, m)) if m.is_dir() => {}
                Some(_) => {
                    remove_all(pool, rel)?;
                    mkdir(pool, rel, attr)?;
                }
                None => mkdir(pool, rel, attr)?,
            }
            for (b, _) in pool.locate_all(rel) {
                set_attr(pool, b, rel, attr, false)?;
            }
        }
        Op::Symlink { path, target, attr } => {
            let rel = &path.0;
            if let Some((b, m)) = pool.locate(rel)
                && m.file_type().is_symlink()
                && sys::readlink(pool.fd(b), rel).ok().as_deref() == Some(target.0.as_path())
            {
                set_attr(pool, b, rel, attr, true)?;
                return Ok(());
            }
            remove_all(pool, rel)?;
            let b = place_with_parent(pool, rel)?;
            sys::symlink(&target.0, pool.fd(b), rel)?;
            set_attr(pool, b, rel, attr, true)?;
        }
        Op::Mknod {
            path,
            mode,
            rdev,
            attr,
        } => {
            let rel = &path.0;
            remove_all(pool, rel)?;
            let b = place_with_parent(pool, rel)?;
            sys::mknod(pool.fd(b), rel, *mode, *rdev)?;
            set_attr(pool, b, rel, attr, false)?;
        }
        Op::Link { from, to } => {
            let (src, dst) = (&from.0, &to.0);
            let (b, _) = pool
                .locate(src)
                .with_context(|| format!("link source {} missing", src.display()))?;
            if let (Ok(a), Ok(c)) = (sys::lstat(pool.fd(b), src), sys::lstat(pool.fd(b), dst)) {
                use std::os::unix::fs::MetadataExt;
                if a.ino() == c.ino() {
                    return Ok(()); // already linked
                }
            }
            remove_all(pool, dst)?;
            pool.ensure_parent(b, dst)?;
            sys::link(pool.fd(b), src, dst)?;
        }
        Op::Unlink { path } => {
            for (b, m) in pool.locate_all(&path.0) {
                if !m.is_dir() {
                    ignore_enoent(sys::unlink(pool.fd(b), &path.0))?;
                }
            }
        }
        Op::Rmdir { path } => {
            // The primary only removes empty directories; anything still here diverged.
            for (b, m) in pool.locate_all(&path.0) {
                if m.is_dir() {
                    remove_tree(pool.fd(b), &path.0)?;
                }
            }
        }
        Op::Rename { from, to } => {
            let (src, dst) = (&from.0, &to.0);
            let srcs = pool.locate_all(src);
            if srcs.is_empty() {
                // Already renamed (a replay), or the source never arrived: nothing to move.
                return Ok(());
            }
            let src_branches: Vec<usize> = srcs.iter().map(|(b, _)| *b).collect();
            for (b, m) in pool.locate_all(dst) {
                if !src_branches.contains(&b) {
                    if m.is_dir() {
                        remove_tree(pool.fd(b), dst)?;
                    } else {
                        ignore_enoent(sys::unlink(pool.fd(b), dst))?;
                    }
                }
            }
            for b in src_branches {
                pool.ensure_parent(b, dst)?;
                let dir = pool.fd(b);
                if let Err(e) = sys::rename(dir, src, dir, dst, 0) {
                    // A non-empty directory in the way: the primary's rename replaced an empty
                    // one; ours still has leftovers. Clear and retry.
                    if e.raw_os_error() == Some(libc::ENOTEMPTY)
                        || e.raw_os_error() == Some(libc::EEXIST)
                    {
                        remove_tree(dir, dst)?;
                        sys::rename(dir, src, dir, dst, 0)?;
                    } else {
                        return Err(e.into());
                    }
                }
            }
        }
        Op::Attr { path, attr } => {
            for (b, m) in pool.locate_all(&path.0) {
                set_attr(pool, b, &path.0, attr, m.file_type().is_symlink())?;
            }
        }
        Op::Xattr { path, name, value } => {
            let name = OsStr::from_bytes(name);
            for (b, _) in pool.locate_all(&path.0) {
                match value {
                    Some(v) => sys::setxattr(pool.fd(b), &path.0, name, v, 0)?,
                    None => match sys::removexattr(pool.fd(b), &path.0, name) {
                        Err(e) if e.raw_os_error() == Some(libc::ENODATA) => {}
                        r => r?,
                    },
                }
            }
        }
        Op::File { .. } | Op::Write { .. } | Op::Sync => unreachable!(),
    }
    Ok(())
}

fn mkdir(pool: &Pool, rel: &Path, attr: &Attr) -> Result<()> {
    let b = place_with_parent(pool, rel)?;
    match sys::mkdir(pool.fd(b), rel, attr.mode & 0o777) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        r => Ok(r?),
    }
}

/// The branch for a new entry, with its parent chain present.
fn place_with_parent(pool: &Pool, rel: &Path) -> Result<usize> {
    // Keep a new entry next to its siblings when the parent exists on one branch only.
    let b = pool.place()?;
    pool.ensure_parent(b, rel)?;
    Ok(b)
}

/// Fetch the primary's current content into a temp file next to where the file will live, then
/// swap it in under the namespace lock. A copy with the same size and mtime is kept as it is.
fn apply_file(
    pool: &Pool,
    rel: &Path,
    fetch: &mut Fetcher,
    inline: Option<Inline>,
    trust: bool,
) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let (b, have) = {
        let _g = pool.ns.write();
        let (b, have) = match pool.locate(rel) {
            Some((b, m)) if m.is_file() => {
                (b, trust.then_some((m.len(), (m.mtime(), m.mtime_nsec()))))
            }
            Some(_) => {
                remove_all(pool, rel)?;
                (pool.place()?, None)
            }
            None => (pool.place()?, None),
        };
        pool.ensure_parent(b, rel)?;
        (b, have)
    };
    let dir = pool.fd(b);
    let parent = rel.parent().unwrap_or(Path::new("")).to_path_buf();
    let tmp = parent.join(format!(
        "{TMP_PREFIX}repl-{}-{}",
        std::process::id(),
        now_secs()
    ));
    let mut create = || {
        sys::open(
            dir,
            &tmp,
            libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC,
            0o600,
        )
    };
    if let Some(inl) = inline {
        // The content came with the op: no fetch round trip.
        let same = have == Some((inl.data.len() as u64, inl.attr.mtime));
        let got = crate::repl::Fetched {
            attr: inl.attr,
            xattrs: inl.xattrs,
        };
        if same {
            let _g = pool.ns.write();
            set_attr(pool, b, rel, &got.attr, false)?;
            return Ok(());
        }
        let written = create().and_then(|mut f| {
            use std::io::Write;
            f.write_all(&inl.data)
        });
        if let Err(e) = written {
            let _ = sys::unlink(dir, &tmp);
            return Err(e.into());
        }
        return swap_in(pool, b, rel, &tmp, &got);
    }
    let got = match fetch.fetch(rel, have, &mut create) {
        Ok(g) => g,
        Err(e) => {
            let _ = sys::unlink(dir, &tmp);
            return Err(e);
        }
    };
    let Some((got, file)) = got else {
        let _ = sys::unlink(dir, &tmp);
        return Ok(()); // gone on the primary; its unlink op follows
    };
    let Some(f) = file else {
        // Unchanged content: bring the attributes in line and stop.
        let _g = pool.ns.write();
        set_attr(pool, b, rel, &got.attr, false)?;
        return Ok(());
    };
    drop(f);
    swap_in(pool, b, rel, &tmp, &got)
}

/// Give the downloaded temp file its attributes and rename it over `rel` on branch `b`.
fn swap_in(
    pool: &Pool,
    b: usize,
    rel: &Path,
    tmp: &Path,
    got: &crate::repl::Fetched,
) -> Result<()> {
    let dir = pool.fd(b);
    let r = (|| -> Result<()> {
        for (name, v) in &got.xattrs {
            let _ = sys::setxattr(dir, tmp, OsStr::from_bytes(name), v, 0);
        }
        set_attr(pool, b, tmp, &got.attr, false)?;
        let _g = pool.ns.write();
        sys::rename(dir, tmp, dir, rel, 0)?;
        // A copy on another branch (left by a move or an old placement) would shadow or
        // duplicate it.
        for (ob, m) in pool.locate_all(rel) {
            if ob != b && !m.is_dir() {
                ignore_enoent(sys::unlink(pool.fd(ob), rel))?;
            }
        }
        Ok(())
    })();
    if r.is_err() {
        let _ = sys::unlink(dir, tmp);
    }
    r
}

/// Write the fetched ranges into this node's copy in place, set the size, fsync (D267). A file we
/// do not have yet is fetched whole instead.
fn apply_write(
    pool: &Pool,
    rel: &Path,
    size: u64,
    ranges: &[(u64, u64)],
    fetch: &mut Fetcher,
    trust: bool,
) -> Result<()> {
    let target = {
        let _g = pool.ns.read();
        pool.locate(rel)
            .filter(|(_, m)| m.is_file())
            .map(|(b, _)| b)
    };
    let Some(b) = target else {
        return apply_file(pool, rel, fetch, None, trust);
    };
    let f = sys::open(pool.fd(b), rel, libc::O_RDWR, 0)?;
    match fetch.fetch_ranges(rel, ranges, &f)? {
        None => Ok(()), // gone on the primary; its unlink follows
        Some(now) => {
            // The primary's size now wins over `size` (the size when the op was logged): the
            // ranges were read as they are now too.
            let _ = size;
            f.set_len(now)?;
            Ok(())
        }
    }
}

/// After a full resync: delete everything the primary did not mention.
pub fn prune(pool: &Pool, keep: &HashSet<PathBuf>, unsynced: &mut Unsynced) -> Result<()> {
    unsynced.all = true;
    let _g = pool.ns.write();
    prune_dir(pool, Path::new(""), keep)
}

fn prune_dir(pool: &Pool, rel: &Path, keep: &HashSet<PathBuf>) -> Result<()> {
    for (name, _b, m) in pool.list_dir(rel).unwrap_or_default() {
        let child = osstr_join(rel, &name);
        if !keep.contains(&child) {
            remove_all(pool, &child)?;
        } else if m.is_dir() {
            prune_dir(pool, &child, keep)?;
        }
    }
    Ok(())
}
