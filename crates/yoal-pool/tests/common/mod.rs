//! Shared helpers for the multi-node tests: a pool node (own tmpfs branches, mount, config) and a
//! witness, all on this host.
#![allow(dead_code)]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::time::{Duration, Instant};

use serde_json::Value;

pub const BIN: &str = env!("CARGO_BIN_EXE_yoal-pool");

pub fn root_and_fuse() -> bool {
    let ok = unsafe { libc::geteuid() } == 0 && Path::new("/dev/fuse").exists();
    if !ok {
        eprintln!("skipping: needs root and /dev/fuse");
    }
    ok
}

pub fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

pub struct Node {
    pub dir: PathBuf,
    pub name: String,
    child: Option<Child>,
}

impl Node {
    /// `peers`: (name, port, role) of every other node, "storage" or "witness".
    pub fn new(
        base: &Path,
        name: &str,
        role: &str,
        me: u16,
        peers: &[(&str, u16, &str)],
        extra: &str,
    ) -> Node {
        let dir = base.join(name);
        for d in ["fast", "bulk", "mnt", "state"] {
            fs::create_dir_all(dir.join(d)).unwrap();
        }
        for (d, size) in [("fast", "64m"), ("bulk", "256m")] {
            assert!(
                Command::new("mount")
                    .args(["-t", "tmpfs", "-o", &format!("size={size}"), "tmpfs"])
                    .arg(dir.join(d))
                    .status()
                    .unwrap()
                    .success()
            );
        }
        let mut cfg = format!(
            r#"
mount = "{d}/mnt"
state_dir = "{d}/state"
[[branch]]
name = "fast"
path = "{d}/fast"
tier = "fast"
[[branch]]
name = "bulk"
path = "{d}/bulk"
tier = "bulk"
[placement]
min_free = "1MiB"
[tiering]
enabled = false
[cluster]
node = "{name}"
listen = "127.0.0.1:{me}"
token = "test-token"
role = "{role}"
lease = "2s"
{extra}
"#,
            d = dir.display(),
        );
        for (pn, pp, prole) in peers {
            cfg.push_str(&format!(
                "[[cluster.peer]]\nnode = \"{pn}\"\naddr = \"127.0.0.1:{pp}\"\nrole = \"{prole}\"\n"
            ));
        }
        fs::write(dir.join("pool.toml"), cfg).unwrap();
        Node {
            dir,
            name: name.into(),
            child: None,
        }
    }
    pub fn mnt(&self) -> PathBuf {
        self.dir.join("mnt")
    }
    pub fn start(&mut self) {
        let c = Command::new(BIN)
            .args(["mount", "-c"])
            .arg(self.dir.join("pool.toml"))
            .spawn()
            .unwrap();
        self.child = Some(c);
        let t = Instant::now();
        while !(self.dir.join("state/control.sock").exists() && mounted(&self.mnt())) {
            assert!(
                t.elapsed() < Duration::from_secs(10),
                "{} did not mount",
                self.name
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    /// SIGKILL: no clean unmount, no lease handover (a crash).
    pub fn kill(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
            let _ = Command::new("umount").arg("-l").arg(self.mnt()).status();
        }
    }
    pub fn stop(&mut self) {
        if let Some(mut c) = self.child.take() {
            unsafe { libc::kill(c.id() as i32, libc::SIGTERM) };
            let t = Instant::now();
            while c.try_wait().unwrap().is_none() && t.elapsed() < Duration::from_secs(10) {
                std::thread::sleep(Duration::from_millis(50));
            }
            let _ = c.kill();
            let _ = Command::new("umount").arg("-l").arg(self.mnt()).status();
        }
    }
    pub fn status(&self) -> Value {
        let out = Command::new(BIN)
            .args(["status", "-c"])
            .arg(self.dir.join("pool.toml"))
            .output()
            .unwrap();
        serde_json::from_slice(&out.stdout).unwrap_or(Value::Null)
    }
    pub fn role(&self) -> String {
        self.status()["cluster"]["role"]
            .as_str()
            .unwrap_or("")
            .to_string()
    }
    pub fn wait_role(&self, role: &str, within: Duration) {
        let t = Instant::now();
        while self.role() != role {
            assert!(
                t.elapsed() < within,
                "{} did not become {role} (is {})",
                self.name,
                self.role()
            );
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    /// Every entry on this node's branches: path -> (kind, mode, uid, content hash or link target).
    pub fn tree(&self) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        for b in ["fast", "bulk"] {
            let root = self.dir.join(b);
            walk(&root, &root, &mut out);
        }
        out
    }
}

impl Drop for Node {
    fn drop(&mut self) {
        self.stop();
        for d in ["fast", "bulk"] {
            let _ = Command::new("umount").arg(self.dir.join(d)).status();
        }
    }
}

pub struct Witness {
    child: Child,
}

impl Witness {
    pub fn start(base: &Path, port: u16) -> Witness {
        let child = Command::new(BIN)
            .args([
                "witness",
                &format!("127.0.0.1:{port}"),
                "--token",
                "test-token",
                "--state-dir",
            ])
            .arg(base.join("witness"))
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(300));
        Witness { child }
    }
}

impl Drop for Witness {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn mounted(p: &Path) -> bool {
    fs::read_to_string("/proc/mounts")
        .unwrap()
        .lines()
        .any(|l| l.split(' ').nth(1) == Some(p.to_str().unwrap()))
}

fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>) {
    for e in fs::read_dir(dir).unwrap().flatten() {
        let p = e.path();
        let rel = p.strip_prefix(root).unwrap().to_string_lossy().to_string();
        if rel.contains(".yoal-pool-tmp-") {
            continue;
        }
        let m = fs::symlink_metadata(&p).unwrap();
        let what = if m.file_type().is_symlink() {
            format!("link->{}", fs::read_link(&p).unwrap().display())
        } else if m.is_dir() {
            "dir".to_string()
        } else {
            format!(
                "file:{}:nlink{}",
                blake3::hash(&fs::read(&p).unwrap()).to_hex(),
                m.nlink()
            )
        };
        let entry = format!(
            "{what} mode={:o} uid={} gid={}",
            m.mode() & 0o7777,
            m.uid(),
            m.gid()
        );
        out.entry(rel).or_insert(entry);
        if m.is_dir() {
            walk(root, &p, out);
        }
    }
}

/// Wait until `replica` has applied everything `primary` logged (same log, same head).
pub fn caught_up(primary: &Node, replica: &Node, within: Duration) {
    let t = Instant::now();
    loop {
        let (ps, rs) = (primary.status(), replica.status());
        let head = ps["cluster"]["log_head"].as_u64().unwrap_or(0);
        let applied = rs["cluster"]["applied"].as_u64().unwrap_or(0);
        let same_log = ps["cluster"]["log_id"].as_u64().is_some()
            && ps["cluster"]["log_id"] == rs["cluster"]["log_id"];
        if same_log && applied >= head {
            return;
        }
        assert!(
            t.elapsed() < within,
            "{} stuck at {applied} of {head} (same log: {same_log})",
            replica.name
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}
