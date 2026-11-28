//! P2a synchronous replication (D262, D267): when fsync or close returns on the primary, the
//! sync replica already has the bytes on disk; an unreachable sync replica is demoted to async
//! instead of blocking writers, and promoted back once it has caught up. Linux, root.

mod common;

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::FileExt;
use std::path::Path;
use std::time::{Duration, Instant};

use common::*;

/// The replica's copy, from whichever branch holds it.
fn replica_copy(b: &Node, rel: &str) -> Option<Vec<u8>> {
    ["fast", "bulk"]
        .iter()
        .find_map(|br| fs::read(b.dir.join(br).join(rel)).ok())
}

#[test]
fn sync_replica_has_data_when_fsync_returns() {
    if !root_and_fuse() {
        return;
    }
    let base = tempfile::tempdir().unwrap();
    let (pa, pb, pw) = (free_port(), free_port(), free_port());
    let _w = Witness::start(base.path(), pw);
    let sync = "sync_timeout = \"1s\"";
    let mut a = Node::new(
        base.path(),
        "a",
        "primary",
        pa,
        &[("w", pw, "witness")],
        sync,
    );
    // b is a sync replica of a: declared in a's peer list with mode = "sync".
    let cfg = fs::read_to_string(a.dir.join("pool.toml")).unwrap()
        + &format!(
            "[[cluster.peer]]\nnode = \"b\"\naddr = \"127.0.0.1:{pb}\"\nrole = \"storage\"\nmode = \"sync\"\n"
        );
    fs::write(a.dir.join("pool.toml"), cfg).unwrap();
    let mut b = Node::new(
        base.path(),
        "b",
        "replica",
        pb,
        &[("a", pa, "storage"), ("w", pw, "witness")],
        sync,
    );
    a.start();
    b.start();
    a.wait_role("primary", Duration::from_secs(10));
    assert_eq!(
        a.status()["passthrough"],
        false,
        "sync pools write through the daemon (D267)"
    );
    caught_up(&a, &b, Duration::from_secs(10));

    // fsync returns only after b has the bytes: no waiting here.
    let p = a.mnt().join("db.dat");
    let mut f = OpenOptions::new()
        .create(true)
        .truncate(true)
        .read(true)
        .write(true)
        .open(&p)
        .unwrap();
    f.write_all(&vec![1u8; 4 << 20]).unwrap();
    f.sync_all().unwrap();
    assert_eq!(
        replica_copy(&b, "db.dat").as_deref(),
        Some(&vec![1u8; 4 << 20][..]),
        "on b when fsync returned"
    );
    // An overwrite in the middle ships only that range, in place.
    f.write_all_at(b"middle!", 2 << 20).unwrap();
    f.sync_data().unwrap();
    let got = replica_copy(&b, "db.dat").unwrap();
    assert_eq!(&got[2 << 20..(2 << 20) + 7], b"middle!");
    assert_eq!(got.len(), 4 << 20);
    drop(f);
    // close-after-write waits too.
    fs::write(a.mnt().join("closed.txt"), b"on close").unwrap();
    assert_eq!(
        replica_copy(&b, "closed.txt").as_deref(),
        Some(&b"on close"[..]),
        "on b when close returned"
    );
    // And namespace ops.
    fs::create_dir(a.mnt().join("newdir")).unwrap();
    assert!(Path::new(&b.dir.join("fast/newdir")).exists() || b.dir.join("bulk/newdir").exists());

    // b goes away: fsync must not hang; b is marked degraded.
    b.kill();
    let t = Instant::now();
    let f = OpenOptions::new().write(true).open(&p).unwrap();
    f.write_all_at(b"while b is down", 0).unwrap();
    f.sync_all().unwrap();
    drop(f);
    assert!(
        t.elapsed() < Duration::from_secs(5),
        "fsync returned after the sync timeout, not never"
    );
    let st = a.status();
    assert_eq!(st["cluster"]["degraded"], serde_json::json!(["b"]), "{st}");

    // b returns and catches up; it is synchronous again.
    b.start();
    caught_up(&a, &b, Duration::from_secs(20));
    let t = Instant::now();
    while a.status()["cluster"]["degraded"] != serde_json::json!([]) {
        assert!(
            t.elapsed() < Duration::from_secs(10),
            "b was not promoted back to sync"
        );
        std::thread::sleep(Duration::from_millis(200));
    }
    assert_eq!(
        &replica_copy(&b, "db.dat").unwrap()[..15],
        b"while b is down"
    );
}

