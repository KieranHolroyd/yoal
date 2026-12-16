//! Node-to-node replication (docs/POOLFS.md §4.1, §4.3): the primary serves its change log and
//! file contents; replicas follow it and apply what they get.
//!
//! Frames are a 4-byte big-endian length and a JSON message; file data follows a `FileHead`
//! as raw bytes. Every connection starts with `Hello` carrying the pool token.

use std::collections::{HashMap, HashSet};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::net::{TcpListener, TcpStream, ToSocketAddrs};
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use log::{info, warn};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::apply;
use crate::changelog::{Attr, Entry, Log, Op, Since, WirePath};
use crate::pool::{Pool, osstr_join};
use crate::sys;

const MAX_FRAME: u32 = 64 << 20;
/// Files up to this size travel inside the stream instead of being fetched (§4.5).
const INLINE_MAX: u64 = 64 << 10;
/// Inline bytes per batch, at most.
const INLINE_BATCH: u64 = 4 << 20;
/// A replica flushes what it applied at least this often (and at every `Sync` op).
const DURABLE_EVERY: Duration = Duration::from_secs(1);

/// The content of a small file, sent right after an `Entries` frame (raw bytes, in order).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InlineHead {
    /// The `File` op it answers.
    pub seq: u64,
    pub attr: Attr,
    pub xattrs: Vec<(Vec<u8>, Vec<u8>)>,
    pub len: u64,
    pub hash: String,
}

/// An inline file as the replica received it.
pub struct Inline {
    pub attr: Attr,
    pub xattrs: Vec<(Vec<u8>, Vec<u8>)>,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Stream,
    Fetch,
    /// Lease votes (§4.2); answered whatever this node's role.
    Vote,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum Msg {
    Hello {
        token: String,
        node: String,
        kind: Kind,
        log_id: u64,
        from: u64,
    },
    Refuse {
        reason: String,
    },
    Welcome {
        log_id: u64,
        resync: bool,
        head: u64,
    },
    Entries {
        entries: Vec<Entry>,
        /// Small files' contents, whose bytes follow the frame.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        inline: Vec<InlineHead>,
    },
    /// A full resync: every entry until `SnapEnd` describes the primary's tree as it is.
    /// `entries` and `bytes` are the primary's count of what follows (absent from older primaries),
    /// so the replica can report how much of the rebuild is left.
    SnapBegin {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        entries: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bytes: Option<u64>,
    },
    SnapEnd {
        seq: u64,
    },
    /// `seq` applied; `durable` (≤ seq) flushed to disk. A replica without `durable` flushed
    /// everything it acknowledged.
    Ack {
        seq: u64,
        #[serde(default)]
        durable: Option<u64>,
    },
    /// `have`: the replica's (size, mtime) of its copy; the primary answers `same` if they match.
    Fetch {
        path: WirePath,
        have: Option<(u64, (i64, i64))>,
    },
    FileHead {
        found: bool,
        same: bool,
        attr: Option<Attr>,
        len: u64,
        xattrs: Vec<(Vec<u8>, Vec<u8>)>,
    },
    FileTail {
        hash: String,
    },
    /// Byte ranges of a file as they are now (sync replicas); answered by `RangesHead`, the
    /// ranges' bytes back to back, and `FileTail`.
    FetchRanges {
        path: WirePath,
        ranges: Vec<(u64, u64)>,
    },
    RangesHead {
        found: bool,
        size: u64,
    },
    Vote {
        req: crate::lease::VoteRequest,
    },
    VoteReply {
        granted: bool,
        promise: crate::lease::Promise,
    },
}

pub fn send(w: &mut impl Write, m: &Msg) -> io::Result<()> {
    let b = serde_json::to_vec(m).map_err(io::Error::other)?;
    w.write_all(&(b.len() as u32).to_be_bytes())?;
    w.write_all(&b)
}

pub fn recv<T: DeserializeOwned>(r: &mut impl Read) -> io::Result<T> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len)?;
    let len = u32::from_be_bytes(len);
    if len > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "frame too large",
        ));
    }
    let mut b = vec![0u8; len as usize];
    r.read_exact(&mut b)?;
    serde_json::from_slice(&b).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

pub fn token_ok(a: &str, b: &str) -> bool {
    // Constant time in the length of the expected token.
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let mut d = (a.len() ^ b.len()) as u8;
    for (i, x) in b.iter().enumerate() {
        d |= x ^ a.get(i).copied().unwrap_or(0);
    }
    d == 0
}

// ---- primary side ---------------------------------------------------------------------------

/// Accept connections from replicas. Runs on every clustered node; only the primary says yes.
pub fn serve(pool: Arc<Pool>, log: Arc<Log>, listen: &str, token: String) -> Result<()> {
    let l = TcpListener::bind(listen).with_context(|| format!("cluster: binding {listen}"))?;
    info!("cluster listener on {}", l.local_addr()?);
    std::thread::spawn(move || {
        for conn in l.incoming().flatten() {
            let (pool, log, token) = (pool.clone(), log.clone(), token.clone());
            std::thread::spawn(move || {
                let peer = conn.peer_addr().map(|a| a.to_string()).unwrap_or_default();
                if let Err(e) = handle(&pool, log, conn, &token) {
                    info!("cluster: connection from {peer} ended: {e:#}");
                }
            });
        }
    });
    Ok(())
}

