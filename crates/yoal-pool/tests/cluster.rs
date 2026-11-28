//! P2a replication end to end: a primary and a replica on this host, each with its own tmpfs
//! branches and mount (docs/POOLFS.md §4.1). Linux, root. Skipped otherwise.

mod common;

use std::fs::{self, File};
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

use common::*;

#[test]
fn primary_and_replica_converge() {
    if !root_and_fuse() {
        return;
    }
    let base = tempfile::tempdir().unwrap();
    let (pa, pb) = (free_port(), free_port());
    let mut a = Node::new(base.path(), "a", "primary", pa, &[("b", pb, "storage")], "");
    let mut b = Node::new(base.path(), "b", "replica", pb, &[("a", pa, "storage")], "");
    // Something only the replica has: a full resync must remove it.
    fs::create_dir_all(b.dir.join("bulk/stale")).unwrap();
    fs::write(b.dir.join("bulk/stale/old.txt"), b"stale").unwrap();
    a.start();
    b.start();
    a.wait_role("primary", Duration::from_secs(10));

    let m = a.mnt();
    fs::create_dir_all(m.join("docs/deep/er")).unwrap();
    for i in 0..20 {
        File::create(m.join(format!("docs/f{i}.txt")))
            .unwrap()
            .write_all(format!("file {i}\n").repeat(1000).as_bytes())
            .unwrap();
    }
    let mut big = File::create(m.join("docs/deep/big.bin")).unwrap();
    big.write_all(&vec![7u8; 5 << 20]).unwrap();
    big.sync_all().unwrap();
    drop(big);
    std::os::unix::fs::symlink("f1.txt", m.join("docs/link")).unwrap();
    fs::hard_link(m.join("docs/f2.txt"), m.join("docs/hard")).unwrap();
    fs::set_permissions(m.join("docs/f3.txt"), fs::Permissions::from_mode(0o600)).unwrap();
    std::os::unix::fs::chown(m.join("docs/f4.txt"), Some(1234), Some(5678)).unwrap();
    fs::rename(m.join("docs/f5.txt"), m.join("docs/deep/er/moved.txt")).unwrap();
    fs::remove_file(m.join("docs/f6.txt")).unwrap();
    fs::create_dir(m.join("gone")).unwrap();
    fs::remove_dir(m.join("gone")).unwrap();
    let c = std::ffi::CString::new(m.join("docs/f7.txt").to_str().unwrap()).unwrap();
    assert_eq!(
        unsafe {
            libc::setxattr(
                c.as_ptr(),
                c"user.k".as_ptr(),
                b"v".as_ptr() as *const _,
                1,
                0,
            )
        },
        0
    );

    caught_up(&a, &b, Duration::from_secs(20));
    assert_eq!(b.tree(), a.tree(), "replica branches match the primary's");
    let mut buf = [0u8; 4];
    let rc = std::ffi::CString::new(b.dir.join("fast/docs/f7.txt").to_str().unwrap()).unwrap();
    let rc2 = std::ffi::CString::new(b.dir.join("bulk/docs/f7.txt").to_str().unwrap()).unwrap();
    let n = unsafe {
        libc::getxattr(
            rc.as_ptr(),
            c"user.k".as_ptr(),
            buf.as_mut_ptr() as *mut _,
            4,
        )
    }
    .max(unsafe {
        libc::getxattr(
            rc2.as_ptr(),
            c"user.k".as_ptr(),
            buf.as_mut_ptr() as *mut _,
            4,
        )
    });
    assert_eq!(&buf[..n.max(0) as usize], b"v", "xattr replicated");
    assert!(
        !b.dir.join("bulk/stale").exists(),
        "the full resync pruned what only the replica had"
    );

    // The replica's mount serves reads and refuses writes.
    assert_eq!(
        fs::read_to_string(b.mnt().join("docs/f1.txt")).unwrap(),
        "file 1\n".repeat(1000)
    );
    assert_eq!(
        File::create(b.mnt().join("nope"))
            .unwrap_err()
            .raw_os_error(),
        Some(libc::EROFS)
    );
    assert_eq!(
        fs::remove_file(b.mnt().join("docs/f1.txt"))
            .unwrap_err()
            .raw_os_error(),
        Some(libc::EROFS)
    );

    // A restarted replica resumes from where it was (no resync), and catches up on new changes.
    b.stop();
    fs::write(m.join("docs/while-down.txt"), b"x").unwrap();
    fs::remove_file(m.join("docs/f8.txt")).unwrap();
    b.start();
    caught_up(&a, &b, Duration::from_secs(20));
    assert_eq!(b.tree(), a.tree(), "caught up after a replica restart");

    // A restarted primary has a new log: the replica resyncs and still converges. (b's promise to
    // a outlives a's restart, so a wins the next epoch.)
    a.stop();
    a.start();
    a.wait_role("primary", Duration::from_secs(20));
    fs::write(m.join("docs/after-primary-restart.txt"), b"y").unwrap();
    caught_up(&a, &b, Duration::from_secs(20));
    assert_eq!(b.tree(), a.tree(), "converged after a primary restart");
}
