//! Quorum leases, failover and fencing (docs/POOLFS.md §4.2, D266), and the witness (§5).
//!
//! Voters are every storage node plus witnesses. A voter keeps one promise
//! `(epoch, holder, expires_at)` on disk and grants a request when it does not conflict with an
//! unexpired promise to someone else, and the candidate is not behind the voter's own data. The
//! primary renews every quarter lease; if it cannot keep a majority it fences itself before any
//! voter's promise can expire, so two primaries never accept writes at once.

use std::io::{BufReader, BufWriter, Write};
use std::net::{TcpListener, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail};
use log::{info, warn};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::pool::{Pool, ROLE_FENCED, ROLE_PRIMARY, ROLE_REPLICA};
use crate::repl::{self, Kind, Msg};

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Promise {
    pub epoch: u64,
    pub holder: String,
    /// Wall-clock milliseconds; measured by this voter's own clock from when it granted.
    pub expires_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VoteRequest {
    pub epoch: u64,
    pub candidate: String,
    /// The log the candidate's data follows (or owns), and how far it got.
    pub log_id: u64,
    pub applied: u64,
    pub lease_ms: u64,
}

/// The grant rule. Returns the new promise when granted.
pub fn decide(
    p: &Promise,
    req: &VoteRequest,
    now: u64,
    mine: Option<(u64, u64)>,
) -> Option<Promise> {
    if req.epoch < p.epoch {
        return None;
    }
    if req.epoch == p.epoch && p.holder != req.candidate {
        return None;
    }
    if req.epoch > p.epoch
        && now < p.expires_ms
        && !p.holder.is_empty()
        && p.holder != req.candidate
    {
        return None; // an unexpired promise to someone else
    }
    if let Some((log_id, applied)) = mine
        && log_id == req.log_id
        && applied > req.applied
        && req.epoch > p.epoch
    {
        return None; // I have more of that log than the candidate: I should lead, not it
    }
    Some(Promise {
        epoch: req.epoch,
        holder: req.candidate.clone(),
        expires_ms: now + req.lease_ms,
    })
}

/// A voter's persisted promise.
pub struct Voter {
    path: PathBuf,
    promise: Mutex<Promise>,
    /// This voter's own data position, if it has data (storage nodes).
    mine: Box<dyn Fn() -> Option<(u64, u64)> + Send + Sync>,
}

impl Voter {
    pub fn open(
        state_dir: &Path,
        mine: Box<dyn Fn() -> Option<(u64, u64)> + Send + Sync>,
    ) -> Result<Voter> {
        std::fs::create_dir_all(state_dir)?;
        let path = state_dir.join("promise.json");
        let promise = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Ok(Voter {
            path,
            promise: Mutex::new(promise),
            mine,
        })
    }

    pub fn promise(&self) -> Promise {
        self.promise.lock().clone()
    }

    /// Decide and, when granting, persist before answering (a restarted voter must not vote twice
    /// in one epoch).
    pub fn vote(&self, req: &VoteRequest) -> (bool, Promise) {
        let mut p = self.promise.lock();
        match decide(&p, req, now_ms(), (self.mine)()) {
            Some(np) => {
                let tmp = self.path.with_extension("json.tmp");
                let ok = std::fs::File::create(&tmp)
                    .and_then(|mut f| {
                        f.write_all(&serde_json::to_vec(&np).unwrap())?;
                        f.sync_all()
                    })
                    .and_then(|_| std::fs::rename(&tmp, &self.path));
                if ok.is_err() {
                    return (false, p.clone()); // cannot promise what we cannot remember
                }
                *p = np;
                (true, p.clone())
            }
            None => (false, p.clone()),
        }
    }
}

/// Answer `Vote` messages on an accepted connection (after the Hello).
pub fn serve_votes(
    voter: &Voter,
    mut r: BufReader<TcpStream>,
    mut w: BufWriter<TcpStream>,
) -> Result<()> {
    loop {
        let msg = match repl::recv::<Msg>(&mut r) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(()), // asker done
            Err(e) => return Err(e.into()),
        };
        let Msg::Vote { req } = msg else {
            bail!("expected vote")
        };
        let (granted, promise) = voter.vote(&req);
        repl::send(&mut w, &Msg::VoteReply { granted, promise })?;
        w.flush()?;
    }
}

/// The witness: a voter with no data, on its own listener (`yoal-pool witness`).
pub fn run_witness(listen: &str, state_dir: &Path, token: String, name: String) -> Result<()> {
    let voter = Arc::new(Voter::open(state_dir, Box::new(|| None))?);
    let l = TcpListener::bind(listen).with_context(|| format!("witness: binding {listen}"))?;
    info!("witness {name} listening on {}", l.local_addr()?);
    for conn in l.incoming().flatten() {
        let (voter, token) = (voter.clone(), token.clone());
        std::thread::spawn(move || {
            let r = (|| -> Result<()> {
                conn.set_nodelay(true)?;
                let mut r = BufReader::new(conn.try_clone()?);
                let w = BufWriter::new(conn.try_clone()?);
                let Msg::Hello { token: t, kind, .. } = repl::recv::<Msg>(&mut r)? else {
                    bail!("expected hello")
                };
                if !repl::token_ok(&t, &token) || kind != Kind::Vote {
                    bail!("refused");
                }
                serve_votes(&voter, r, w)
            })();
            if let Err(e) = r {
                log::debug!("witness connection: {e:#}");
            }
        });
    }
    Ok(())
}

