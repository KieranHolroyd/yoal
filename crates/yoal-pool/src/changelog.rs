//! The primary's change log (docs/POOLFS.md §4.1): sequence-numbered namespace and content ops
//! that replicas apply in order.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::fs::Metadata;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// Entries kept for replicas that are behind; one further behind gets a full resync.
const MAX_ENTRIES: usize = 1 << 20;

/// A path on the wire: a JSON string when it is UTF-8, else `{"hex": "…"}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WirePath(pub PathBuf);

impl Serialize for WirePath {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self.0.to_str() {
            Some(t) => s.serialize_str(t),
            None => {
                let hex: String = self
                    .0
                    .as_os_str()
                    .as_bytes()
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect();
                let mut m = std::collections::BTreeMap::new();
                m.insert("hex", hex);
                m.serialize(s)
            }
        }
    }
}

impl<'de> Deserialize<'de> for WirePath {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Raw {
            S(String),
            H { hex: String },
        }
        Ok(WirePath(match Raw::deserialize(d)? {
            Raw::S(s) => PathBuf::from(s),
            Raw::H { hex } => {
                // Byte-offset slicing below panics on odd lengths and non-ASCII input.
                if hex.len() % 2 != 0 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(serde::de::Error::custom("invalid hex path"));
                }
                let bytes: Result<Vec<u8>, _> = (0..hex.len())
                    .step_by(2)
                    .map(|i| u8::from_str_radix(&hex[i..i + 2], 16))
                    .collect();
                PathBuf::from(OsString::from_vec(bytes.map_err(serde::de::Error::custom)?))
            }
        }))
    }
}

impl From<&std::path::Path> for WirePath {
    fn from(p: &std::path::Path) -> Self {
        WirePath(p.to_path_buf())
    }
}

/// Owner, mode and times of an entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attr {
    pub mode: u32,
    pub uid: u32,
    pub gid: u32,
    pub atime: (i64, i64),
    pub mtime: (i64, i64),
}

