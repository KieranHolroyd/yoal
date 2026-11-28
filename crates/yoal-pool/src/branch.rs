//! Branches (directories on ordinary filesystems) and placement of new files (§3.1–3.2).

use std::ffi::CString;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use crate::config::Tier;

#[derive(Debug, Clone)]
pub struct Branch {
    pub idx: usize,
    pub name: String,
    /// For display and statvfs only; file operations go through `dir` (see `sys`).
    pub root: PathBuf,
    pub tier: Tier,
    /// Takes no new files; the mover empties it (§3.4.1).
    pub drain: bool,
    pub dir: std::sync::Arc<crate::sys::Root>,
}

#[derive(Debug, Clone, Copy, Default, serde::Serialize)]
pub struct Space {
    pub total: u64,
    /// Bytes available to unprivileged writers (f_bavail).
    pub free: u64,
    pub files: u64,
    pub files_free: u64,
    pub bsize: u64,
}

impl Branch {
    pub fn fd(&self) -> std::os::fd::RawFd {
        self.dir.fd()
    }

    pub fn space(&self) -> io::Result<Space> {
        statvfs(&self.root)
    }
}

pub fn statvfs(path: &Path) -> io::Result<Space> {
    let c = CString::new(path.as_os_str().as_bytes())?;
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut s) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let frsize = if s.f_frsize > 0 {
        s.f_frsize as u64
    } else {
        s.f_bsize as u64
    };
    Ok(Space {
        total: s.f_blocks as u64 * frsize,
        free: s.f_bavail as u64 * frsize,
        files: s.f_files as u64,
        files_free: s.f_ffree as u64,
        bsize: frsize,
    })
}

/// What placement needs to know about a branch.
#[derive(Debug, Clone, Copy)]
pub struct Candidate {
    pub idx: usize,
    pub tier: Tier,
    pub free: u64,
}

/// Pick the branch for a new file: the earliest tier that has a branch with more than `min_free`
/// bytes available, and within it the branch with the most free space. When every branch is below
/// `min_free`, the branch with the most free space overall (a full pool should fail on ENOSPC,
/// not refuse files while space remains).
pub fn choose(cands: &[Candidate], min_free: u64) -> Option<usize> {
    let mut sorted: Vec<&Candidate> = cands.iter().collect();
    sorted.sort_by(|a, b| {
        a.tier
            .cmp(&b.tier)
            .then(b.free.cmp(&a.free))
            .then(a.idx.cmp(&b.idx))
    });
    sorted
        .iter()
        .find(|c| c.free > min_free)
        .or_else(|| sorted.iter().filter(|c| c.free > 0).max_by_key(|c| c.free))
        .map(|c| c.idx)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c(idx: usize, tier: Tier, free_gib: u64) -> Candidate {
        Candidate {
            idx,
            tier,
            free: free_gib << 30,
        }
    }

    #[test]
    fn fast_first_most_free_within_tier() {
        let cands = [
            c(0, Tier::Bulk, 900),
            c(1, Tier::Fast, 50),
            c(2, Tier::Fast, 80),
        ];
        assert_eq!(choose(&cands, 10 << 30), Some(2));
    }

    #[test]
    fn falls_through_to_bulk_when_fast_is_full() {
        let cands = [
            c(0, Tier::Fast, 5),
            c(1, Tier::Bulk, 900),
            c(2, Tier::Bulk, 100),
        ];
        assert_eq!(choose(&cands, 10 << 30), Some(1));
    }

    #[test]
    fn everything_below_min_free_uses_most_free() {
        let cands = [c(0, Tier::Fast, 2), c(1, Tier::Bulk, 7)];
        assert_eq!(choose(&cands, 10 << 30), Some(1));
        assert_eq!(
            choose(
                &[Candidate {
                    idx: 0,
                    tier: Tier::Fast,
                    free: 0
                }],
                1
            ),
            None
        );
    }
}