/// A primary `a` with a sync replica `b` and a witness, caught up.
fn sync_pair(base: &Path) -> (Witness, Node, Node) {
    let (pa, pb, pw) = (free_port(), free_port(), free_port());
    let w = Witness::start(base, pw);
    let sync = "sync_timeout = \"2s\"";
    let mut a = Node::new(base, "a", "primary", pa, &[("w", pw, "witness")], sync);
    let cfg = fs::read_to_string(a.dir.join("pool.toml")).unwrap()
        + &format!(
            "[[cluster.peer]]\nnode = \"b\"\naddr = \"127.0.0.1:{pb}\"\nrole = \"storage\"\nmode = \"sync\"\n"
        );
    fs::write(a.dir.join("pool.toml"), cfg).unwrap();
    let mut b = Node::new(
        base,
        "b",
        "replica",
        pb,
        &[("a", pa, "storage"), ("w", pw, "witness")],
        sync,
    );
    a.start();
    b.start();
    a.wait_role("primary", Duration::from_secs(10));
    caught_up(&a, &b, Duration::from_secs(10));
    (w, a, b)
}

#[test]
fn close_waits_for_apply_fsync_for_disk_and_small_files_travel_inline() {
    if !root_and_fuse() {
        return;
    }
    let base = tempfile::tempdir().unwrap();
    let (_w, a, mut b) = sync_pair(base.path());
    fs::create_dir(a.mnt().join("small")).unwrap();
    let t = Instant::now();
    for i in 0..200 {
        fs::write(a.mnt().join(format!("small/{i}.txt")), format!("file {i}")).unwrap();
        // close returned: b has applied it (its page cache at least).
        assert_eq!(
            replica_copy(&b, &format!("small/{i}.txt")).as_deref(),
            Some(format!("file {i}").as_bytes()),
        );
    }
    eprintln!("200 sync creates in {:?}", t.elapsed());
    let c = &b.status()["cluster"];
    assert!(c["inline_files"].as_u64().unwrap() >= 200, "{c}");
    assert_eq!(c["fetched_files"], 0, "small files never need a fetch: {c}");

    // fsync returns once b has flushed: its durable position covers the head.
    let mut f = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(a.mnt().join("big.bin"))
        .unwrap();
    f.write_all(&vec![7u8; 1 << 20]).unwrap();
    f.sync_all().unwrap();
    let st = a.status();
    let head = st["cluster"]["log_head"].as_u64().unwrap();
    let rb = st["cluster"]["replicas"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["node"] == "b")
        .unwrap()
        .clone();
    assert!(
        rb["durable"].as_u64().unwrap() >= head,
        "{rb} vs head {head}"
    );
    drop(f);

    // A machine restart on b: a copy that lost its data but kept its size and mtime is
    // re-fetched, because b cannot trust what it had not flushed.
    caught_up(&a, &b, Duration::from_secs(10));
    b.stop();
    let victim = ["fast", "bulk"]
        .iter()
        .map(|br| b.dir.join(br).join("small/7.txt"))
        .find(|p| p.exists())
        .unwrap();
    let m = fs::metadata(&victim).unwrap();
    let mtime = m.modified().unwrap();
    fs::write(&victim, vec![0u8; m.len() as usize]).unwrap();
    fs::File::options()
        .write(true)
        .open(&victim)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    let state = b.dir.join("state/replica.json");
    let mut rs: serde_json::Value = serde_json::from_slice(&fs::read(&state).unwrap()).unwrap();
    rs["boot_id"] = "an-earlier-boot".into();
    rs["applied"] = 0.into(); // what was flushed before the "crash": nothing
    fs::write(&state, rs.to_string()).unwrap();
    b.start();
    caught_up(&a, &b, Duration::from_secs(20));
    let t = Instant::now();
    while replica_copy(&b, "small/7.txt").as_deref() != Some(b"file 7") {
        assert!(
            t.elapsed() < Duration::from_secs(10),
            "lost data was not re-fetched"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}
