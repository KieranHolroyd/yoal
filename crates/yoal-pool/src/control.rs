//! Control socket (§3.6): line-delimited JSON on `state_dir/control.sock`, root only.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result};
use serde_json::{Value, json};

use crate::pool::{Pool, now_secs};

pub fn socket_path(state_dir: &Path) -> PathBuf {
    state_dir.join("control.sock")
}

pub fn serve(pool: Arc<Pool>, passthrough: impl Fn() -> bool + Send + 'static) -> Result<()> {
    let path = socket_path(&pool.cfg.state_dir);
    let _ = std::fs::remove_file(&path);
    let l = UnixListener::bind(&path).with_context(|| format!("binding {}", path.display()))?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    std::thread::spawn(move || {
        for conn in l.incoming().flatten() {
            let reader = BufReader::new(match conn.try_clone() {
                Ok(c) => c,
                Err(_) => continue,
            });
            let mut out = conn;
            for line in reader.lines() {
                let Ok(line) = line else { break };
                let resp = handle(&pool, &line, passthrough());
                if writeln!(out, "{resp}").is_err() {
                    break;
                }
            }
        }
    });
    Ok(())
}

fn handle(pool: &Pool, line: &str, passthrough: bool) -> Value {
    let req: Value = serde_json::from_str(line).unwrap_or_else(|_| json!({ "cmd": line.trim() }));
    let cmd = req.get("cmd").and_then(Value::as_str).unwrap_or("");
    match cmd {
        "status" => status(pool, passthrough),
        "heat" => {
            let n = req.get("n").and_then(Value::as_u64).unwrap_or(20) as usize;
            let now = now_secs();
            let hl = pool.half_life();
            let h = pool.heat.lock();
            let mut v: Vec<(String, f64, usize)> = h
                .files
                .keys()
                .map(|k| {
                    (
                        k.display().to_string(),
                        h.score(k, now, hl),
                        h.hits_within(k, pool.cfg.tiering.promote_window.0.as_secs(), now),
                    )
                })
                .collect();
            v.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap());
            json!({ "ok": true, "files": v.into_iter().take(n).map(|(p, s, hits)| {
                let tier = pool.locate(std::path::Path::new(&p)).map(|(b, _)| pool.branches[b].tier.to_string());
                json!({ "path": p, "score": (s * 100.0).round() / 100.0, "recent_opens": hits, "tier": tier })
            }).collect::<Vec<_>>() })
        }
        "plan" => json!({ "ok": true, "moves": pool.plan().iter().map(|m| json!({
            "path": m.rel.display().to_string(), "from": pool.branches[m.from].name, "to": pool.branches[m.to].name,
            "bytes": m.size, "promote": m.promote })).collect::<Vec<_>>() }),
        "move" => {
            let done = pool.run_mover();
            json!({ "ok": true, "moved": done.len(), "stats": *pool.stats.lock() })
        }
        _ => {
            json!({ "ok": false, "error": format!("unknown command {cmd:?}; try status, heat, plan, move") })
        }
    }
}

fn status(pool: &Pool, passthrough: bool) -> Value {
    let spaces = pool.spaces();
    let drain = pool.drain.lock().clone();
    let branches: Vec<Value> = pool
        .branches
        .iter()
        .map(|b| {
            let s = spaces.iter().find(|(i, _)| *i == b.idx).map(|(_, s)| *s).unwrap_or_default();
            json!({
                "name": b.name, "path": b.root.display().to_string(), "tier": b.tier.to_string(),
                "draining": b.drain, "drain": drain.get(&b.name),
                "total_bytes": s.total, "free_bytes": s.free,
                "used_pct": if s.total > 0 { ((1.0 - s.free as f64 / s.total as f64) * 1000.0).round() / 10.0 } else { 0.0 },
            })
        })
        .collect();
    json!({
        "ok": true,
        "mount": pool.cfg.mount.display().to_string(),
        "passthrough": passthrough,
        "tiering": pool.cfg.tiering.enabled,
        "open_files": pool.open_files(),
        "inodes": pool.inodes.lock().len(),
        "tracked_files": pool.heat.lock().files.len(),
        "mover": *pool.stats.lock(),
        "branches": branches,
        "cluster": cluster_status(pool),
    })
}

fn cluster_status(pool: &Pool) -> Value {
    let Some(c) = &pool.cfg.cluster else {
        return Value::Null;
    };
    let role = match pool.role.load(std::sync::atomic::Ordering::SeqCst) {
        crate::pool::ROLE_PRIMARY => "primary",
        crate::pool::ROLE_REPLICA => "replica",
        crate::pool::ROLE_FENCED => "fenced",
        _ => "single",
    };
    let st = pool.cluster.lock().clone();
    let log = pool.log.as_ref();
    json!({
        "node": c.node,
        "role": role,
        "epoch": st.epoch,
        "log_head": log.map(|l| l.head()),
        // The primary's own log, or (on a replica) the log it follows.
        "log_id": if role == "primary" { log.map(|l| l.id) } else { Some(st.log_id) },
        "replicas": log.map(|l| l.lags()),
        "degraded": st.degraded,
        "following": st.connected_to,
        "applied": st.applied,
        "behind_ops": st.primary_head.saturating_sub(st.applied),
        "durable": st.durable,
        "inline_files": st.inline_files,
        "fetched_files": st.fetched_files,
        "flushes": st.flushes,
        "voters": st.voters,
        "last_heard": st.last_heard,
        // A replica rebuilding its copy from the primary, and how much is left (D477).
        "resyncing": st.resync.is_some(),
        "resync": st.resync.map(|r| json!({
            "entries_total": r.entries_total,
            "entries_done": r.entries_done,
            "entries_remaining": r.entries_remaining(),
            "bytes_total": r.bytes_total,
            "bytes_done": r.bytes_done,
            "bytes_remaining": r.bytes_remaining(),
        })),
    })
}

/// Client side: send one command and print the reply.
pub fn request(state_dir: &Path, req: &Value) -> Result<Value> {
    let path = socket_path(state_dir);
    let mut s = UnixStream::connect(&path)
        .with_context(|| format!("connecting {} (is yoal-pool mounted?)", path.display()))?;
    // A wedged daemon must fail the caller, not hang it.
    s.set_read_timeout(Some(std::time::Duration::from_secs(10)))?;
    writeln!(s, "{req}")?;
    let mut line = String::new();
    BufReader::new(s).read_line(&mut line)?;
    Ok(serde_json::from_str(&line)?)
}