fn handle(pool: &Pool, log: Arc<Log>, conn: TcpStream, token: &str) -> Result<()> {
    conn.set_nodelay(true)?;
    let mut r = BufReader::new(conn.try_clone()?);
    let mut w = BufWriter::new(conn.try_clone()?);
    let hello: Msg = recv(&mut r)?;
    let Msg::Hello {
        token: t,
        node,
        kind,
        log_id,
        from,
    } = hello
    else {
        bail!("expected hello")
    };
    if !token_ok(&t, token) {
        send(
            &mut w,
            &Msg::Refuse {
                reason: "bad token".into(),
            },
        )?;
        w.flush()?;
        bail!("{node}: bad token");
    }
    if kind == Kind::Vote {
        let voter = pool.voter.get().ok_or_else(|| anyhow!("no voter"))?;
        return crate::lease::serve_votes(voter, r, w);
    }
    if !pool.is_primary() {
        send(
            &mut w,
            &Msg::Refuse {
                reason: "not primary".into(),
            },
        )?;
        w.flush()?;
        return Ok(());
    }
    match kind {
        Kind::Fetch => serve_fetch(pool, r, w),
        Kind::Stream => serve_stream(pool, log, conn, r, w, &node, log_id, from),
        Kind::Vote => unreachable!(),
    }
}

#[allow(clippy::too_many_arguments)]
fn serve_stream(
    pool: &Pool,
    log: Arc<Log>,
    conn: TcpStream,
    mut r: BufReader<TcpStream>,
    mut w: BufWriter<TcpStream>,
    node: &str,
    log_id: u64,
    from: u64,
) -> Result<()> {
    let mut resync = log_id != log.id;
    if !resync && matches!(log.since(from, 0, Duration::ZERO), Since::TooOld) {
        resync = true;
    }
    send(
        &mut w,
        &Msg::Welcome {
            log_id: log.id,
            resync,
            head: log.head(),
        },
    )?;
    // Acks come back on the same connection.
    {
        let (node, log, conn2) = (node.to_string(), log.clone(), conn.try_clone()?);
        std::thread::spawn(move || {
            while let Ok(Msg::Ack { seq, durable }) = recv::<Msg>(&mut r) {
                log.ack(&node, seq, durable.unwrap_or(seq));
            }
            let _ = conn2.shutdown(std::net::Shutdown::Both);
        });
    }
    let mut after = from;
    if resync {
        let snap = log.head();
        log.register(node, snap);
        info!("cluster: full resync of {node} at seq {snap}");
        let (entries, bytes) = tree_totals(pool);
        send(
            &mut w,
            &Msg::SnapBegin {
                entries: Some(entries),
                bytes: Some(bytes),
            },
        )?;
        snapshot(pool, &mut w)?;
        send(&mut w, &Msg::SnapEnd { seq: snap })?;
        w.flush()?;
        after = snap;
    } else {
        log.register(node, from);
    }
    info!("cluster: streaming to {node} from seq {after}");
    loop {
        if !pool.is_primary() {
            bail!("no longer primary");
        }
        match log.since(after, 512, Duration::from_secs(1)) {
            Since::TooOld => bail!("{node} fell behind the log; it will resync"),
            Since::Entries(e) if e.is_empty() => {
                // Keepalive: an empty batch tells the replica the primary is alive.
                send(
                    &mut w,
                    &Msg::Entries {
                        entries: e,
                        inline: vec![],
                    },
                )?;
            }
            Since::Entries(e) => {
                after = e.last().unwrap().seq;
                let (inline, blobs) = inline_files(pool, &e);
                send(&mut w, &Msg::Entries { entries: e, inline })?;
                for b in blobs {
                    w.write_all(&b)?;
                }
            }
        }
        w.flush()?;
    }
}

