//! Integration tests: mount a real pool over two small tmpfs branches and exercise it.
//! Linux only, as root (FUSE with allow_other, tmpfs mounts). Skipped otherwise.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::time::{Duration, Instant};

use serde_json::Value;

const BIN: &str = env!("CARGO_BIN_EXE_yoal-pool");

struct Rig {
    base: tempfile::TempDir,
    child: Option<Child>,
}

impl Rig {
    fn fast(&self) -> PathBuf {
        self.base.path().join("fast")
    }
    fn bulk(&self) -> PathBuf {
        self.base.path().join("bulk")
    }
    fn mnt(&self) -> PathBuf {
        self.base.path().join("mnt")
    }
    fn cfg(&self) -> PathBuf {
        self.base.path().join("pool.toml")
    }

    /// Two tmpfs branches (fast 64 MiB, bulk 256 MiB) and a config; `extra` is appended.
    fn new(extra: &str) -> Option<Rig> {
        if unsafe { libc::geteuid() } != 0 || !Path::new("/dev/fuse").exists() {
            eprintln!("skipping: needs root and /dev/fuse");
            return None;
        }
        let base = tempfile::tempdir().unwrap();
        let rig = Rig { base, child: None };
        for (d, size) in [(rig.fast(), "64m"), (rig.bulk(), "256m")] {
            fs::create_dir_all(&d).unwrap();
            let ok = Command::new("mount")
                .args(["-t", "tmpfs", "-o", &format!("size={size}"), "tmpfs"])
                .arg(&d)
                .status()
                .unwrap();
            assert!(ok.success());
        }
        fs::create_dir_all(rig.mnt()).unwrap();
        let cfg = format!(
            r#"
mount = "{mnt}"
state_dir = "{state}"
threads = 4
[[branch]]
name = "fast"
path = "{fast}"
tier = "fast"
[[branch]]
name = "bulk"
path = "{bulk}"
tier = "bulk"
[placement]
min_free = "1MiB"
[tiering]
interval = "1h"
min_residency = "0s"
mover_rate = "0"
{extra}
"#,
            mnt = rig.mnt().display(),
            state = rig.base.path().join("state").display(),
            fast = rig.fast().display(),
            bulk = rig.bulk().display(),
        );
        fs::write(rig.cfg(), cfg).unwrap();
        Some(rig)
    }