impl Attr {
    pub fn of(m: &Metadata) -> Attr {
        Attr {
            mode: m.mode() & 0o7777,
            uid: m.uid(),
            gid: m.gid(),
            atime: (m.atime(), m.atime_nsec()),
            mtime: (m.mtime(), m.mtime_nsec()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Op {
    Mkdir {
        path: WirePath,
        attr: Attr,
    },
    Symlink {
        path: WirePath,
        target: WirePath,
        attr: Attr,
    },
    Mknod {
        path: WirePath,
        mode: u32,
        rdev: u64,
        attr: Attr,
    },
    Link {
        from: WirePath,
        to: WirePath,
    },
    Unlink {
        path: WirePath,
    },
    Rmdir {
        path: WirePath,
    },
    Rename {
        from: WirePath,
        to: WirePath,
    },
    /// Owner, mode and times changed (content changes are `File`).
    Attr {
        path: WirePath,
        attr: Attr,
    },
    /// The file's content may have changed: the replica fetches it as it is now.
    File {
        path: WirePath,
    },
    /// Byte ranges written since the last one, and the size after (sync replicas, D267).
    Write {
        path: WirePath,
        size: u64,
        ranges: Vec<(u64, u64)>,
    },
    /// An xattr was set (`value`) or removed (`None`).
    Xattr {
        path: WirePath,
        name: Vec<u8>,
        value: Option<Vec<u8>>,
    },
    /// Make everything applied so far durable (an `fsync` on the primary): the replica flushes
    /// its branches and acknowledges the sequence as durable.
    Sync,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    pub seq: u64,
    pub op: Op,
}

#[derive(Debug)]
struct Inner {
    /// Sequence number of `entries[0]` (entries are contiguous).
    start: u64,
    entries: VecDeque<Entry>,
    /// The next sequence number to assign.
    next: u64,
    /// Highest acknowledged sequence per replica.
    acks: HashMap<String, Pos>,
}

/// A replica's acknowledged position: applied (visible, maybe only in its page cache) and
/// durable (flushed to its disks). A replica restarts from `durable`, so the log keeps
/// everything after the lowest durable position.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Pos {
    pub applied: u64,
    pub durable: u64,
}

/// Where a replica is, as the primary sees it.
#[derive(Debug, Clone, Serialize)]
pub struct ReplicaLag {
    pub node: String,
    pub acked: u64,
    pub durable: u64,
    pub behind_ops: u64,
}

#[derive(Debug)]
pub struct Log {
    /// Identifies this log instance; a replica that last followed another must resync.
    pub id: u64,
    inner: Mutex<Inner>,
    cond: Condvar,
}

/// What a replica asks for and what it gets.
pub enum Since {
    Entries(Vec<Entry>),
    /// The replica is behind the start of the log: it needs a full resync.
    TooOld,
}

impl Log {
    pub fn new() -> Log {
        let id = {
            let mut b = [0u8; 8];
            let t = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default();
            b.copy_from_slice(
                &blake3::hash(format!("{}-{}", t.as_nanos(), std::process::id()).as_bytes())
                    .as_bytes()[..8],
            );
            u64::from_le_bytes(b) | 1
        };
        Log {
            id,
            inner: Mutex::new(Inner {
                start: 1,
                entries: VecDeque::new(),
                next: 1,
                acks: HashMap::new(),
            }),
            cond: Condvar::new(),
        }
    }

    pub fn append(&self, op: Op) -> u64 {
        let mut i = self.inner.lock();
        let seq = i.next;
        i.next += 1;
        i.entries.push_back(Entry { seq, op });
        if i.entries.len() > MAX_ENTRIES {
            i.entries.pop_front();
            i.start += 1;
        }
        drop(i);
        self.cond.notify_all();
        seq
    }

    /// The last assigned sequence number (0 = none yet).
    pub fn head(&self) -> u64 {
        self.inner.lock().next - 1
    }

    /// Entries after `after`, waiting up to `wait` for at least one.
    pub fn since(&self, after: u64, max: usize, wait: Duration) -> Since {
        let mut i = self.inner.lock();
        let deadline = Instant::now() + wait;
        loop {
            if after + 1 < i.start {
                return Since::TooOld;
            }
            if i.next - 1 > after {
                let skip = (after + 1 - i.start) as usize;
                return Since::Entries(i.entries.iter().skip(skip).take(max).cloned().collect());
            }
            if self.cond.wait_until(&mut i, deadline).timed_out() {
                return Since::Entries(Vec::new());
            }
        }
    }

    pub fn ack(&self, node: &str, applied: u64, durable: u64) {
        let mut i = self.inner.lock();
        let e = i.acks.entry(node.to_string()).or_default();
        e.applied = e.applied.max(applied);
        e.durable = e.durable.max(durable.min(e.applied));
        // Trim what every known replica has on disk.
        let min = i.acks.values().map(|p| p.durable).min().unwrap_or(0);
        while i.entries.front().map(|e| e.seq <= min).unwrap_or(false) {
            i.entries.pop_front();
            i.start += 1;
        }
        drop(i);
        self.cond.notify_all();
    }

    /// Forget a replica's position (it disconnected for good, or was removed).
    pub fn register(&self, node: &str, at: u64) {
        let mut i = self.inner.lock();
        i.acks.insert(
            node.to_string(),
            Pos {
                applied: at,
                durable: at,
            },
        );
    }

    /// Wait until every node in `nodes` has acknowledged `seq` as applied (or, with `durable`,
    /// as on disk). Returns the nodes that did not within `timeout`.
    pub fn wait_acked(
        &self,
        seq: u64,
        nodes: &[String],
        timeout: Duration,
        durable: bool,
    ) -> Vec<String> {
        // `timeout` bounds the time without progress: a replica whose acknowledgements keep
        // moving is busy, not gone, and is waited for.
        let at = |i: &Inner, n: &String| {
            i.acks
                .get(n)
                .map(|p| if durable { p.durable } else { p.applied })
                .unwrap_or(0)
        };
        let mut i = self.inner.lock();
        let mut deadline = Instant::now() + timeout;
        let mut seen: Vec<u64> = nodes.iter().map(|n| at(&i, n)).collect();
        loop {
            let missing: Vec<String> = nodes.iter().filter(|n| at(&i, n) < seq).cloned().collect();
            if missing.is_empty() {
                return missing;
            }
            let now: Vec<u64> = nodes.iter().map(|n| at(&i, n)).collect();
            if now != seen {
                seen = now;
                deadline = Instant::now() + timeout;
            }
            if self.cond.wait_until(&mut i, deadline).timed_out() {
                return missing;
            }
        }
    }

    pub fn lags(&self) -> Vec<ReplicaLag> {
        let i = self.inner.lock();
        let head = i.next - 1;
        let mut v: Vec<ReplicaLag> = i
            .acks
            .iter()
            .map(|(n, a)| ReplicaLag {
                node: n.clone(),
                acked: a.applied,
                durable: a.durable,
                behind_ops: head.saturating_sub(a.applied),
            })
            .collect();
        v.sort_by(|a, b| a.node.cmp(&b.node));
        v
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> WirePath {
        WirePath(PathBuf::from(s))
    }

    #[test]
    fn appends_streams_and_trims() {
        let log = Log::new();
        log.register("b", 0);
        for i in 0..5 {
            log.append(Op::File {
                path: p(&format!("f{i}")),
            });
        }
        let Since::Entries(e) = log.since(2, 10, Duration::ZERO) else {
            panic!()
        };
        assert_eq!(e.iter().map(|e| e.seq).collect::<Vec<_>>(), [3, 4, 5]);
        log.ack("b", 4, 2);
        assert!(
            matches!(log.since(2, 10, Duration::ZERO), Since::Entries(_)),
            "kept above the durable position"
        );
        assert!(
            matches!(log.since(1, 10, Duration::ZERO), Since::TooOld),
            "trimmed up to the durable position"
        );
        log.ack("b", 4, 4);
        assert!(
            matches!(log.since(1, 10, Duration::ZERO), Since::TooOld),
            "trimmed below the ack"
        );
        let Since::Entries(e) = log.since(4, 10, Duration::ZERO) else {
            panic!()
        };
        assert_eq!(e.len(), 1);
        assert_eq!(log.lags()[0].behind_ops, 1);
    }

    #[test]
    fn waits_for_acks() {
        let log = std::sync::Arc::new(Log::new());
        log.register("b", 0);
        let seq = log.append(Op::Unlink { path: p("x") });
        let l2 = log.clone();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            l2.ack("b", seq, 0);
            std::thread::sleep(Duration::from_millis(50));
            l2.ack("b", seq, seq);
        });
        assert!(
            log.wait_acked(seq, &["b".into()], Duration::from_secs(5), false)
                .is_empty()
        );
        assert!(
            log.wait_acked(seq, &["b".into()], Duration::from_secs(5), true)
                .is_empty()
        );
        t.join().unwrap();
        assert_eq!(
            log.wait_acked(seq + 1, &["b".into()], Duration::from_millis(20), false),
            ["b"]
        );
    }

    #[test]
    fn paths_round_trip_including_non_utf8() {
        let raw = PathBuf::from(OsString::from_vec(vec![b'a', 0xff, b'b']));
        let e = Entry {
            seq: 1,
            op: Op::Rename {
                from: WirePath(raw.clone()),
                to: p("plain"),
            },
        };
        let back: Entry = serde_json::from_str(&serde_json::to_string(&e).unwrap()).unwrap();
        assert_eq!(back, e);
    }

    #[test]
    fn malformed_hex_paths_are_errors_not_panics() {
        for bad in [r#"{"hex":"abc"}"#, r#"{"hex":"é1"}"#, r#"{"hex":"zz"}"#] {
            assert!(
                serde_json::from_str::<WirePath>(bad).is_err(),
                "rejects {bad}"
            );
        }
        let ok: WirePath = serde_json::from_str(r#"{"hex":"61ff62"}"#).unwrap();
        assert_eq!(
            ok.0,
            PathBuf::from(OsString::from_vec(vec![b'a', 0xff, b'b']))
        );
    }
}