/// Read the small files a batch's `File` and `Write` ops name, as they are now (the same rule as
/// a fetch: the replica gets the current content). The last such op of a path carries it.
fn inline_files(pool: &Pool, entries: &[Entry]) -> (Vec<InlineHead>, Vec<Vec<u8>>) {
    let mut heads = Vec::new();
    let mut blobs = Vec::new();
    let mut total = 0u64;
    let mut done: HashSet<&Path> = HashSet::new();
    for e in entries.iter().rev() {
        let (Op::File { path } | Op::Write { path, .. }) = &e.op else {
            continue;
        };
        if !done.insert(path.0.as_path()) {
            continue;
        }
        let read = || -> Option<(InlineHead, Vec<u8>)> {
            let (f, xattrs) = {
                let _g = pool.ns.read();
                let (b, m) = pool.locate(&path.0).filter(|(_, m)| m.is_file())?;
                if m.len() > INLINE_MAX {
                    return None;
                }
                let f = sys::open(pool.fd(b), &path.0, libc::O_RDONLY, 0).ok()?;
                (f, list_xattrs(pool.fd(b), &path.0))
            };
            let m = f.metadata().ok()?;
            if m.len() > INLINE_MAX {
                return None;
            }
            let mut data = vec![0u8; m.len() as usize];
            let mut off = 0;
            while off < data.len() {
                match f.read_at(&mut data[off..], off as u64) {
                    Ok(0) => break, // shrank meanwhile: send what is there
                    Ok(n) => off += n,
                    Err(_) => return None,
                }
            }
            data.truncate(off);
            Some((
                InlineHead {
                    seq: e.seq,
                    attr: Attr::of(&m),
                    xattrs,
                    len: data.len() as u64,
                    hash: blake3::hash(&data).to_hex().to_string(),
                },
                data,
            ))
        };
        if let Some((h, d)) = read() {
            if total + h.len > INLINE_BATCH {
                break;
            }
            total += h.len;
            heads.push(h);
            blobs.push(d);
        }
    }
    (heads, blobs)
}

/// Describe the whole tree as ops: directories before their contents, hard links as `Link`.
/// What a snapshot will send: one entry per tree item plus one `Attr` per directory, and the
/// bytes of its regular files (a hard link's data counted once). A walk of the metadata only.
fn tree_totals(pool: &Pool) -> (u64, u64) {
    let (mut entries, mut bytes) = (0u64, 0u64);
    let mut linked: HashSet<(u64, u64)> = HashSet::new();
    let mut stack = vec![PathBuf::new()];
    while let Some(dir) = stack.pop() {
        let items = {
            let _g = pool.ns.read();
            pool.list_dir(&dir).unwrap_or_default()
        };
        for (name, _, m) in items {
            entries += 1;
            if m.is_dir() {
                entries += 1;
                stack.push(osstr_join(&dir, &name));
            } else if m.is_file() && (m.nlink() <= 1 || linked.insert((m.dev(), m.ino()))) {
                bytes += m.len();
            }
        }
    }
    (entries, bytes)
}

/// A replica's progress through a full resync (D477), shown in its status as "rebuilding".
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct ResyncProgress {
    /// The primary's totals; `None` when it is too old to send them.
    pub entries_total: Option<u64>,
    pub bytes_total: Option<u64>,
    pub entries_done: u64,
    pub bytes_done: u64,
}

impl ResyncProgress {
    pub fn entries_remaining(&self) -> Option<u64> {
        self.entries_total
            .map(|t| t.saturating_sub(self.entries_done))
    }
    pub fn bytes_remaining(&self) -> Option<u64> {
        self.bytes_total.map(|t| t.saturating_sub(self.bytes_done))
    }
}

fn snapshot(pool: &Pool, w: &mut impl Write) -> Result<()> {
    let mut batch = Vec::new();
    let mut dirs: Vec<(PathBuf, Attr)> = Vec::new();
    let mut linked: HashMap<(u64, u64), PathBuf> = HashMap::new();
    let mut stack = vec![PathBuf::new()];
    while let Some(dir) = stack.pop() {
        let entries = {
            let _g = pool.ns.read();
            pool.list_dir(&dir).unwrap_or_default()
        };
        for (name, b, m) in entries {
            let rel = osstr_join(&dir, &name);
            let path = WirePath(rel.clone());
            let attr = Attr::of(&m);
            let op = if m.is_dir() {
                stack.push(rel.clone());
                dirs.push((rel.clone(), attr));
                Op::Mkdir { path, attr }
            } else if m.file_type().is_symlink() {
                let target = sys::readlink(pool.fd(b), &rel)?;
                Op::Symlink {
                    path,
                    target: WirePath(target),
                    attr,
                }
            } else if m.nlink() > 1 && linked.contains_key(&(m.dev(), m.ino())) {
                Op::Link {
                    from: WirePath(linked[&(m.dev(), m.ino())].clone()),
                    to: path,
                }
            } else if m.is_file() {
                if m.nlink() > 1 {
                    linked.insert((m.dev(), m.ino()), rel.clone());
                }
                Op::File { path }
            } else {
                Op::Mknod {
                    path,
                    mode: m.mode(),
                    rdev: m.rdev(),
                    attr,
                }
            };
            batch.push(Entry { seq: 0, op });
            if batch.len() >= 256 {
                send(
                    w,
                    &Msg::Entries {
                        entries: std::mem::take(&mut batch),
                        inline: vec![],
                    },
                )?;
            }
        }
    }
    // Directory times last (deepest first), so creating their children on the replica does not
    // leave them with the replica's clock.
    for (rel, attr) in dirs.into_iter().rev() {
        batch.push(Entry {
            seq: 0,
            op: Op::Attr {
                path: WirePath(rel),
                attr,
            },
        });
        if batch.len() >= 256 {
            send(
                w,
                &Msg::Entries {
                    entries: std::mem::take(&mut batch),
                    inline: vec![],
                },
            )?;
        }
    }
    if !batch.is_empty() {
        send(
            w,
            &Msg::Entries {
                entries: batch,
                inline: vec![],
            },
        )?;
    }
    Ok(())
}