    fn mount(&mut self) {
        let child = Command::new(BIN)
            .args(["mount", "-c"])
            .arg(self.cfg())
            .spawn()
            .unwrap();
        self.child = Some(child);
        let sock = self.base.path().join("state/control.sock");
        let t = Instant::now();
        while !(sock.exists() && is_mounted(&self.mnt())) {
            assert!(t.elapsed() < Duration::from_secs(10), "pool did not mount");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn unmount(&mut self) {
        if let Some(mut c) = self.child.take() {
            unsafe { libc::kill(c.id() as i32, libc::SIGTERM) };
            let t = Instant::now();
            while c.try_wait().unwrap().is_none() {
                if t.elapsed() > Duration::from_secs(10) {
                    let _ = c.kill();
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let _ = Command::new("umount").arg("-l").arg(self.mnt()).status();
        }
    }

    fn ctl(&self, cmd: &str) -> Value {
        let out = Command::new(BIN)
            .args([cmd, "-c"])
            .arg(self.cfg())
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{cmd}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.unmount();
        for d in [self.fast(), self.bulk()] {
            let _ = Command::new("umount").arg(&d).status();
        }
    }
}

fn kernel_at_least(major: u32, minor: u32) -> bool {
    let rel = fs::read_to_string("/proc/sys/kernel/osrelease").unwrap();
    let mut it = rel
        .trim()
        .split(|c: char| !c.is_ascii_digit())
        .filter_map(|x| x.parse::<u32>().ok());
    let (a, b) = (it.next().unwrap_or(0), it.next().unwrap_or(0));
    (a, b) >= (major, minor)
}

fn is_mounted(p: &Path) -> bool {
    fs::read_to_string("/proc/mounts")
        .unwrap()
        .lines()
        .any(|l| l.split(' ').nth(1) == Some(p.to_str().unwrap()))
}

fn write(p: &Path, data: &[u8]) {
    let mut f = File::create(p).unwrap();
    f.write_all(data).unwrap();
    f.sync_all().unwrap();
}

fn pattern(n: usize, seed: u8) -> Vec<u8> {
    (0..n)
        .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
        .collect()
}

#[test]
fn namespace_operations() {
    let Some(mut rig) = Rig::new("") else { return };
    // A file that existed on the bulk branch before mounting is part of the pool.
    fs::create_dir_all(rig.bulk().join("old/dir")).unwrap();
    write(&rig.bulk().join("old/dir/legacy.txt"), b"from before");
    rig.mount();
    let m = rig.mnt();

    // Passthrough needs Linux >= 6.9; older kernels must fall back to daemon I/O and still work.
    assert_eq!(
        rig.ctl("status")["passthrough"],
        kernel_at_least(6, 9),
        "passthrough state matches the kernel"
    );
    assert_eq!(
        fs::read(m.join("old/dir/legacy.txt")).unwrap(),
        b"from before"
    );

    // New files go to the fast tier; their parent directories are cloned there.
    fs::create_dir_all(m.join("a/b/c")).unwrap();
    write(&m.join("a/b/c/new.bin"), &pattern(3 << 20, 1));
    assert!(rig.fast().join("a/b/c/new.bin").exists());
    assert_eq!(
        fs::read(m.join("a/b/c/new.bin")).unwrap(),
        pattern(3 << 20, 1)
    );
    write(&m.join("old/dir/added.txt"), b"x");
    assert!(
        rig.fast().join("old/dir/added.txt").exists(),
        "parent chain cloned onto fast"
    );

    // Union listing across branches.
    let mut names: Vec<_> = fs::read_dir(m.join("old/dir"))
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    names.sort();
    assert_eq!(names, ["added.txt", "legacy.txt"]);

    // Append, overwrite in place, truncate.
    let p = m.join("a/log.txt");
    write(&p, b"one\n");
    OpenOptions::new()
        .append(true)
        .open(&p)
        .unwrap()
        .write_all(b"two\n")
        .unwrap();
    assert_eq!(fs::read_to_string(&p).unwrap(), "one\ntwo\n");
    let mut f = OpenOptions::new().read(true).write(true).open(&p).unwrap();
    f.seek(SeekFrom::Start(0)).unwrap();
    f.write_all(b"ONE").unwrap();
    drop(f);
    assert_eq!(fs::read_to_string(&p).unwrap(), "ONE\ntwo\n");
    OpenOptions::new()
        .write(true)
        .open(&p)
        .unwrap()
        .set_len(3)
        .unwrap();
    assert_eq!(fs::read_to_string(&p).unwrap(), "ONE");
    File::create(&p).unwrap(); // O_TRUNC
    assert_eq!(fs::metadata(&p).unwrap().len(), 0);

    // chmod, ownership and times survive.
    fs::set_permissions(&p, fs::Permissions::from_mode(0o640)).unwrap();
    assert_eq!(fs::metadata(&p).unwrap().mode() & 0o777, 0o640);
    std::os::unix::fs::chown(&p, Some(1234), Some(5678)).unwrap();
    let md = fs::metadata(&p).unwrap();
    assert_eq!((md.uid(), md.gid()), (1234, 5678));

    // xattrs pass through to the backing file.
    let cp = std::ffi::CString::new(p.to_str().unwrap()).unwrap();
    let (k, v) = (c"user.yoal", b"hello");
    assert_eq!(
        unsafe { libc::setxattr(cp.as_ptr(), k.as_ptr(), v.as_ptr() as *const _, v.len(), 0) },
        0
    );
    let mut buf = [0u8; 16];
    let n = unsafe {
        libc::getxattr(
            cp.as_ptr(),
            k.as_ptr(),
            buf.as_mut_ptr() as *mut _,
            buf.len(),
        )
    };
    assert_eq!(&buf[..n as usize], v);
    assert_eq!(unsafe { libc::removexattr(cp.as_ptr(), k.as_ptr()) }, 0);

    // Symlinks and hard links.
    std::os::unix::fs::symlink("log.txt", m.join("a/link")).unwrap();
    assert_eq!(
        fs::read_link(m.join("a/link")).unwrap(),
        PathBuf::from("log.txt")
    );
    fs::hard_link(m.join("a/b/c/new.bin"), m.join("a/b/c/hard.bin")).unwrap();
    assert_eq!(fs::metadata(m.join("a/b/c/hard.bin")).unwrap().nlink(), 2);

    // Rename a file across directories that exist on different branches.
    fs::rename(m.join("a/b/c/new.bin"), m.join("old/dir/moved.bin")).unwrap();
    assert!(!m.join("a/b/c/new.bin").exists());
    assert_eq!(
        fs::read(m.join("old/dir/moved.bin")).unwrap(),
        pattern(3 << 20, 1)
    );
    // Rename onto an existing file replaces it, even when it lives on the other branch.
    fs::rename(m.join("old/dir/moved.bin"), m.join("old/dir/legacy.txt")).unwrap();
    assert_eq!(
        fs::read(m.join("old/dir/legacy.txt")).unwrap(),
        pattern(3 << 20, 1)
    );
    assert!(
        !rig.bulk().join("old/dir/legacy.txt").exists(),
        "replaced copy on bulk removed"
    );
    // Rename a directory that exists on both branches.
    fs::rename(m.join("old"), m.join("renamed")).unwrap();
    assert!(m.join("renamed/dir/legacy.txt").exists() && m.join("renamed/dir/added.txt").exists());
    assert!(!m.join("old").exists());

    // Errors are POSIX ones.
    assert_eq!(
        fs::remove_dir(m.join("renamed"))
            .unwrap_err()
            .raw_os_error(),
        Some(libc::ENOTEMPTY)
    );
    assert_eq!(
        fs::read(m.join("nope")).unwrap_err().raw_os_error(),
        Some(libc::ENOENT)
    );
    assert_eq!(
        fs::create_dir(m.join("a")).unwrap_err().raw_os_error(),
        Some(libc::EEXIST)
    );

    // Delete everything and the union is empty again.
    fs::remove_dir_all(m.join("renamed")).unwrap();
    fs::remove_dir_all(m.join("a")).unwrap();
    assert_eq!(fs::read_dir(&m).unwrap().count(), 0);
    assert!(!rig.bulk().join("old").exists() && !rig.fast().join("old").exists());

    // statfs is the sum of the branches (64 + 256 MiB of tmpfs).
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    let c = std::ffi::CString::new(m.to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::statvfs(c.as_ptr(), &mut st) }, 0);
    let total = st.f_blocks as u64 * st.f_frsize as u64;
    assert!((300 << 20..=330 << 20).contains(&total), "total {total}");
}

#[test]
fn promotes_hot_files_and_keeps_inode() {
    let Some(mut rig) = Rig::new("") else { return };
    fs::create_dir_all(rig.bulk().join("media")).unwrap();
    write(&rig.bulk().join("media/hot.bin"), &pattern(5 << 20, 7));
    write(&rig.bulk().join("media/once.bin"), &pattern(1 << 20, 8));
    rig.mount();
    let m = rig.mnt();
    let ino = fs::metadata(m.join("media/hot.bin")).unwrap().ino();
    for _ in 0..2 {
        let mut s = Vec::new();
        File::open(m.join("media/hot.bin"))
            .unwrap()
            .read_to_end(&mut s)
            .unwrap();
    }
    File::open(m.join("media/once.bin")).unwrap();

    let plan = rig.ctl("plan");
    let moves = plan["moves"].as_array().unwrap();
    assert_eq!(
        moves.len(),
        1,
        "only the twice-opened file is promoted: {plan}"
    );
    assert_eq!(moves[0]["path"], "media/hot.bin");

    let r = rig.ctl("move");
    assert_eq!(r["moved"], 1);
    assert!(
        rig.fast().join("media/hot.bin").exists() && !rig.bulk().join("media/hot.bin").exists()
    );
    assert_eq!(
        fs::read(m.join("media/hot.bin")).unwrap(),
        pattern(5 << 20, 7)
    );
    assert_eq!(
        fs::metadata(m.join("media/hot.bin")).unwrap().ino(),
        ino,
        "inode survives a move"
    );
    assert!(
        rig.bulk().join("media/once.bin").exists(),
        "a single open does not promote"
    );
}

#[test]
fn never_moves_an_open_file() {
    let Some(mut rig) = Rig::new("") else { return };
    write(&rig.bulk().join("busy.bin"), &pattern(1 << 20, 3));
    rig.mount();
    let m = rig.mnt();
    File::open(m.join("busy.bin")).unwrap();
    let held = File::open(m.join("busy.bin")).unwrap(); // second open: hot, and still open
    assert_eq!(rig.ctl("move")["moved"], 0);
    assert!(rig.bulk().join("busy.bin").exists());
    drop(held);
    std::thread::sleep(Duration::from_millis(200)); // release is asynchronous
    assert_eq!(rig.ctl("move")["moved"], 1);
    assert!(rig.fast().join("busy.bin").exists());
}

#[test]
fn demotes_coldest_when_fast_fills() {
    let Some(mut rig) = Rig::new("") else { return };
    rig.mount();
    let m = rig.mnt();
    // 7 × 8 MiB = 56 MiB on a 64 MiB fast branch: ~88 % full, above the 85 % watermark.
    for i in 0..7 {
        write(&m.join(format!("f{i}.bin")), &pattern(8 << 20, i as u8));
    }
    for i in 0..7 {
        assert!(
            rig.fast().join(format!("f{i}.bin")).exists(),
            "f{i} placed on fast"
        );
    }
    // Make f6 hot so it stays.
    for _ in 0..3 {
        File::open(m.join("f6.bin")).unwrap();
    }
    let r = rig.ctl("move");
    let moved = r["moved"].as_u64().unwrap();
    assert!(moved >= 2, "needs ~18 % of 64 MiB out: {r}");
    let status = rig.ctl("status");
    let fast = &status["branches"][0];
    assert!(
        fast["used_pct"].as_f64().unwrap() <= 70.5,
        "fast at or below the low watermark: {status}"
    );
    assert!(
        rig.fast().join("f6.bin").exists(),
        "the hot file stays on fast"
    );
    for i in 0..7 {
        assert_eq!(
            fs::read(m.join(format!("f{i}.bin"))).unwrap(),
            pattern(8 << 20, i as u8),
            "f{i} intact"
        );
    }
}

#[test]
fn recovers_an_interrupted_move() {
    let Some(mut rig) = Rig::new("") else { return };
    // Simulate a crash after the rename into place but before the source was unlinked:
    // identical copies on both branches, a temp file, and the journal entry.
    write(&rig.bulk().join("dup.bin"), &pattern(1 << 20, 9));
    fs::copy(rig.bulk().join("dup.bin"), rig.fast().join("dup.bin")).unwrap();
    write(&rig.fast().join(".yoal-pool-tmp-crash"), b"partial");
    let moves = rig.base.path().join("state/moves");
    fs::create_dir_all(&moves).unwrap();
    // The journal's temp path is relative to the destination branch.
    let j =
        serde_json::json!({ "rel": "dup.bin", "from": 1, "to": 0, "tmp": ".yoal-pool-tmp-crash" });
    fs::write(moves.join("crash.json"), j.to_string()).unwrap();
    // And a hand-made conflict: different contents on the two branches.
    write(&rig.fast().join("conflict.txt"), b"older");
    std::thread::sleep(Duration::from_millis(20));
    write(&rig.bulk().join("conflict.txt"), b"newer");

    let out = Command::new(BIN)
        .args(["fsck", "-c"])
        .arg(rig.cfg())
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        rig.fast().join("dup.bin").exists() && !rig.bulk().join("dup.bin").exists(),
        "identical duplicate resolved"
    );
    assert!(!rig.fast().join(".yoal-pool-tmp-crash").exists());
    assert_eq!(
        fs::read(rig.bulk().join("conflict.txt")).unwrap(),
        b"newer",
        "the newer copy is kept"
    );
    let kept: Vec<_> = fs::read_dir(rig.fast())
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert!(
        kept.iter()
            .any(|n| n.starts_with("conflict.txt.yoal-pool-conflict-")),
        "older copy renamed, not deleted: {kept:?}"
    );

    rig.mount();
    assert_eq!(
        fs::read(rig.mnt().join("dup.bin")).unwrap(),
        pattern(1 << 20, 9)
    );
    assert_eq!(fs::read(rig.mnt().join("conflict.txt")).unwrap(), b"newer");
}

#[test]
fn direct_and_buffered_opens_coexist() {
    for mode in ["passthrough", "honor"] {
        direct_and_buffered(mode);
    }
}

fn direct_and_buffered(mode: &str) {
    use std::os::unix::fs::{FileExt, OpenOptionsExt};
    let Some(mut rig) = Rig::new("") else { return };
    let cfg = fs::read_to_string(rig.cfg()).unwrap().replace(
        "threads = 4",
        &format!("threads = 4\ndirect_io = \"{mode}\""),
    );
    fs::write(rig.cfg(), cfg).unwrap();
    rig.mount();
    let p = rig.mnt().join("db.dat");
    write(&p, &vec![0u8; 1 << 20]);
    // An aligned buffer for O_DIRECT.
    let layout = std::alloc::Layout::from_size_align(4096, 4096).unwrap();
    let buf = unsafe { std::slice::from_raw_parts_mut(std::alloc::alloc_zeroed(layout), 4096) };
    buf.fill(0xAB);
    let direct = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_DIRECT)
        .open(&p)
        .unwrap();
    direct.write_all_at(buf, 8192).unwrap();
    let rl = std::alloc::Layout::from_size_align(4096, 4096).unwrap();
    let rb = unsafe { std::slice::from_raw_parts_mut(std::alloc::alloc_zeroed(rl), 4096) };
    direct.read_exact_at(rb, 8192).unwrap();
    assert!(
        rb.iter().all(|&b| b == 0xAB),
        "O_DIRECT read back through the daemon"
    );
    unsafe { std::alloc::dealloc(rb.as_mut_ptr(), rl) };
    // A buffered open of the same file while the O_DIRECT one is live: unaligned I/O must work.
    let plain = OpenOptions::new().read(true).write(true).open(&p).unwrap();
    plain.write_all_at(b"xyz", 1).unwrap();
    plain.sync_all().unwrap();
    let mut got = [0u8; 4];
    plain.read_exact_at(&mut got, 0).unwrap();
    assert_eq!(&got, b"\0xyz");
    let mut chunk = [0u8; 16];
    plain.read_exact_at(&mut chunk, 8192).unwrap();
    assert!(
        chunk.iter().all(|&b| b == 0xAB),
        "the O_DIRECT write is visible to the buffered open"
    );
    drop((direct, plain));
    unsafe { std::alloc::dealloc(buf.as_mut_ptr(), layout) };
    // And the other order: buffered first, then O_DIRECT reuses the buffered backing.
    let plain = OpenOptions::new().read(true).write(true).open(&p).unwrap();
    let direct = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_DIRECT)
        .open(&p)
        .unwrap();
    plain.write_all_at(b"Q", 0).unwrap();
    let mut one = [0u8; 1];
    direct.read_exact_at(&mut one, 0).unwrap_or(()); // may need alignment; only must not hang
    drop((direct, plain));
    assert_eq!(fs::read(&p).unwrap()[0], b'Q');
}