fn ask(
    addr: &str,
    token: &str,
    me: &str,
    req: &VoteRequest,
    timeout: Duration,
) -> Result<(bool, Promise)> {
    let sa = addr
        .to_socket_addrs()?
        .next()
        .ok_or_else(|| anyhow!("{addr}: no address"))?;
    let s = TcpStream::connect_timeout(&sa, timeout)?;
    s.set_nodelay(true)?;
    s.set_read_timeout(Some(timeout))?;
    let mut w = BufWriter::new(s.try_clone()?);
    let mut r = BufReader::new(s);
    repl::send(
        &mut w,
        &Msg::Hello {
            token: token.into(),
            node: me.into(),
            kind: Kind::Vote,
            log_id: 0,
            from: 0,
        },
    )?;
    repl::send(&mut w, &Msg::Vote { req: req.clone() })?;
    w.flush()?;
    match repl::recv::<Msg>(&mut r)? {
        Msg::VoteReply { granted, promise } => Ok((granted, promise)),
        Msg::Refuse { reason } => bail!("{reason}"),
        m => bail!("unexpected {m:?}"),
    }
}

/// Ask every voter (ourselves included) in parallel. Returns (grants, voters, highest epoch seen).
fn poll(
    pool: &Pool,
    voter: &Voter,
    token: &str,
    req: &VoteRequest,
    timeout: Duration,
) -> (usize, usize, u64) {
    let c = pool.cfg.cluster.as_ref().unwrap();
    let (mine, p) = voter.vote(req);
    let mut grants = mine as usize;
    let mut top = p.epoch;
    let handles: Vec<_> = c
        .peers
        .iter()
        .map(|peer| {
            let (addr, token, me, req) = (
                peer.addr.clone(),
                token.to_string(),
                c.node.clone(),
                req.clone(),
            );
            std::thread::spawn(move || ask(&addr, &token, &me, &req, timeout))
        })
        .collect();
    let voters = 1 + handles.len();
    let now = crate::pool::now_secs();
    let mut heard = Vec::new();
    for (peer, h) in c.peers.iter().zip(handles) {
        match h.join() {
            Ok(Ok((g, p))) => {
                grants += g as usize;
                top = top.max(p.epoch);
                heard.push((peer.node.clone(), Ok(now)));
            }
            Ok(Err(e)) => heard.push((peer.node.clone(), Err(format!("{e:#}")))),
            Err(_) => heard.push((peer.node.clone(), Err("vote thread panicked".into()))),
        }
    }
    // Who answered lease polls, for status: a witness that never answers turns a two-node pool
    // into one that cannot fail over.
    let mut st = pool.cluster.lock();
    for (node, r) in heard {
        let v = st.voters.entry(node).or_default();
        match r {
            Ok(at) => {
                v.last_ok = at;
                v.error = None;
            }
            Err(e) => v.error = Some(e.chars().take(200).collect()),
        }
    }
    drop(st);
    (grants, voters, top)
}

/// This node's data position for votes: the log it owns (primary) or follows (replica).
pub fn position(pool: &Pool) -> (u64, u64) {
    if pool.is_primary() {
        let l = pool.log.as_ref().unwrap();
        (l.id, l.head())
    } else {
        let c = pool.cluster.lock();
        (c.log_id, c.applied)
    }
}