fn serve_fetch(
    pool: &Pool,
    mut r: BufReader<TcpStream>,
    mut w: BufWriter<TcpStream>,
) -> Result<()> {
    loop {
        let msg = recv::<Msg>(&mut r)?;
        if let Msg::FetchRanges { path, ranges } = msg {
            serve_ranges(pool, &mut w, &path.0, &ranges)?;
            continue;
        }
        let Msg::Fetch { path, have } = msg else {
            bail!("expected fetch")
        };
        let opened = {
            let _g = pool.ns.read();
            pool.locate(&path.0)
                .filter(|(_, m)| m.is_file())
                .and_then(|(b, _)| {
                    let f = sys::open(pool.fd(b), &path.0, libc::O_RDONLY, 0).ok()?;
                    let xattrs = list_xattrs(pool.fd(b), &path.0);
                    Some((f, xattrs))
                })
        };
        let Some((f, xattrs)) = opened else {
            send(
                &mut w,
                &Msg::FileHead {
                    found: false,
                    same: false,
                    attr: None,
                    len: 0,
                    xattrs: vec![],
                },
            )?;
            w.flush()?;
            continue;
        };
        let m = f.metadata()?;
        let len = m.len();
        if have == Some((len, (m.mtime(), m.mtime_nsec()))) {
            // Same size and mtime: the replica keeps its copy (attributes may still differ).
            send(
                &mut w,
                &Msg::FileHead {
                    found: true,
                    same: true,
                    attr: Some(Attr::of(&m)),
                    len: 0,
                    xattrs,
                },
            )?;
            w.flush()?;
            continue;
        }
        send(
            &mut w,
            &Msg::FileHead {
                found: true,
                same: false,
                attr: Some(Attr::of(&m)),
                len,
                xattrs,
            },
        )?;
        let mut h = blake3::Hasher::new();
        let mut buf = vec![0u8; 1 << 20];
        let mut off = 0u64;
        while off < len {
            let want = buf.len().min((len - off) as usize);
            let n = f.read_at(&mut buf[..want], off)?;
            if n == 0 {
                // The file shrank while we sent it: pad, and the hash still describes what was
                // sent. The next `File` op carries the new content.
                buf[..want].fill(0);
                h.update(&buf[..want]);
                w.write_all(&buf[..want])?;
                off += want as u64;
                continue;
            }
            h.update(&buf[..n]);
            w.write_all(&buf[..n])?;
            off += n as u64;
        }
        send(
            &mut w,
            &Msg::FileTail {
                hash: h.finalize().to_hex().to_string(),
            },
        )?;
        w.flush()?;
    }
}

fn serve_ranges(
    pool: &Pool,
    w: &mut BufWriter<TcpStream>,
    rel: &Path,
    ranges: &[(u64, u64)],
) -> Result<()> {
    let f = {
        let _g = pool.ns.read();
        pool.locate(rel)
            .filter(|(_, m)| m.is_file())
            .and_then(|(b, _)| sys::open(pool.fd(b), rel, libc::O_RDONLY, 0).ok())
    };
    let Some(f) = f else {
        send(
            w,
            &Msg::RangesHead {
                found: false,
                size: 0,
            },
        )?;
        w.flush()?;
        return Ok(());
    };
    let size = f.metadata()?.len();
    send(w, &Msg::RangesHead { found: true, size })?;
    let mut h = blake3::Hasher::new();
    let mut buf = vec![0u8; 1 << 20];
    for &(off, len) in ranges {
        let mut done = 0u64;
        while done < len {
            let want = buf.len().min((len - done) as usize);
            let n = f.read_at(&mut buf[..want], off + done)?;
            // Past EOF (truncated since): zeros, which the replica's set_len(size) cuts off.
            buf[n..want].fill(0);
            h.update(&buf[..want]);
            w.write_all(&buf[..want])?;
            done += want as u64;
        }
    }
    send(
        w,
        &Msg::FileTail {
            hash: h.finalize().to_hex().to_string(),
        },
    )?;
    w.flush()?;
    Ok(())
}

fn list_xattrs(dir: std::os::fd::RawFd, rel: &Path) -> Vec<(Vec<u8>, Vec<u8>)> {
    use std::os::unix::ffi::OsStrExt;
    let Ok(names) = sys::read_xattr(|b| sys::listxattr(dir, rel, b)) else {
        return vec![];
    };
    names
        .split(|&b| b == 0)
        .filter(|n| !n.is_empty())
        .filter_map(|n| {
            let name = std::ffi::OsStr::from_bytes(n);
            sys::read_xattr(|b| sys::getxattr(dir, rel, name, b))
                .ok()
                .map(|v| (n.to_vec(), v))
        })
        .collect()
}