#[test]
fn drains_a_branch_onto_the_others() {
    let Some(mut rig) = Rig::new("") else { return };
    // Everything starts on the fast branch, which is leaving the pool.
    let f = rig.fast();
    fs::create_dir_all(f.join("docs/deep")).unwrap();
    fs::create_dir_all(f.join("empty-only-here")).unwrap();
    write(&f.join("top.bin"), &pattern(3 << 20, 1));
    write(&f.join("docs/deep/a.txt"), b"alpha");
    write(&f.join("busy.bin"), b"held open");
    std::os::unix::fs::symlink("docs/deep/a.txt", f.join("link")).unwrap();
    fs::hard_link(f.join("top.bin"), f.join("docs/top-again.bin")).unwrap();
    let fifo =
        std::ffi::CString::new(f.join("pipe").into_os_string().into_encoded_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o640) }, 0);
    let cfg = fs::read_to_string(rig.cfg()).unwrap().replacen(
        "tier = \"fast\"",
        "tier = \"fast\"\ndrain = true",
        1,
    );
    fs::write(rig.cfg(), cfg).unwrap();
    rig.mount();
    let m = rig.mnt();
    let held = File::open(m.join("busy.bin")).unwrap();
    let ino = fs::metadata(m.join("top.bin")).unwrap().ino();

    let drain = |rig: &Rig| rig.ctl("status")["branches"][0]["drain"].clone();
    let t = Instant::now();
    loop {
        let d = drain(&rig);
        if d["remaining_entries"] == 1 {
            assert!(d["blocked"].to_string().contains("busy.bin: open"), "{d}");
            assert_eq!(d["done"], false);
            break;
        }
        assert!(t.elapsed() < Duration::from_secs(20), "drain stalled: {d}");
        std::thread::sleep(Duration::from_millis(200));
    }
    // New files never land on a draining branch.
    write(&m.join("new.txt"), b"new");
    assert!(rig.bulk().join("new.txt").exists());
    drop(held);
    let t = Instant::now();
    while drain(&rig)["done"] != true {
        assert!(
            t.elapsed() < Duration::from_secs(20),
            "drain stalled: {}",
            drain(&rig)
        );
        std::thread::sleep(Duration::from_millis(200));
    }
    let mut left = Vec::new();
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        for e in fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            if p.symlink_metadata().unwrap().is_dir() {
                walk(&p, out);
            } else {
                out.push(p);
            }
        }
    }
    walk(&f, &mut left);
    assert!(left.is_empty(), "nothing but directories stays: {left:?}");
    let b = rig.bulk();
    assert!(
        b.join("empty-only-here").is_dir(),
        "an empty directory is kept"
    );
    assert_eq!(fs::read(b.join("top.bin")).unwrap(), pattern(3 << 20, 1));
    assert_eq!(
        fs::metadata(b.join("top.bin")).unwrap().ino(),
        fs::metadata(b.join("docs/top-again.bin")).unwrap().ino(),
        "hard links stay linked"
    );
    assert_eq!(
        fs::read_link(b.join("link")).unwrap(),
        Path::new("docs/deep/a.txt")
    );
    use std::os::unix::fs::FileTypeExt;
    assert!(
        fs::symlink_metadata(b.join("pipe"))
            .unwrap()
            .file_type()
            .is_fifo()
    );
    // Through the mount nothing changed.
    assert_eq!(fs::read(m.join("link")).unwrap(), b"alpha");
    assert_eq!(fs::read(m.join("busy.bin")).unwrap(), b"held open");
    assert_eq!(fs::metadata(m.join("top.bin")).unwrap().ino(), ino);
    // The hard-linked pair moves as one.
    assert_eq!(rig.ctl("status")["mover"]["drained"], 5);
}
