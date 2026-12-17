//! The pool: branch union, inode table, open-file tracking, and the crash-safe move (§3.2–3.5).

use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::RawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use log::{info, warn};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};

use crate::branch::{self, Branch, Candidate, Space};
use crate::changelog::{Log, Op};
use crate::config::{Config, Tier};
use crate::heat::{BranchState, FileInfo, Heat, Move};
use crate::sys;

pub const TMP_PREFIX: &str = ".yoal-pool-tmp-";
pub const ROOT_INO: u64 = 1;

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// inode number <-> pool path. Inodes belong to pool paths, so a move between branches keeps them.
/// Hard links share one inode: paths of a file with more than one link are tied together by the
/// backing (device, inode), which is stable because such files are never moved.
#[derive(Debug, Default)]
pub struct Inodes {
    /// The path an inode resolves to (for a hard-linked file, any one of its names).
    by_ino: HashMap<u64, PathBuf>,
    by_path: HashMap<PathBuf, u64>,
    /// Every name of an inode that has more than one.
    links: HashMap<u64, Vec<PathBuf>>,
    /// (backing dev, backing ino) of hard-linked files.
    by_backing: HashMap<(u64, u64), u64>,
    lookups: HashMap<u64, u64>,
    next: u64,
}

impl Inodes {
    fn new() -> Self {
        let mut t = Inodes {
            next: ROOT_INO + 1,
            ..Default::default()
        };
        t.by_ino.insert(ROOT_INO, PathBuf::new());
        t.by_path.insert(PathBuf::new(), ROOT_INO);
        t
    }
    pub fn path(&self, ino: u64) -> Option<PathBuf> {
        self.by_ino.get(&ino).cloned()
    }
    /// The inode for a path, allocating one, and count a kernel lookup reference.
    pub fn lookup(&mut self, rel: &Path, m: Option<&fs::Metadata>) -> u64 {
        let ino = self.ino(rel, m);
        if ino != ROOT_INO {
            *self.lookups.entry(ino).or_default() += 1;
        }
        ino
    }
    /// The inode for a path without counting a reference (readdir entries). Pass the backing
    /// metadata when known, so a hard link resolves to the inode its other names already have.
    pub fn ino(&mut self, rel: &Path, m: Option<&fs::Metadata>) -> u64 {
        if let Some(&i) = self.by_path.get(rel) {
            return i;
        }
        let linked = m
            .filter(|m| !m.is_dir() && m.nlink() > 1)
            .map(|m| (m.dev(), m.ino()));
        if let Some(key) = linked
            && let Some(&i) = self.by_backing.get(&key)
            && self.by_ino.contains_key(&i)
        {
            self.by_path.insert(rel.to_path_buf(), i);
            self.add_name(i, rel);
            return i;
        }
        let i = self.next;
        self.next += 1;
        self.by_ino.insert(i, rel.to_path_buf());
        self.by_path.insert(rel.to_path_buf(), i);
        if let Some(key) = linked {
            self.by_backing.insert(key, i);
        }
        i
    }
    /// A new hard link `rel` to inode `ino` (counts the kernel's reference to the new entry).
    pub fn link(&mut self, ino: u64, rel: &Path, m: &fs::Metadata) {
        self.by_path.insert(rel.to_path_buf(), ino);
        self.by_backing.insert((m.dev(), m.ino()), ino);
        self.add_name(ino, rel);
        *self.lookups.entry(ino).or_default() += 1;
    }
    /// A hard-linked file got a new backing (moved as a group off a draining branch).
    pub fn rebacked(&mut self, old: (u64, u64), new: (u64, u64)) {
        if let Some(i) = self.by_backing.remove(&old) {
            self.by_backing.insert(new, i);
        }
    }
    fn add_name(&mut self, ino: u64, rel: &Path) {
        let primary = self
            .by_ino
            .get(&ino)
            .cloned()
            .unwrap_or_else(|| rel.to_path_buf());
        let names = self.links.entry(ino).or_insert_with(|| vec![primary]);
        if !names.iter().any(|n| n == rel) {
            names.push(rel.to_path_buf());
        }
    }
    pub fn forget(&mut self, ino: u64, n: u64) {
        if ino == ROOT_INO {
            return;
        }
        let left = {
            let c = self.lookups.entry(ino).or_default();
            *c = c.saturating_sub(n);
            *c
        };
        if left == 0 {
            self.lookups.remove(&ino);
            self.drop_ino(ino);
        }
    }
    fn drop_ino(&mut self, ino: u64) {
        if let Some(p) = self.by_ino.remove(&ino)
            && self.by_path.get(&p) == Some(&ino)
        {
            self.by_path.remove(&p);
        }
        if let Some(names) = self.links.remove(&ino) {
            for n in names {
                if self.by_path.get(&n) == Some(&ino) {
                    self.by_path.remove(&n);
                }
            }
            self.by_backing.retain(|_, v| *v != ino);
        }
    }
    /// Re-point a path (and, for a directory, every path under it). File renames are O(1);
    /// only a directory rename scans the table.
    pub fn rename(&mut self, from: &Path, to: &Path, is_dir: bool) {
        if from == to {
            return;
        }
        self.unlink(to);
        if !is_dir {
            if let Some(i) = self.by_path.remove(from) {
                self.by_path.insert(to.to_path_buf(), i);
                if self.by_ino.get(&i).map(|p| p == from).unwrap_or(false) {
                    self.by_ino.insert(i, to.to_path_buf());
                }
                if let Some(names) = self.links.get_mut(&i) {
                    for n in names.iter_mut() {
                        if n == from {
                            *n = to.to_path_buf();
                        }
                    }
                }
            }
            return;
        }
        let moved: Vec<(PathBuf, u64)> = self
            .by_path
            .iter()
            .filter(|(p, _)| p.starts_with(from))
            .map(|(p, i)| (p.clone(), *i))
            .collect();
        let rebase = |p: &Path| {
            let suffix = p.strip_prefix(from).unwrap();
            if suffix.as_os_str().is_empty() {
                to.to_path_buf()
            } else {
                to.join(suffix)
            }
        };
        for (p, i) in moved {
            let np = rebase(&p);
            self.by_path.remove(&p);
            self.by_path.insert(np.clone(), i);
            if self.by_ino.get(&i).map(|q| q == &p).unwrap_or(false) {
                self.by_ino.insert(i, np);
            }
        }
        for names in self.links.values_mut() {
            for n in names.iter_mut() {
                if n.starts_with(from) {
                    *n = rebase(n);
                }
            }
        }
    }
    /// A name goes away. The inode stays while the kernel references it or it has other names.
    pub fn unlink(&mut self, rel: &Path) {
        let Some(i) = self.by_path.remove(rel) else {
            return;
        };
        if let Some(names) = self.links.get_mut(&i) {
            names.retain(|n| n != rel);
            if let Some(next) = names.first().cloned()
                && self.by_ino.get(&i).map(|p| p == rel).unwrap_or(false)
            {
                self.by_ino.insert(i, next);
            }
            if names.len() > 1 {
                return;
            }
            let last = names.first().cloned();
            self.links.remove(&i);
            self.by_backing.retain(|_, v| *v != i);
            if last.is_some() {
                return; // one name left: an ordinary inode again
            }
        }
        if !self.lookups.contains_key(&i) {
            self.by_ino.remove(&i);
        }
    }
    pub fn len(&self) -> usize {
        self.by_ino.len()
    }
}