// ---- replica side ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn e(seq: u64, op: Op) -> Entry {
        Entry { seq, op }
    }
    fn p(s: &str) -> WirePath {
        WirePath(PathBuf::from(s))
    }

    #[test]
    fn inline_headers_are_bounded_before_allocation() {
        let head = |seq, len| InlineHead {
            seq,
            attr: Attr {
                mode: 0o644,
                uid: 0,
                gid: 0,
                atime: (0, 0),
                mtime: (0, 0),
            },
            xattrs: Vec::new(),
            len,
            hash: String::new(),
        };
        // What a sender may produce passes.
        assert!(check_inline(&[head(1, INLINE_MAX), head(2, 10)]).is_ok());
        assert!(check_inline(&[]).is_ok());
        // A single header claiming more than a file may be rejected, even a huge one.
        assert!(check_inline(&[head(1, INLINE_MAX + 1)]).is_err());
        assert!(check_inline(&[head(1, 1 << 60)]).is_err());
        // Many small headers whose sum exceeds the batch cap are rejected, and a sum that would
        // overflow u64 is too.
        let many = vec![head(1, INLINE_MAX); (INLINE_BATCH / INLINE_MAX) as usize + 1];
        assert!(check_inline(&many).is_err());
        assert!(check_inline(&[head(1, u64::MAX), head(2, u64::MAX)]).is_err());
    }

    #[test]
    fn snap_begin_is_compatible_both_ways() {
        // An older primary sends a bare tag; a newer one adds totals an older replica ignores.
        let old: Msg = serde_json::from_str(r#"{"t":"snap_begin"}"#).unwrap();
        assert!(matches!(
            old,
            Msg::SnapBegin {
                entries: None,
                bytes: None
            }
        ));
        let new = serde_json::to_string(&Msg::SnapBegin {
            entries: Some(3),
            bytes: Some(10),
        })
        .unwrap();
        assert_eq!(new, r#"{"t":"snap_begin","entries":3,"bytes":10}"#);
    }

    #[test]
    fn resync_progress_counts_down() {
        let mut r = ResyncProgress {
            entries_total: Some(10),
            bytes_total: Some(100),
            ..Default::default()
        };
        r.entries_done = 4;
        r.bytes_done = 120;
        assert_eq!(r.entries_remaining(), Some(6));
        assert_eq!(r.bytes_remaining(), Some(0));
        assert_eq!(ResyncProgress::default().entries_remaining(), None);
    }

    #[test]
    fn coalesces_repeated_whole_file_ops() {
        let attr = Attr {
            mode: 0,
            uid: 0,
            gid: 0,
            atime: (0, 0),
            mtime: (0, 0),
        };
        let v = vec![
            e(1, Op::File { path: p("a") }),
            e(2, Op::File { path: p("b") }),
            e(3, Op::File { path: p("a") }),
            e(4, Op::Attr { path: p("b"), attr }),
            e(5, Op::File { path: p("b") }),
            e(6, Op::File { path: p("c") }),
            e(7, Op::Unlink { path: p("c") }),
        ];
        let s = superseded(&v, &HashSet::new());
        assert!(s.contains(&0), "a: the later File wins");
        assert!(
            !s.contains(&1),
            "b: an Attr in between keeps the earlier File"
        );
        assert!(s.contains(&5), "c: unlinked later in the batch");
        assert!(!s.contains(&2) && !s.contains(&4));
    }

    #[test]
    fn an_inline_file_supersedes_earlier_ranges() {
        let w = |seq, path: &str| {
            e(
                seq,
                Op::Write {
                    path: p(path),
                    size: 1,
                    ranges: vec![(0, 1)],
                },
            )
        };
        let v = vec![
            w(1, "a"),
            w(2, "a"),
            e(3, Op::File { path: p("b") }),
            w(4, "b"),
        ];
        let s = superseded(&v, &HashSet::from([2]));
        assert!(s.contains(&0), "a: ranges before the inline content");
        assert!(!s.contains(&1), "the inline op itself applies");
        assert!(
            !s.contains(&2) && !s.contains(&3),
            "b: ranges after the whole file keep both"
        );
    }
}

/// What a replica keeps across restarts: the log it follows and the last sequence it has on
/// disk (`applied` is the durable position: a restart replays from there, and every op is
/// idempotent). `boot_id` tells a process restart (page cache intact) from a machine restart.
#[derive(Debug, Default, Serialize, Deserialize)]
struct ReplicaState {
    log_id: u64,
    applied: u64,
    #[serde(default)]
    boot_id: String,
}

fn boot_id() -> String {
    std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

fn state_path(pool: &Pool) -> PathBuf {
    pool.cfg.state_dir.join("replica.json")
}

fn load_state(pool: &Pool) -> ReplicaState {
    std::fs::read(state_path(pool))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// Not flushed: a state file that lags only replays more (idempotent) ops after a crash, and it is
/// written only after the data it names was flushed, so it can never claim more than is on disk.
fn save_state(pool: &Pool, s: &ReplicaState) {
    let p = state_path(pool);
    let tmp = p.with_extension("json.tmp");
    if std::fs::write(&tmp, serde_json::to_vec(s).unwrap())
        .and_then(|_| std::fs::rename(&tmp, &p))
        .is_err()
    {
        warn!("cluster: could not save {}", p.display());
    }
}

pub fn connect(
    addr: &str,
    token: &str,
    node: &str,
    kind: Kind,
    log_id: u64,
    from: u64,
) -> Result<(BufReader<TcpStream>, BufWriter<TcpStream>, Msg)> {
    let sa = addr
        .to_socket_addrs()?
        .next()
        .ok_or_else(|| anyhow!("{addr}: no address"))?;
    let s = TcpStream::connect_timeout(&sa, Duration::from_secs(3))?;
    s.set_nodelay(true)?;
    let mut w = BufWriter::new(s.try_clone()?);
    let mut r = BufReader::new(s);
    send(
        &mut w,
        &Msg::Hello {
            token: token.into(),
            node: node.into(),
            kind,
            log_id,
            from,
        },
    )?;
    w.flush()?;
    let first = match kind {
        Kind::Stream => recv(&mut r)?,
        Kind::Fetch | Kind::Vote => Msg::Welcome {
            log_id: 0,
            resync: false,
            head: 0,
        },
    };
    if let Msg::Refuse { reason } = &first {
        bail!("{addr}: {reason}");
    }
    Ok((r, w, first))
}

/// A connection for fetching file contents from the primary.
pub struct Fetcher {
    r: BufReader<TcpStream>,
    w: BufWriter<TcpStream>,
}

pub struct Fetched {
    pub attr: Attr,
    pub xattrs: Vec<(Vec<u8>, Vec<u8>)>,
}

impl Fetcher {
    /// Fetch `path` into `out`, verifying the primary's hash. Ok(None): it no longer exists.
    pub fn fetch(
        &mut self,
        path: &Path,
        have: Option<(u64, (i64, i64))>,
        out: &mut dyn FnMut() -> io::Result<std::fs::File>,
    ) -> Result<Option<(Fetched, Option<std::fs::File>)>> {
        send(
            &mut self.w,
            &Msg::Fetch {
                path: WirePath(path.to_path_buf()),
                have,
            },
        )?;
        self.w.flush()?;
        let Msg::FileHead {
            found,
            same,
            attr,
            len,
            xattrs,
        } = recv(&mut self.r)?
        else {
            bail!("expected file head")
        };
        if !found {
            return Ok(None);
        }
        if same {
            return Ok(Some((
                Fetched {
                    attr: attr.unwrap(),
                    xattrs,
                },
                None,
            )));
        }
        let mut out = out()?;
        let mut h = blake3::Hasher::new();
        let mut buf = vec![0u8; 1 << 20];
        let mut left = len;
        while left > 0 {
            let want = buf.len().min(left as usize);
            self.r.read_exact(&mut buf[..want])?;
            h.update(&buf[..want]);
            out.write_all(&buf[..want])?;
            left -= want as u64;
        }
        let Msg::FileTail { hash } = recv(&mut self.r)? else {
            bail!("expected file tail")
        };
        if h.finalize().to_hex().as_str() != hash {
            bail!("{}: hash mismatch in transfer", path.display());
        }
        Ok(Some((
            Fetched {
                attr: attr.unwrap(),
                xattrs,
            },
            Some(out),
        )))
    }
}

impl Fetcher {
    /// Fetch byte ranges into `out` (opened read-write). Ok(None): the file is gone on the primary.
    pub fn fetch_ranges(
        &mut self,
        path: &Path,
        ranges: &[(u64, u64)],
        out: &std::fs::File,
    ) -> Result<Option<u64>> {
        send(
            &mut self.w,
            &Msg::FetchRanges {
                path: WirePath(path.to_path_buf()),
                ranges: ranges.to_vec(),
            },
        )?;
        self.w.flush()?;
        let Msg::RangesHead { found, size } = recv(&mut self.r)? else {
            bail!("expected ranges head")
        };
        if !found {
            return Ok(None);
        }
        let mut h = blake3::Hasher::new();
        let mut buf = vec![0u8; 1 << 20];
        for &(off, len) in ranges {
            let mut done = 0u64;
            while done < len {
                let want = buf.len().min((len - done) as usize);
                self.r.read_exact(&mut buf[..want])?;
                h.update(&buf[..want]);
                out.write_all_at(&buf[..want], off + done)?;
                done += want as u64;
            }
        }
        let Msg::FileTail { hash } = recv(&mut self.r)? else {
            bail!("expected file tail")
        };
        if h.finalize().to_hex().as_str() != hash {
            bail!("{}: hash mismatch in range transfer", path.display());
        }
        Ok(Some(size))
    }
}

/// Content ops a later op in the same batch makes pointless: a whole-content op (`File`, or a
/// `Write` whose file came inline) followed by another whole-content op of the same path, or by
/// its `Unlink` or `Rename` away; and `Write` ranges followed by a whole-content op. Anything
/// else touching the path in between keeps it.
/// Reject inline headers no sender produces, before the replica allocates their buffers: each
/// file is at most `INLINE_MAX` and the batch at most `INLINE_BATCH` (the sender's own caps).
fn check_inline(heads: &[InlineHead]) -> Result<()> {
    let mut total = 0u64;
    for h in heads {
        if h.len > INLINE_MAX {
            bail!(
                "inline content of seq {} is {} bytes, over {INLINE_MAX}",
                h.seq,
                h.len
            );
        }
        total = total.saturating_add(h.len);
    }
    if total > INLINE_BATCH {
        bail!("inline batch is {total} bytes, over {INLINE_BATCH}");
    }
    Ok(())
}

fn superseded(entries: &[Entry], inline: &HashSet<u64>) -> HashSet<usize> {
    let mut out = HashSet::new();
    let mut later: HashSet<PathBuf> = HashSet::new();
    for (i, e) in entries.iter().enumerate().rev() {
        match &e.op {
            Op::File { path } => {
                if !later.insert(path.0.clone()) {
                    out.insert(i);
                }
            }
            Op::Write { path, .. } if inline.contains(&e.seq) => {
                if !later.insert(path.0.clone()) {
                    out.insert(i);
                }
            }
            Op::Write { path, .. } if later.contains(&path.0) => {
                out.insert(i);
            }
            Op::Unlink { path } => {
                later.insert(path.0.clone());
            }
            Op::Rename { from, .. } => {
                later.insert(from.0.clone());
            }
            Op::Write { path, .. } | Op::Attr { path, .. } | Op::Xattr { path, .. } => {
                later.remove(&path.0);
            }
            _ => {}
        }
    }
    out
}

/// Follow whichever storage peer is primary, forever (until this node becomes primary).
pub fn follow(pool: Arc<Pool>, token: String) {
    let cluster = pool.cfg.cluster.clone().expect("clustered");
    loop {
        if pool.is_primary() {
            std::thread::sleep(Duration::from_secs(1));
            continue;
        }
        for peer in cluster
            .peers
            .iter()
            .filter(|p| p.role == crate::config::PeerRole::Storage)
        {
            match follow_one(&pool, &peer.addr, &peer.node, &token, &cluster.node) {
                Ok(()) => {}
                Err(e) => {
                    if !format!("{e:#}").contains("not primary") {
                        info!("cluster: following {}: {e:#}", peer.node);
                    }
                }
            }
            {
                // A broken resync starts over on the next connection.
                let mut c = pool.cluster.lock();
                c.connected_to = None;
                c.resync = None;
            }
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

/// Count one snapshot entry as rebuilt; a file adds the size it now has here.
fn note_resync_progress(pool: &Pool, op: &Op) {
    let bytes = match op {
        Op::File { path } => {
            let _g = pool.ns.read();
            pool.locate(&path.0)
                .filter(|(_, m)| m.is_file())
                .map(|(_, m)| m.len())
                .unwrap_or(0)
        }
        _ => 0,
    };
    if let Some(r) = pool.cluster.lock().resync.as_mut() {
        r.entries_done += 1;
        r.bytes_done += bytes;
    }
}

fn follow_one(pool: &Pool, addr: &str, peer: &str, token: &str, me: &str) -> Result<()> {
    let mut st = load_state(pool);
    let (mut r, mut w, welcome) = connect(addr, token, me, Kind::Stream, st.log_id, st.applied)?;
    let Msg::Welcome {
        log_id,
        resync,
        head,
    } = welcome
    else {
        bail!("expected welcome")
    };
    let (fr, fw, _) = connect(addr, token, me, Kind::Fetch, 0, 0)?;
    let mut fetcher = Fetcher { r: fr, w: fw };
    info!("cluster: following {peer} ({addr}), primary head {head}, resync {resync}");
    {
        let mut c = pool.cluster.lock();
        c.connected_to = Some(peer.to_string());
        c.primary_head = head;
    }
    // After a machine restart, what was applied but not yet flushed may be gone, and a copy that
    // lost its data can still have the right size and mtime: until this node has replayed up
    // to the head it sees now, every file is fetched whole.
    let boot = boot_id();
    let mut distrust_until = if !st.boot_id.is_empty() && st.boot_id != boot {
        info!(
            "cluster: this machine restarted; re-fetching files changed since seq {}",
            st.applied
        );
        Some(if resync { u64::MAX } else { head })
    } else {
        None
    };
    if resync {
        st = ReplicaState {
            log_id,
            applied: 0,
            boot_id: boot.clone(),
        };
    }
    st.boot_id = boot;
    let mut applied = st.applied;
    {
        let mut c = pool.cluster.lock();
        c.log_id = log_id;
        c.applied = applied;
        c.durable = st.applied;
    }
    // The stream must keep moving: no batch (even an empty keepalive) for 3 lease periods means
    // the primary is gone.
    let lease = pool
        .cfg
        .cluster
        .as_ref()
        .map(|c| c.lease.0)
        .unwrap_or(Duration::from_secs(10));
    r.get_ref().set_read_timeout(Some(lease * 3))?;
    let mut seen: Option<HashSet<PathBuf>> = None;
    let mut last_flush = std::time::Instant::now();
    // Replayed ops are noted like new ones, so what a crash left unflushed is flushed with them.
    let mut unsynced = apply::Unsynced::default();
    let mut acked = (applied, st.applied);
    loop {
        let mut want_flush = false;
        match recv::<Msg>(&mut r)? {
            Msg::SnapBegin { entries, bytes } => {
                seen = Some(HashSet::new());
                pool.cluster.lock().resync = Some(ResyncProgress {
                    entries_total: entries,
                    bytes_total: bytes,
                    ..Default::default()
                });
            }
            Msg::SnapEnd { seq } => {
                let keep = seen.take().unwrap_or_default();
                apply::prune(pool, &keep, &mut unsynced)?;
                applied = seq;
                want_flush = true;
                if distrust_until == Some(u64::MAX) {
                    distrust_until = None;
                }
                pool.cluster.lock().resync = None;
                info!("cluster: resync from {peer} done at seq {seq}");
            }
            Msg::Entries { entries, inline } => {
                check_inline(&inline)?;
                let mut blobs: HashMap<u64, Inline> = HashMap::new();
                for h in inline {
                    let mut data = vec![0u8; h.len as usize];
                    r.read_exact(&mut data)?;
                    if blake3::hash(&data).to_hex().as_str() != h.hash {
                        bail!("inline content of seq {}: hash mismatch", h.seq);
                    }
                    blobs.insert(
                        h.seq,
                        Inline {
                            attr: h.attr,
                            xattrs: h.xattrs,
                            data,
                        },
                    );
                }
                let skip = superseded(&entries, &blobs.keys().copied().collect());
                for (i, e) in entries.iter().enumerate() {
                    if matches!(e.op, Op::Sync) {
                        want_flush = true;
                    }
                    if !skip.contains(&i) {
                        if let Some(s) = seen.as_mut() {
                            s.extend(apply::paths(&e.op));
                        }
                        let trust = match distrust_until {
                            Some(until) => e.seq > until,
                            None => true,
                        };
                        let inl = blobs.remove(&e.seq);
                        if inl.is_some() {
                            pool.cluster.lock().inline_files += 1;
                        } else if matches!(e.op, Op::File { .. }) {
                            pool.cluster.lock().fetched_files += 1;
                        }
                        let t = std::time::Instant::now();
                        apply::apply(pool, &e.op, &mut fetcher, inl, trust, &mut unsynced)
                            .with_context(|| format!("applying seq {} {:?}", e.seq, e.op))?;
                        log::debug!("applied seq {} in {:?}: {:?}", e.seq, t.elapsed(), e.op);
                        if seen.is_some() {
                            note_resync_progress(pool, &e.op);
                        }
                    } else if seen.is_some() {
                        note_resync_progress(pool, &e.op);
                    }
                    if e.seq > 0 {
                        applied = e.seq;
                    }
                }
                if let Some(until) = distrust_until
                    && until != u64::MAX
                    && applied >= until
                {
                    distrust_until = None;
                }
                let mut c = pool.cluster.lock();
                c.applied = applied;
                c.primary_head = c.primary_head.max(applied);
                c.last_heard = crate::pool::now_secs();
            }
            Msg::Refuse { reason } => bail!("{reason}"),
            other => bail!("unexpected {other:?}"),
        }
        // Flush at a `Sync` op (an fsync on the primary waits for it) and at least every
        // DURABLE_EVERY, so the primary can trim its log; never while a resync is half done.
        if seen.is_none()
            && applied > st.applied
            && (want_flush || last_flush.elapsed() >= DURABLE_EVERY)
        {
            flush(pool, &mut unsynced)?;
            st.applied = applied;
            save_state(pool, &st);
            pool.cluster.lock().durable = st.applied;
            last_flush = std::time::Instant::now();
        }
        if (applied, st.applied) != acked && seen.is_none() {
            send(
                &mut w,
                &Msg::Ack {
                    seq: applied,
                    durable: Some(st.applied),
                },
            )?;
            w.flush()?;
            acked = (applied, st.applied);
        }
        if pool.is_primary() {
            if applied > st.applied {
                flush(pool, &mut unsynced)?;
                st.applied = applied;
                save_state(pool, &st);
            }
            return Ok(());
        }
    }
}

/// Make everything this replica applied durable (see `apply::Unsynced`).
fn flush(pool: &Pool, unsynced: &mut apply::Unsynced) -> Result<()> {
    let t = std::time::Instant::now();
    pool.cluster.lock().flushes += 1;
    unsynced.flush(pool)?;
    log::debug!("flushed in {:?}", t.elapsed());
    Ok(())
}