/// The lease loop of a storage node: renew while primary, fence on losing the majority, run for
/// primary when the current one has gone quiet.
pub fn run(pool: Arc<Pool>, voter: Arc<Voter>, token: String, eager: bool) {
    let c = pool.cfg.cluster.clone().unwrap();
    let lease = c.lease.0;
    let margin = lease / 5;
    let tick = lease / 4;
    let started = Instant::now();
    let mut lease_until: Option<Instant> = None;
    let mut want_primary = eager;
    loop {
        let role = pool.role.load(Ordering::SeqCst);
        if role == ROLE_PRIMARY {
            let epoch = pool.cluster.lock().epoch;
            let (log_id, applied) = position(&pool);
            let req = VoteRequest {
                epoch,
                candidate: c.node.clone(),
                log_id,
                applied,
                lease_ms: lease.as_millis() as u64,
            };
            let t0 = Instant::now();
            let (g, n, top) = poll(&pool, &voter, &token, &req, tick);
            if g * 2 > n && top <= epoch {
                lease_until = Some(t0 + lease - margin);
                // A degraded sync replica that has caught up is synchronous again.
                if let Some(log) = pool.log.as_ref() {
                    let lags = log.lags();
                    let mut st = pool.cluster.lock();
                    st.degraded
                        .retain(|n| !lags.iter().any(|l| &l.node == n && l.behind_ops == 0));
                }
            } else if top > epoch || lease_until.map(|u| Instant::now() >= u).unwrap_or(true) {
                warn!(
                    "cluster: lost the lease (epoch {epoch}, {g}/{n} grants, highest epoch {top}): fencing"
                );
                pool.role.store(ROLE_FENCED, Ordering::SeqCst);
                lease_until = None;
                want_primary = false;
            }
        } else {
            let quiet = {
                let st = pool.cluster.lock();
                let heard = st.last_heard;
                let since = crate::pool::now_secs().saturating_sub(heard);
                heard == 0 || Duration::from_secs(since) > lease * 2
            };
            // Replicas give a configured primary one extra lease to win first.
            let warmed = started.elapsed() > lease * if eager { 2 } else { 3 };
            if (want_primary || (quiet && warmed)) && role != ROLE_PRIMARY {
                let epoch = voter.promise().epoch.max(pool.cluster.lock().epoch) + 1;
                let (log_id, applied) = position(&pool);
                let req = VoteRequest {
                    epoch,
                    candidate: c.node.clone(),
                    log_id,
                    applied,
                    lease_ms: lease.as_millis() as u64,
                };
                let t0 = Instant::now();
                let (g, n, top) = poll(&pool, &voter, &token, &req, tick);
                if g * 2 > n && top <= epoch {
                    // Hold the lease before taking writes.
                    lease_until = Some(t0 + lease - margin);
                    {
                        let mut st = pool.cluster.lock();
                        st.epoch = epoch;
                        st.connected_to = None;
                    }
                    pool.role.store(ROLE_PRIMARY, Ordering::SeqCst);
                    info!(
                        "cluster: {} is primary at epoch {epoch} ({g}/{n} votes)",
                        c.node
                    );
                } else {
                    {
                        let mut st = pool.cluster.lock();
                        st.epoch = st.epoch.max(top);
                    }
                    if top > epoch {
                        want_primary = false; // someone holds a newer epoch: follow it
                    }
                    // Back off a random part of a lease so two candidates do not keep tying.
                    let seed =
                        blake3::hash(format!("{}-{:?}", c.node, SystemTime::now()).as_bytes());
                    let r = u64::from_le_bytes(seed.as_bytes()[..8].try_into().unwrap());
                    std::thread::sleep(Duration::from_millis(
                        r % (lease.as_millis() as u64 / 2).max(1),
                    ));
                }
            }
            if pool.cluster.lock().connected_to.is_some() {
                want_primary = false; // a primary is serving us
            }
            if role == ROLE_FENCED && pool.cluster.lock().connected_to.is_some() {
                pool.role.store(ROLE_REPLICA, Ordering::SeqCst);
                info!("cluster: {} rejoined as a replica", c.node);
            }
        }
        std::thread::sleep(tick);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(epoch: u64, who: &str, log_id: u64, applied: u64) -> VoteRequest {
        VoteRequest {
            epoch,
            candidate: who.into(),
            log_id,
            applied,
            lease_ms: 10_000,
        }
    }

    #[test]
    fn grants_then_refuses_a_rival_until_expiry() {
        let p0 = Promise::default();
        let p1 = decide(&p0, &req(1, "a", 0, 0), 1000, None).expect("fresh voter grants");
        assert_eq!(p1.holder, "a");
        assert!(
            decide(&p1, &req(2, "b", 0, 0), 5000, None).is_none(),
            "unexpired promise to a"
        );
        assert!(
            decide(&p1, &req(1, "b", 0, 0), 99_999, None).is_none(),
            "same epoch, other holder: never"
        );
        let p2 = decide(&p1, &req(2, "b", 0, 0), 11_001, None).expect("after expiry");
        assert_eq!((p2.epoch, p2.holder.as_str()), (2, "b"));
        assert!(
            decide(&p2, &req(1, "a", 0, 0), 99_999, None).is_none(),
            "older epoch: never"
        );
    }

    #[test]
    fn renewal_extends_and_freshness_blocks_stale_candidates() {
        let p1 = decide(&Promise::default(), &req(3, "a", 0, 0), 0, None).unwrap();
        let p1b = decide(&p1, &req(3, "a", 0, 0), 9000, None).expect("renewal");
        assert_eq!(p1b.expires_ms, 19_000);
        // A voter on log 7 at seq 100 refuses a candidate on the same log at seq 40.
        assert!(decide(&Promise::default(), &req(1, "b", 7, 40), 0, Some((7, 100))).is_none());
        assert!(decide(&Promise::default(), &req(1, "b", 7, 100), 0, Some((7, 100))).is_some());
        assert!(
            decide(&Promise::default(), &req(1, "b", 8, 0), 0, Some((7, 100))).is_some(),
            "other log: not comparable"
        );
    }

    #[test]
    fn persisted_promise_survives_restart() {
        let d = tempfile::tempdir().unwrap();
        let v = Voter::open(d.path(), Box::new(|| None)).unwrap();
        assert!(v.vote(&req(5, "a", 0, 0)).0);
        drop(v);
        let v = Voter::open(d.path(), Box::new(|| None)).unwrap();
        assert!(
            !v.vote(&req(5, "b", 0, 0)).0,
            "a restarted voter remembers epoch 5 went to a"
        );
    }
}
