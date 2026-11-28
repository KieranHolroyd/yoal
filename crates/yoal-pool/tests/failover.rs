//! P2a failover (docs/POOLFS.md §4.2): two storage nodes and a witness. Killing the primary
//! promotes the replica; the old primary returns as a replica; a primary that loses its majority
//! fences itself. Linux, root. Skipped otherwise.

mod common;

use std::fs::{self, File};
use std::time::Duration;

use common::*;

#[test]
fn failover_rejoin_and_fencing() {
    if !root_and_fuse() {
        return;
    }
    let base = tempfile::tempdir().unwrap();
    let (pa, pb, pw) = (free_port(), free_port(), free_port());
    let _w = Witness::start(base.path(), pw);
    let mut a = Node::new(
        base.path(),
        "a",
        "primary",
        pa,
        &[("b", pb, "storage"), ("w", pw, "witness")],
        "",
    );
    let mut b = Node::new(
        base.path(),
        "b",
        "replica",
        pb,
        &[("a", pa, "storage"), ("w", pw, "witness")],
        "",
    );
    a.start();
    b.start();
    a.wait_role("primary", Duration::from_secs(10));
    assert_eq!(b.role(), "replica");
    fs::write(a.mnt().join("before.txt"), b"written on a").unwrap();
    caught_up(&a, &b, Duration::from_secs(10));
    // The primary reports which voters answer its lease polls (the dashboard shows the witness).
    let t = std::time::Instant::now();
    loop {
        let voters = a.status()["cluster"]["voters"].clone();
        let ok = |n: &str| voters[n]["last_ok"].as_u64().unwrap_or(0) > 0;
        if ok("w") && ok("b") {
            break;
        }
        assert!(t.elapsed() < Duration::from_secs(5), "{voters}");
        std::thread::sleep(Duration::from_millis(100));
    }

    // The primary crashes: b gets the witness's vote and its own once a's lease has expired.
    a.kill();
    b.wait_role("primary", Duration::from_secs(20));
    assert_eq!(
        fs::read(b.mnt().join("before.txt")).unwrap(),
        b"written on a",
        "b serves what a had replicated"
    );
    fs::write(b.mnt().join("after.txt"), b"written on b").unwrap();

    // a comes back configured as primary, but epoch and votes belong to b now: it rejoins as a replica.
    a.start();
    a.wait_role("replica", Duration::from_secs(20));
    caught_up(&b, &a, Duration::from_secs(20));
    assert_eq!(
        a.tree(),
        b.tree(),
        "the old primary converged on the new one"
    );
    assert_eq!(
        File::create(a.mnt().join("x")).unwrap_err().raw_os_error(),
        Some(libc::EROFS)
    );

    // b loses both other voters: it must stop taking writes before their promises can expire.
    a.kill();
    drop(_w);
    b.wait_role("fenced", Duration::from_secs(10));
    assert_eq!(
        File::create(b.mnt().join("y")).unwrap_err().raw_os_error(),
        Some(libc::EROFS),
        "fenced: read-only"
    );
    assert_eq!(
        fs::read(b.mnt().join("after.txt")).unwrap(),
        b"written on b",
        "fenced still serves reads"
    );
}