#[cfg(test)]
mod inode_tests {
    use super::*;

    #[test]
    fn hard_links_share_an_inode_and_survive_unlinks() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a");
        fs::write(&a, b"x").unwrap();
        fs::hard_link(&a, dir.path().join("b")).unwrap();
        let m = fs::metadata(&a).unwrap();
        let mut t = Inodes::new();
        let ia = t.lookup(Path::new("a"), Some(&m));
        let ib = t.lookup(Path::new("b"), Some(&m));
        assert_eq!(ia, ib, "two names of one file share an inode");
        t.unlink(Path::new("a"));
        assert_eq!(
            t.path(ia),
            Some(PathBuf::from("b")),
            "the inode now resolves to its other name"
        );
        t.rename(Path::new("b"), Path::new("c"), false);
        assert_eq!(t.path(ia), Some(PathBuf::from("c")));
        let other = t.ino(Path::new("d"), None);
        assert_ne!(other, ia);
    }
}

#[derive(Debug, Default)]
struct OpenState {
    /// Open handles per pool path.
    count: HashMap<PathBuf, u32>,
    /// Bumped on every open; a move commits only if this did not change while it copied.
    epoch: HashMap<PathBuf, u64>,
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct MoverStats {
    pub promoted: u64,
    pub demoted: u64,
    pub aborted: u64,
    pub failed: u64,
    pub bytes: u64,
    /// Entries moved off draining branches.
    pub drained: u64,
    pub last_run: u64,
    pub last_error: Option<String>,
}

/// How far a draining branch is from empty (§3.4.1), as of the last drain pass.
#[derive(Debug, Default, Clone, Serialize)]
pub struct DrainState {
    /// Files, links, symlinks and device nodes still on the branch.
    pub remaining_entries: u64,
    pub remaining_bytes: u64,
    /// Directories that exist only on this branch (copied elsewhere before the branch is done).
    pub unmirrored_dirs: u64,
    /// Nothing left: the branch can be removed from the config.
    pub done: bool,
    /// Why some entries could not move yet (open files are retried; others need a person).
    pub blocked: Vec<String>,
    pub last_pass: u64,
}

/// A move in flight, written before copying and removed after committing (§3.5). Branches are
/// named, not numbered: a drained branch leaving the config shifts the indices.
#[derive(Debug, Serialize, Deserialize)]
struct Journal {
    rel: PathBuf,
    #[serde(default)]
    from: usize,
    #[serde(default)]
    to: usize,
    #[serde(default)]
    from_name: Option<String>,
    #[serde(default)]
    to_name: Option<String>,
    tmp: PathBuf,
    /// Extra names of a hard-linked file moved as a group.
    #[serde(default)]
    links: Vec<PathBuf>,
}

/// Node roles (docs/POOLFS.md §4.2).
pub const ROLE_SINGLE: u8 = 0;
pub const ROLE_PRIMARY: u8 = 1;
pub const ROLE_REPLICA: u8 = 2;
/// A primary that lost its lease: read-only until it rejoins as a replica.
pub const ROLE_FENCED: u8 = 3;

/// What a clustered node knows about replication, for `status`.
#[derive(Debug, Default, Clone, Serialize)]
pub struct ClusterState {
    pub epoch: u64,
    /// Replica: the primary it follows, and that primary's log.
    pub connected_to: Option<String>,
    pub log_id: u64,
    /// Replica: the last sequence applied and the primary's head when last heard.
    pub applied: u64,
    pub primary_head: u64,
    pub last_heard: u64,
    /// Primary: sync replicas currently treated as async after missing `sync_timeout`.
    pub degraded: Vec<String>,
    /// Replica: the last sequence flushed to disk (a restart resumes from here).
    pub durable: u64,
    /// Replica: whole-file ops answered inline in the stream / by a fetch, and branch flushes.
    pub inline_files: u64,
    pub fetched_files: u64,
    pub flushes: u64,
    /// Lease voters this node polled: when each last answered, and the last error.
    pub voters: std::collections::BTreeMap<String, VoterContact>,
    /// Replica: set while a full resync from the primary is under way (D477).
    pub resync: Option<crate::repl::ResyncProgress>,
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct VoterContact {
    /// Unix seconds of the last answer (0 = never).
    pub last_ok: u64,
    pub error: Option<String>,
}

pub struct Pool {
    pub cfg: Config,
    pub branches: Vec<Branch>,
    /// Branch indices in lookup order: fast tiers first, then config order.
    order: Vec<usize>,
    /// Namespace changes and move commits take this for writing.
    pub ns: RwLock<()>,
    pub inodes: Mutex<Inodes>,
    open: Mutex<OpenState>,
    pub heat: Mutex<Heat>,
    /// The `Heat::generation` last written to heat.json (None = never written here).
    heat_saved: Mutex<Option<u64>>,
    pub stats: Mutex<MoverStats>,
    /// Per draining branch name.
    pub drain: Mutex<HashMap<String, DrainState>>,
    move_seq: AtomicU64,
    pub role: AtomicU8,
    /// The change log, on a clustered node (appended to only while primary).
    pub log: Option<Arc<Log>>,
    pub cluster: Mutex<ClusterState>,
    /// This node's lease promise (clustered pools).
    pub voter: std::sync::OnceLock<Arc<crate::lease::Voter>>,
}

impl Pool {
    pub fn new(cfg: Config) -> Result<Pool> {
        let mut branches = Vec::new();
        for (idx, b) in cfg.branches.iter().enumerate() {
            let md = fs::metadata(&b.path)
                .with_context(|| format!("branch {}: {}", b.name, b.path.display()))?;
            if !md.is_dir() {
                bail!("branch {}: {} is not a directory", b.name, b.path.display());
            }
            let dir = crate::sys::Root::open(&b.path)
                .with_context(|| format!("branch {}: opening {}", b.name, b.path.display()))?;
            branches.push(Branch {
                idx,
                name: b.name.clone(),
                root: b.path.clone(),
                tier: b.tier,
                drain: b.drain,
                dir: std::sync::Arc::new(dir),
            });
        }
        let cfg_role = cfg.cluster.as_ref().map(|c| c.role);
        let mut order: Vec<usize> = (0..branches.len()).collect();
        order.sort_by_key(|&i| (branches[i].tier, i));
        fs::create_dir_all(cfg.state_dir.join("moves"))?;
        let heat_path = cfg.state_dir.join("heat.json");
        let heat = match fs::read(&heat_path) {
            Ok(b) => serde_json::from_slice(&b).unwrap_or_else(|e| {
                warn!("ignoring unreadable {}: {e}", heat_path.display());
                Heat::default()
            }),
            Err(_) => Heat::default(),
        };
        Ok(Pool {
            cfg,
            branches,
            order,
            ns: RwLock::new(()),
            inodes: Mutex::new(Inodes::new()),
            open: Mutex::new(OpenState::default()),
            heat: Mutex::new(heat),
            heat_saved: Mutex::new(None),
            stats: Mutex::new(MoverStats::default()),
            drain: Mutex::new(HashMap::new()),
            move_seq: AtomicU64::new(0),
            role: AtomicU8::new(match cfg_role {
                None => ROLE_SINGLE,
                // A configured primary still needs the lease before it takes writes.
                Some(crate::config::StartRole::Primary) => ROLE_FENCED,
                Some(crate::config::StartRole::Replica) => ROLE_REPLICA,
            }),
            log: cfg_role.map(|_| Arc::new(Log::new())),
            cluster: Mutex::new(ClusterState::default()),
            voter: std::sync::OnceLock::new(),
        })
    }

    pub fn is_fenced(&self) -> bool {
        self.role.load(Ordering::SeqCst) == ROLE_FENCED
    }
    pub fn is_primary(&self) -> bool {
        self.role.load(Ordering::SeqCst) == ROLE_PRIMARY
    }
    /// May this node change the pool? (A single node, or the primary.)
    pub fn writable(&self) -> bool {
        matches!(self.role.load(Ordering::SeqCst), ROLE_SINGLE | ROLE_PRIMARY)
    }
    /// Storage peers in sync mode (D262, D267).
    pub fn sync_peers(&self) -> Vec<String> {
        self.cfg
            .cluster
            .as_ref()
            .map(|c| {
                c.peers
                    .iter()
                    .filter(|p| {
                        p.role == crate::config::PeerRole::Storage
                            && p.mode == crate::config::ReplMode::Sync
                    })
                    .map(|p| p.node.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Wait until every sync replica that is not degraded has applied `seq` (with `durable`: has
    /// it on disk, which an `fsync` needs; a close or a namespace change needs it applied, as it
    /// would locally). One that misses `sync_timeout` is demoted to async (writers are never
    /// blocked on an unreachable replica); the lease loop promotes it back once caught up.
    pub fn sync_wait(&self, seq: Option<u64>, durable: bool) {
        let (Some(seq), Some(log), Some(c)) = (seq, self.log.as_ref(), self.cfg.cluster.as_ref())
        else {
            return;
        };
        let degraded = self.cluster.lock().degraded.clone();
        let want: Vec<String> = self
            .sync_peers()
            .into_iter()
            .filter(|n| !degraded.contains(n))
            .collect();
        if want.is_empty() {
            return;
        }
        let t = Instant::now();
        let missing = log.wait_acked(seq, &want, c.sync_timeout.0, durable);
        log::debug!(
            "sync wait for seq {seq}: {:?}, missing {missing:?}",
            t.elapsed()
        );
        if !missing.is_empty() {
            warn!(
                "cluster: sync replica(s) {missing:?} missed {:?}; treating them as async",
                c.sync_timeout.0
            );
            let mut st = self.cluster.lock();
            for m in missing {
                if !st.degraded.contains(&m) {
                    st.degraded.push(m);
                }
            }
        }
    }

    /// Record a change for replicas (a no-op on a single node). Returns its sequence number.
    pub fn log_op(&self, op: Op) -> Option<u64> {
        if !self.is_primary() {
            return None;
        }
        self.log.as_ref().map(|l| l.append(op))
    }

    /// The root descriptor of branch `b`, for the `sys` calls.
    pub fn fd(&self, b: usize) -> RawFd {
        self.branches[b].fd()
    }

    pub fn half_life(&self) -> f64 {
        self.cfg.tiering.promote_window.0.as_secs_f64()
    }

    // ---- lookups --------------------------------------------------------------------------

    /// The first branch (in tier order) that has `rel`, with its lstat metadata.
    pub fn locate(&self, rel: &Path) -> Option<(usize, fs::Metadata)> {
        self.order
            .iter()
            .find_map(|&i| sys::lstat(self.fd(i), rel).ok().map(|m| (i, m)))
    }

    pub fn locate_all(&self, rel: &Path) -> Vec<(usize, fs::Metadata)> {
        self.order
            .iter()
            .filter_map(|&i| sys::lstat(self.fd(i), rel).ok().map(|m| (i, m)))
            .collect()
    }

    /// Union listing of a directory: name -> (branch, metadata) of the entry that wins lookup.
    pub fn list_dir(
        &self,
        rel: &Path,
    ) -> io::Result<Vec<(std::ffi::OsString, usize, fs::Metadata)>> {
        let mut seen: HashMap<std::ffi::OsString, (usize, fs::Metadata)> = HashMap::new();
        let mut any = false;
        for &i in &self.order {
            // Names a faster branch already provides, and tmp files, are skipped before lstat.
            let Ok(entries) = sys::read_dir_where(self.fd(i), rel, |name| {
                name.as_bytes().starts_with(TMP_PREFIX.as_bytes())
                    || seen.contains_key(name)
            }) else {
                continue;
            };
            any = true;
            for (name, m) in entries {
                seen.insert(name, (i, m));
            }
        }
        if !any {
            return Err(io::Error::from_raw_os_error(libc::ENOENT));
        }
        let mut v: Vec<_> = seen.into_iter().map(|(n, (i, m))| (n, i, m)).collect();
        v.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(v)
    }

    pub fn spaces(&self) -> Vec<(usize, Space)> {
        self.branches
            .iter()
            .filter_map(|b| b.space().ok().map(|s| (b.idx, s)))
            .collect()
    }

    /// The branch a new entry at `rel` goes to (§3.2).
    pub fn place(&self) -> io::Result<usize> {
        let cands: Vec<Candidate> = self
            .spaces()
            .into_iter()
            .filter(|(idx, _)| !self.branches[*idx].drain)
            .map(|(idx, s)| Candidate {
                idx,
                tier: self.branches[idx].tier,
                free: s.free,
            })
            .collect();
        branch::choose(&cands, self.cfg.placement.min_free.0)
            .ok_or_else(|| io::Error::from_raw_os_error(libc::ENOSPC))
    }

    /// Make sure every directory above `rel` exists on branch `b`, copying owner, mode and times
    /// from the branch that already has it.
    pub fn ensure_parent(&self, b: usize, rel: &Path) -> io::Result<()> {
        let Some(parent) = rel.parent() else {
            return Ok(());
        };
        let mut cur = PathBuf::new();
        for comp in parent.components() {
            cur.push(comp);
            let dir = self.fd(b);
            if sys::lstat(dir, &cur).is_ok() {
                continue;
            }
            let src = self
                .locate_all(&cur)
                .into_iter()
                .find(|(_, m)| m.is_dir())
                .ok_or_else(|| io::Error::from_raw_os_error(libc::ENOENT))?;
            match sys::mkdir(dir, &cur, 0o700) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
            clone_meta(dir, &cur, &src.1)?;
        }
        Ok(())
    }

    // ---- open tracking --------------------------------------------------------------------

    pub fn opened(&self, rel: &Path) {
        let mut o = self.open.lock();
        *o.count.entry(rel.to_path_buf()).or_default() += 1;
        *o.epoch.entry(rel.to_path_buf()).or_default() += 1;
        drop(o);
        self.heat
            .lock()
            .record_open(rel, now_secs(), self.half_life());
    }

    pub fn closed(&self, rel: &Path) {
        let mut o = self.open.lock();
        if let Some(c) = o.count.get_mut(rel) {
            *c -= 1;
            if *c == 0 {
                o.count.remove(rel);
            }
        }
    }

    /// Keep open-tracking in step with a rename (the handle follows the file).
    pub fn rename_open(&self, from: &Path, to: &Path, is_dir: bool) {
        let mut o = self.open.lock();
        if !is_dir {
            if let Some(v) = o.count.remove(from) {
                o.count.insert(to.to_path_buf(), v);
            }
            let e = o.epoch.remove(from).unwrap_or(0) + 1;
            o.epoch.insert(to.to_path_buf(), e);
            return;
        }
        for map in [&mut o.count as &mut HashMap<PathBuf, _>] {
            let keys: Vec<PathBuf> = map
                .keys()
                .filter(|k| k.starts_with(from))
                .cloned()
                .collect();
            for k in keys {
                let v = map.remove(&k).unwrap();
                let suffix = k.strip_prefix(from).unwrap().to_path_buf();
                map.insert(
                    if suffix.as_os_str().is_empty() {
                        to.to_path_buf()
                    } else {
                        to.join(suffix)
                    },
                    v,
                );
            }
        }
        let keys: Vec<PathBuf> = o
            .epoch
            .keys()
            .filter(|k| k.starts_with(from))
            .cloned()
            .collect();
        for k in keys {
            let v = o.epoch.remove(&k).unwrap() + 1;
            let suffix = k.strip_prefix(from).unwrap().to_path_buf();
            o.epoch.insert(
                if suffix.as_os_str().is_empty() {
                    to.to_path_buf()
                } else {
                    to.join(suffix)
                },
                v,
            );
        }
    }

    fn is_open(&self, rel: &Path) -> bool {
        self.open.lock().count.contains_key(rel)
    }
    fn epoch(&self, rel: &Path) -> u64 {
        self.open.lock().epoch.get(rel).copied().unwrap_or(0)
    }
    pub fn open_files(&self) -> usize {
        self.open.lock().count.len()
    }

    // ---- the mover ------------------------------------------------------------------------

    pub fn branch_states(&self) -> Vec<BranchState> {
        self.spaces()
            .into_iter()
            .map(|(idx, s)| BranchState {
                idx,
                tier: self.branches[idx].tier,
                total: s.total,
                free: s.free,
            })
            .collect()
    }

    /// Gather candidates and compute the plan (§3.4).
    pub fn plan(&self) -> Vec<Move> {
        let states: Vec<BranchState> = self
            .branch_states()
            .into_iter()
            .filter(|b| !self.branches[b.idx].drain)
            .collect();
        // Only demotion reads the fast-tier files, and it runs only above the high watermark.
        let mut fast_files = Vec::new();
        let demote = crate::heat::fast_fill(&states)
            .is_some_and(|f| f > self.cfg.tiering.fast_high_watermark);
        if demote {
            for b in self
                .branches
                .iter()
                .filter(|b| b.tier == Tier::Fast && !b.drain)
            {
                walk_files(b.fd(), Path::new(""), &mut |rel, m| {
                    fast_files.push(self.file_info(rel, b.idx, m));
                });
            }
        }
        let tracked: Vec<PathBuf> = {
            let h = self.heat.lock();
            let window = self.cfg.tiering.promote_window.0.as_secs();
            let now = now_secs();
            h.files
                .keys()
                .filter(|k| h.hits_within(k, window, now) >= self.cfg.tiering.promote_after_hits)
                .cloned()
                .collect()
        };
        let mut bulk_hot = Vec::new();
        for rel in tracked {
            if let Some((i, m)) = self.locate(&rel)
                && self.branches[i].tier == Tier::Bulk
                && m.is_file()
            {
                bulk_hot.push(self.file_info(&rel, i, &m));
            }
        }
        let heat = self.heat.lock();
        crate::heat::plan(
            &fast_files,
            &bulk_hot,
            &heat,
            &states,
            &self.cfg.tiering,
            self.cfg.placement.min_free.0,
            now_secs(),
        )
    }

    fn file_info(&self, rel: &Path, branch: usize, m: &fs::Metadata) -> FileInfo {
        FileInfo {
            rel: rel.to_path_buf(),
            branch,
            size: m.len(),
            nlink: m.nlink(),
            open: self.is_open(rel),
            mtime: m.mtime().max(0) as u64,
        }
    }

    /// Plan and execute one mover pass. Returns the moves that committed.
    pub fn run_mover(&self) -> Vec<Move> {
        let plan = self.plan();
        let mut done = Vec::new();
        for mv in plan {
            match self.move_file(&mv.rel, mv.from, mv.to) {
                Ok(true) => {
                    let mut s = self.stats.lock();
                    if mv.promote {
                        s.promoted += 1
                    } else {
                        s.demoted += 1
                    }
                    s.bytes += mv.size;
                    drop(s);
                    self.heat.lock().mark_moved(&mv.rel, now_secs());
                    info!(
                        "{} {} {} -> {} ({} bytes)",
                        if mv.promote { "promoted" } else { "demoted" },
                        mv.rel.display(),
                        self.branches[mv.from].name,
                        self.branches[mv.to].name,
                        mv.size
                    );
                    done.push(mv);
                }
                Ok(false) => self.stats.lock().aborted += 1,
                Err(e) => {
                    warn!("move {} failed: {e:#}", mv.rel.display());
                    let mut s = self.stats.lock();
                    s.failed += 1;
                    s.last_error = Some(format!("{}: {e:#}", mv.rel.display()));
                }
            }
        }
        self.stats.lock().last_run = now_secs();
        self.save_heat();
        done
    }

    /// Move one file between branches. Ok(false) = aborted because it was opened or changed.
    pub fn move_file(&self, rel: &Path, from: usize, to: usize) -> Result<bool> {
        self.move_names(&[rel.to_path_buf()], from, to)
    }

    /// Move a file and every other name it has (`names` are all its hard links, the first one
    /// included) between branches. Ok(false) = aborted because it was opened or changed.
    fn move_names(&self, names: &[PathBuf], from: usize, to: usize) -> Result<bool> {
        let rel = names[0].as_path();
        if names.iter().any(|n| self.is_open(n)) {
            return Ok(false);
        }
        let (src_dir, dst_dir) = (self.fd(from), self.fd(to));
        let meta = sys::lstat(src_dir, rel)?;
        if !meta.is_file() {
            return Ok(false);
        }
        if meta.nlink() as usize != names.len() {
            if names.len() == 1 {
                return Ok(false); // the tiering mover never moves hard-linked files
            }
            bail!(
                "{} has {} links, {} of them in the pool",
                rel.display(),
                meta.nlink(),
                names.len()
            );
        }
        let epochs: Vec<u64> = names.iter().map(|n| self.epoch(n)).collect();
        {
            let _g = self.ns.read();
            for n in names {
                self.ensure_parent(to, n)?;
            }
        }
        let parent = rel.parent().unwrap_or(Path::new("")).to_path_buf();
        let id = format!(
            "{}-{}",
            std::process::id(),
            self.move_seq.fetch_add(1, Ordering::Relaxed)
        );
        let tmp = parent.join(format!("{TMP_PREFIX}{id}"));
        let jpath = self.cfg.state_dir.join("moves").join(format!("{id}.json"));
        write_sync(
            &jpath,
            &serde_json::to_vec(&Journal {
                rel: rel.into(),
                from,
                to,
                from_name: Some(self.branches[from].name.clone()),
                to_name: Some(self.branches[to].name.clone()),
                tmp: tmp.clone(),
                links: names[1..].to_vec(),
            })?,
        )?;

        let mut placed: Vec<&Path> = Vec::new();
        let result = (|| -> Result<bool> {
            let hash = copy_file(
                src_dir,
                rel,
                dst_dir,
                &tmp,
                &meta,
                self.cfg.tiering.mover_rate.0,
            )?;
            if self.cfg.tiering.verify && hash_file(dst_dir, &tmp)? != hash {
                bail!("verify failed: copy hash differs");
            }
            // Commit under the namespace lock: nothing may open, rename or unlink in between.
            let _g = self.ns.write();
            for (n, e) in names.iter().zip(&epochs) {
                let now = sys::lstat(src_dir, n);
                let unchanged = matches!(&now, Ok(m) if m.len() == meta.len()
                    && m.mtime() == meta.mtime() && m.mtime_nsec() == meta.mtime_nsec()
                    && m.ino() == meta.ino() && m.nlink() == meta.nlink());
                if !unchanged || self.is_open(n) || self.epoch(n) != *e {
                    return Ok(false);
                }
            }
            // RENAME_NOREPLACE: a copy that appeared on the target meanwhile is never overwritten.
            sys::rename(dst_dir, &tmp, dst_dir, rel, libc::RENAME_NOREPLACE).with_context(
                || {
                    format!(
                        "{} already exists on {}",
                        rel.display(),
                        self.branches[to].name
                    )
                },
            )?;
            placed.push(rel);
            for n in &names[1..] {
                sys::link(dst_dir, rel, n).with_context(|| {
                    format!("linking {} on {}", n.display(), self.branches[to].name)
                })?;
                placed.push(n);
            }
            let mut dirs: Vec<&Path> = names
                .iter()
                .map(|n| n.parent().unwrap_or(Path::new("")))
                .collect();
            dirs.sort();
            dirs.dedup();
            for d in &dirs {
                sys::fsync_dir(dst_dir, d)?;
            }
            for n in names {
                sys::unlink(src_dir, n)?;
            }
            for d in &dirs {
                sys::fsync_dir(src_dir, d)?;
            }
            if names.len() > 1
                && let Ok(new) = sys::lstat(dst_dir, rel)
            {
                self.inodes
                    .lock()
                    .rebacked((meta.dev(), meta.ino()), (new.dev(), new.ino()));
            }
            Ok(true)
        })();
        match &result {
            Ok(true) => {}
            Ok(false) => {
                let _ = sys::unlink(dst_dir, &tmp);
            }
            Err(_) => {
                // Undo a half-made group: the source still has every name.
                let _ = sys::unlink(dst_dir, &tmp);
                if sys::lstat(src_dir, rel).is_ok() {
                    for n in placed {
                        let _ = sys::unlink(dst_dir, n);
                    }
                }
            }
        }
        let _ = fs::remove_file(&jpath);
        result
    }

    // ---- draining (§3.4.1) ----------------------------------------------------------------

    pub fn draining(&self) -> bool {
        self.branches.iter().any(|b| b.drain)
    }

    /// Where an entry of `size` bytes leaving a draining branch goes: a branch of the same tier
    /// with `min_free` to spare, else any branch with it, else any with room; most free first.
    fn drain_target(&self, tier: Tier, size: u64) -> Option<usize> {
        let min_free = self.cfg.placement.min_free.0;
        let spaces: Vec<(usize, u64)> = self
            .spaces()
            .into_iter()
            .filter(|(i, _)| !self.branches[*i].drain)
            .map(|(i, s)| (i, s.free))
            .collect();
        let pick = |ok: &dyn Fn(usize, u64) -> bool| {
            spaces
                .iter()
                .filter(|(i, f)| ok(*i, *f))
                .max_by_key(|(_, f)| *f)
                .map(|(i, _)| *i)
        };
        pick(&|i, f| self.branches[i].tier == tier && f > size + min_free)
            .or_else(|| pick(&|_, f| f > size + min_free))
            .or_else(|| pick(&|_, f| f > size))
    }

    /// One pass over every draining branch: copy directories that exist only there, move every
    /// file, hard-link group, symlink and device node that is not open, and record what is left.
    pub fn drain_pass(&self) {
        for b in self.branches.iter().filter(|b| b.drain) {
            let st = self.drain_branch(b.idx);
            let was_done = self.drain.lock().get(&b.name).map(|s| s.done);
            if st.done && was_done != Some(true) {
                info!("drain: branch {} is empty and can be removed", b.name);
            }
            self.drain.lock().insert(b.name.clone(), st);
        }
    }

    fn drain_branch(&self, from: usize) -> DrainState {
        let dir = self.fd(from);
        let tier = self.branches[from].tier;
        let mut entries: Vec<(PathBuf, fs::Metadata)> = Vec::new();
        walk_all(dir, Path::new(""), &mut |rel, m| {
            let tmp = rel
                .file_name()
                .map(|n| n.as_bytes().starts_with(TMP_PREFIX.as_bytes()))
                .unwrap_or(false);
            if !tmp {
                entries.push((rel.to_path_buf(), m.clone()));
            }
        });
        let mut st = DrainState {
            last_pass: now_secs(),
            ..Default::default()
        };
        let note = |st: &mut DrainState, why: String| {
            if st.blocked.len() < 20 {
                st.blocked.push(why);
            }
        };
        // Directories (parents come first in the walk) must exist somewhere else, or removing
        // the branch would lose the empty ones.
        for (rel, m) in entries.iter().filter(|(_, m)| m.is_dir()) {
            let elsewhere = self
                .locate_all(rel)
                .iter()
                .any(|(i, m)| *i != from && m.is_dir());
            if elsewhere {
                continue;
            }
            let r = self
                .drain_target(tier, 0)
                .ok_or_else(|| anyhow::anyhow!("no branch to copy it to"))
                .and_then(|to| {
                    let _g = self.ns.read();
                    self.ensure_parent(to, rel)?;
                    match sys::mkdir(self.fd(to), rel, 0o700) {
                        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e.into()),
                        _ => {}
                    }
                    clone_meta(self.fd(to), rel, m)?;
                    Ok(())
                });
            if let Err(e) = r {
                st.unmirrored_dirs += 1;
                note(&mut st, format!("{}/: {e:#}", rel.display()));
            }
        }
        let mut groups: HashMap<u64, (Vec<PathBuf>, u64)> = HashMap::new();
        for (rel, m) in entries.iter().filter(|(_, m)| !m.is_dir()) {
            if m.is_file() && m.nlink() > 1 {
                let g = groups.entry(m.ino()).or_insert((Vec::new(), m.len()));
                g.0.push(rel.clone());
                continue;
            }
            let size = if m.is_file() { m.len() } else { 0 };
            let r = self.drain_one(std::slice::from_ref(rel), from, tier, size, m);
            self.drain_result(&mut st, rel, size, r, &note);
        }
        for (_, (names, size)) in groups {
            let Some(m) = entries.iter().find(|(r, _)| r == &names[0]).map(|(_, m)| m) else {
                continue;
            };
            let r = self.drain_one(&names, from, tier, size, m);
            let before = st.remaining_entries;
            self.drain_result(&mut st, &names[0], size, r, &note);
            // A group that did not move leaves all its names behind.
            if st.remaining_entries > before {
                st.remaining_entries += names.len() as u64 - 1;
            }
        }
        st.done = st.remaining_entries == 0 && st.unmirrored_dirs == 0;
        st
    }

    fn drain_one(
        &self,
        names: &[PathBuf],
        from: usize,
        tier: Tier,
        size: u64,
        m: &fs::Metadata,
    ) -> Result<bool> {
        let rel = &names[0];
        // A copy on another branch too (a crash mid-move, a hand copy): settle it first.
        if names.len() == 1
            && let Some((other, _)) = self
                .locate_all(rel)
                .into_iter()
                .find(|(i, m)| *i != from && !m.is_dir())
        {
            let _g = self.ns.write();
            resolve_duplicate((self.fd(from), rel), (self.fd(other), rel))?;
            return Ok(sys::lstat(self.fd(from), rel).is_err());
        }
        let to = self
            .drain_target(tier, size)
            .ok_or_else(|| anyhow::anyhow!("no other branch has {size} bytes free"))?;
        if m.is_file() {
            self.move_names(names, from, to)
        } else {
            self.move_special(rel, from, to)
        }
    }

    fn drain_result(
        &self,
        st: &mut DrainState,
        rel: &Path,
        size: u64,
        r: Result<bool>,
        note: &dyn Fn(&mut DrainState, String),
    ) {
        match r {
            Ok(true) => self.stats.lock().drained += 1,
            Ok(false) => {
                // Open or changed while copying: the next pass tries again.
                st.remaining_entries += 1;
                st.remaining_bytes += size;
                if self.is_open(rel) {
                    note(st, format!("{}: open", rel.display()));
                }
            }
            Err(e) => {
                st.remaining_entries += 1;
                st.remaining_bytes += size;
                note(st, format!("{}: {e:#}", rel.display()));
            }
        }
    }

    /// Move a symlink or device node (small: done whole under the namespace lock).
    fn move_special(&self, rel: &Path, from: usize, to: usize) -> Result<bool> {
        let _g = self.ns.write();
        let (src, dst) = (self.fd(from), self.fd(to));
        let Ok(m) = sys::lstat(src, rel) else {
            return Ok(false);
        };
        if m.is_dir() || m.is_file() {
            return Ok(false);
        }
        if sys::lstat(dst, rel).is_ok() {
            bail!(
                "{} already exists on {}",
                rel.display(),
                self.branches[to].name
            );
        }
        self.ensure_parent(to, rel)?;
        if m.file_type().is_symlink() {
            sys::symlink(&sys::readlink(src, rel)?, dst, rel)?;
        } else {
            sys::mknod(dst, rel, m.mode(), m.rdev())?;
            sys::chmod(dst, rel, m.mode() & 0o7777)?;
        }
        let made = (|| -> io::Result<()> {
            sys::chown(dst, rel, m.uid(), m.gid())?;
            sys::utimens(
                dst,
                rel,
                &[
                    sys::timespec(m.atime(), m.atime_nsec()),
                    sys::timespec(m.mtime(), m.mtime_nsec()),
                ],
            )?;
            let parent = rel.parent().unwrap_or(Path::new(""));
            sys::fsync_dir(dst, parent)?;
            sys::unlink(src, rel)?;
            sys::fsync_dir(src, parent)
        })();
        if let Err(e) = made {
            if sys::lstat(src, rel).is_ok() {
                let _ = sys::unlink(dst, rel);
            }
            return Err(e.into());
        }
        Ok(true)
    }

    /// Write heat.json unless it already holds the current heat map.
    pub fn save_heat(&self) {
        let path = self.cfg.state_dir.join("heat.json");
        // Held across the write so two saves cannot land out of order.
        let mut saved = self.heat_saved.lock();
        let (generation, data) = {
            let h = self.heat.lock();
            if *saved == Some(h.generation()) {
                return;
            }
            match serde_json::to_vec(&*h) {
                Ok(d) => (h.generation(), d),
                Err(e) => return warn!("heat snapshot: {e}"),
            }
        };
        let tmp = path.with_extension("json.tmp");
        match write_sync(&tmp, &data).and_then(|_| fs::rename(&tmp, &path)) {
            Ok(()) => *saved = Some(generation),
            Err(e) => warn!("heat snapshot {}: {e}", path.display()),
        }
    }

    /// Finish or undo moves a crash interrupted (§3.5). Run before mounting.
    pub fn recover(&self) -> Result<usize> {
        let dir = self.cfg.state_dir.join("moves");
        let mut n = 0;
        for e in fs::read_dir(&dir)?.flatten() {
            let path = e.path();
            let j: Journal = match fs::read(&path)
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
            {
                Some(j) => j,
                None => {
                    let _ = fs::remove_file(&path);
                    continue;
                }
            };
            let by_name = |name: &Option<String>, idx: usize| match name {
                Some(n) => self.branches.iter().position(|b| &b.name == n),
                None => (idx < self.branches.len()).then_some(idx),
            };
            if let (Some(from), Some(to)) =
                (by_name(&j.from_name, j.from), by_name(&j.to_name, j.to))
            {
                let _ = sys::unlink(self.fd(to), &j.tmp);
                for rel in std::iter::once(&j.rel).chain(j.links.iter()) {
                    let (src, dst) = ((self.fd(from), rel.as_path()), (self.fd(to), rel.as_path()));
                    if sys::lstat(src.0, src.1).is_ok() && sys::lstat(dst.0, dst.1).is_ok() {
                        resolve_duplicate(src, dst)?;
                    }
                }
            }
            fs::remove_file(&path)?;
            n += 1;
        }
        Ok(n)
    }

    /// Full scan: remove stray temp files and resolve files present on two branches.
    pub fn fsck(&self) -> Result<(usize, usize)> {
        let mut tmps = 0;
        let mut seen: HashMap<PathBuf, usize> = HashMap::new();
        let mut dups = Vec::new();
        for &i in &self.order {
            let dir = self.fd(i);
            walk_all(dir, Path::new(""), &mut |rel, m| {
                let name = rel
                    .file_name()
                    .map(|n| n.as_bytes().starts_with(TMP_PREFIX.as_bytes()))
                    .unwrap_or(false);
                if name && m.is_file() {
                    let _ = sys::unlink(dir, rel);
                    tmps += 1;
                } else if !m.is_dir() {
                    if let Some(&first) = seen.get(rel) {
                        dups.push((rel.to_path_buf(), first, i));
                    } else {
                        seen.insert(rel.to_path_buf(), i);
                    }
                }
            });
        }
        for (rel, keep_pref, other) in &dups {
            // `keep_pref` is on the faster (earlier) tier; resolve keeps it unless the other is newer.
            resolve_duplicate((self.fd(*other), rel), (self.fd(*keep_pref), rel))?;
        }
        Ok((tmps, dups.len()))
    }
}

/// Two copies of one file, each (branch root, pool path): identical -> drop `a`; different ->
/// keep the newer and rename the other to a conflict name. Never deletes differing data.
fn resolve_duplicate(a: (RawFd, &Path), b: (RawFd, &Path)) -> Result<()> {
    let (ma, mb) = (sys::lstat(a.0, a.1)?, sys::lstat(b.0, b.1)?);
    if ma.is_file()
        && mb.is_file()
        && ma.len() == mb.len()
        && hash_file(a.0, a.1)? == hash_file(b.0, b.1)?
    {
        sys::unlink(a.0, a.1)?;
        info!("recovery: removed duplicate {}", a.1.display());
        return Ok(());
    }
    let older = if (ma.mtime(), ma.mtime_nsec()) <= (mb.mtime(), mb.mtime_nsec()) {
        a
    } else {
        b
    };
    let mut name = older.1.as_os_str().to_owned();
    name.push(format!(".yoal-pool-conflict-{}", now_secs()));
    sys::rename(
        older.0,
        older.1,
        older.0,
        Path::new(&name),
        libc::RENAME_NOREPLACE,
    )?;
    warn!(
        "recovery: two different copies of {}; kept the newer, renamed the older to {:?}",
        a.1.display(),
        name
    );
    Ok(())
}

fn walk_files(dir: RawFd, rel: &Path, f: &mut dyn FnMut(&Path, &fs::Metadata)) {
    walk_all(dir, rel, &mut |rel, m| {
        if m.is_file()
            && !rel
                .file_name()
                .map(|n| n.as_bytes().starts_with(TMP_PREFIX.as_bytes()))
                .unwrap_or(false)
        {
            f(rel, m)
        }
    })
}

/// Every entry under `rel` of a branch, depth first, with pool-relative paths.
fn walk_all(dir: RawFd, rel: &Path, f: &mut dyn FnMut(&Path, &fs::Metadata)) {
    let Ok(entries) = sys::read_dir(dir, rel) else {
        return;
    };
    for (name, m) in entries {
        let child = osstr_join(rel, &name);
        f(&child, &m);
        if m.is_dir() {
            walk_all(dir, &child, f);
        }
    }
}

// ---- file helpers ---------------------------------------------------------------------------

/// Copy owner, mode and times of `src` onto a directory the pool just created.
fn clone_meta(dir: RawFd, rel: &Path, src: &fs::Metadata) -> io::Result<()> {
    sys::chown(dir, rel, src.uid(), src.gid())?;
    sys::chmod(dir, rel, src.mode() & 0o7777)?;
    sys::utimens(
        dir,
        rel,
        &[
            sys::timespec(src.atime(), src.atime_nsec()),
            sys::timespec(src.mtime(), src.mtime_nsec()),
        ],
    )
}

/// fsync a directory of the state dir (an ordinary path).
fn fsync_path(p: &Path) -> io::Result<()> {
    File::open(p)?.sync_all()
}

fn write_sync(p: &Path, data: &[u8]) -> io::Result<()> {
    let mut f = File::create(p)?;
    f.write_all(data)?;
    f.sync_all()?;
    if let Some(d) = p.parent() {
        fsync_path(d)?;
    }
    Ok(())
}

fn hash_file(dir: RawFd, rel: &Path) -> io::Result<blake3::Hash> {
    let mut f = sys::open(dir, rel, libc::O_RDONLY, 0)?;
    let mut h = blake3::Hasher::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize())
}

/// Copy a regular file at up to `rate` bytes/s, preserving mode, owner, xattrs and times, then
/// fsync. Returns the BLAKE3 hash of the data copied.
fn copy_file(
    src_dir: RawFd,
    rel: &Path,
    dst_dir: RawFd,
    tmp: &Path,
    meta: &fs::Metadata,
    rate: u64,
) -> Result<blake3::Hash> {
    let mut input = sys::open(src_dir, rel, libc::O_RDONLY, 0)?;
    let mut out = sys::open(
        dst_dir,
        tmp,
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
        0o600,
    )?;
    let mut h = blake3::Hasher::new();
    let mut buf = vec![0u8; 1 << 20];
    let start = Instant::now();
    let mut copied: u64 = 0;
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n])?;
        h.update(&buf[..n]);
        copied += n as u64;
        if rate > 0 {
            let due = Duration::from_secs_f64(copied as f64 / rate as f64);
            if let Some(wait) = due.checked_sub(start.elapsed()) {
                std::thread::sleep(wait);
            }
        }
    }
    copy_xattrs(src_dir, rel, dst_dir, tmp);
    sys::chown(dst_dir, tmp, meta.uid(), meta.gid())?;
    sys::chmod(dst_dir, tmp, meta.mode() & 0o7777)?;
    out.sync_all()?;
    drop(out);
    sys::utimens(
        dst_dir,
        tmp,
        &[
            sys::timespec(meta.atime(), meta.atime_nsec()),
            sys::timespec(meta.mtime(), meta.mtime_nsec()),
        ],
    )?;
    Ok(h.finalize())
}

/// Best effort: every xattr the destination filesystem accepts.
fn copy_xattrs(src_dir: RawFd, rel: &Path, dst_dir: RawFd, tmp: &Path) {
    let Ok(names) = sys::read_xattr(|b| sys::listxattr(src_dir, rel, b)) else {
        return;
    };
    for name in names.split(|&b| b == 0).filter(|n| !n.is_empty()) {
        let name = OsStr::from_bytes(name);
        if let Ok(v) = sys::read_xattr(|b| sys::getxattr(src_dir, rel, name, b)) {
            let _ = sys::setxattr(dst_dir, tmp, name, &v, 0);
        }
    }
}

pub fn osstr_join(parent: &Path, name: &OsStr) -> PathBuf {
    if parent.as_os_str().is_empty() {
        PathBuf::from(name)
    } else {
        parent.join(name)
    }
}
