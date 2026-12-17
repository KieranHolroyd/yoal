//! yoal-pool: a pooled, tiered filesystem over plain disks (docs/POOLFS.md).

mod apply;
mod bench;
mod branch;
mod changelog;
mod config;
mod control;
mod fs;
mod heat;
mod lease;
mod pool;
mod repl;
mod sys;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use log::{info, warn};
use serde_json::json;

#[derive(Parser)]
#[command(
    name = "yoal-pool",
    version,
    about = "Pooled, tiered filesystem over plain disks"
)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Recover interrupted moves, mount the pool and run the mover until SIGTERM/SIGINT.
    Mount {
        #[arg(short, long, default_value = "/etc/yoal/pool.toml")]
        config: PathBuf,
    },
    /// Branch fill, mover counters and passthrough state of a mounted pool.
    Status {
        #[arg(short, long, default_value = "/etc/yoal/pool.toml")]
        config: PathBuf,
    },
    /// The hottest files.
    Heat {
        #[arg(short, long, default_value = "/etc/yoal/pool.toml")]
        config: PathBuf,
        #[arg(short, default_value_t = 20)]
        n: usize,
    },
    /// What the mover would do now.
    Plan {
        #[arg(short, long, default_value = "/etc/yoal/pool.toml")]
        config: PathBuf,
    },
    /// Run one mover pass now.
    Move {
        #[arg(short, long, default_value = "/etc/yoal/pool.toml")]
        config: PathBuf,
    },
    /// Offline check: remove stray temp files and resolve files present on two branches.
    Fsck {
        #[arg(short, long, default_value = "/etc/yoal/pool.toml")]
        config: PathBuf,
    },
    /// Run a witness: a lease voter with no data, for two-node pools (docs/POOLFS.md §5).
    Witness {
        /// host:port to listen on.
        listen: String,
        #[arg(long, default_value = "/var/lib/yoal-pool-witness")]
        state_dir: PathBuf,
        #[arg(long, env = "YOAL_POOL_TOKEN", default_value = "")]
        token: String,
        #[arg(long)]
        token_file: Option<PathBuf>,
        #[arg(long, default_value = "witness")]
        name: String,
    },
    /// Speed tests.
    Bench {
        #[command(subcommand)]
        what: BenchCmd,
    },
}

#[derive(Subcommand)]
enum BenchCmd {
    /// Sequential, random-read and flush tests in a directory.
    Disk {
        dir: PathBuf,
        #[arg(long, default_value = "1GiB")]
        size: String,
        #[arg(long, default_value_t = 5.0)]
        seconds: f64,
    },
    /// Serve network tests on ADDR (e.g. 10.0.0.5:19950).
    Serve {
        addr: String,
        #[arg(long, env = "YOAL_POOL_BENCH_TOKEN", default_value = "")]
        token: String,
        /// Exit after this many seconds (default: serve until killed).
        #[arg(long = "for")]
        for_seconds: Option<f64>,
    },
    /// RTT and throughput against a `bench serve` peer.
    Net {
        addr: String,
        #[arg(long, env = "YOAL_POOL_BENCH_TOKEN", default_value = "")]
        token: String,
        #[arg(long, default_value_t = 4)]
        streams: usize,
        #[arg(long, default_value_t = 5.0)]
        seconds: f64,
    },
}

fn print(v: &serde_json::Value) {
    println!("{}", serde_json::to_string_pretty(v).unwrap());
}

fn main() -> Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let cli = Cli::parse();
    match cli.cmd {
        Cmd::Mount { config } => mount(&config),
        Cmd::Status { config } => ctl(&config, json!({ "cmd": "status" })),
        Cmd::Heat { config, n } => ctl(&config, json!({ "cmd": "heat", "n": n })),
        Cmd::Plan { config } => ctl(&config, json!({ "cmd": "plan" })),
        Cmd::Move { config } => ctl(&config, json!({ "cmd": "move" })),
        Cmd::Fsck { config } => {
            let pool = pool::Pool::new(config::Config::load(&config)?)?;
            let recovered = pool.recover()?;
            let (tmps, dups) = pool.fsck()?;
            print(
                &json!({ "ok": true, "journal_entries": recovered, "temp_files_removed": tmps, "duplicates_resolved": dups }),
            );
            Ok(())
        }
        Cmd::Witness {
            listen,
            state_dir,
            token,
            token_file,
            name,
        } => {
            let token = match (token.is_empty(), token_file) {
                (false, _) => token,
                (true, Some(f)) => std::fs::read_to_string(&f)
                    .with_context(|| format!("reading {}", f.display()))?
                    .trim()
                    .to_string(),
                (true, None) => anyhow::bail!("witness: --token or --token-file is required"),
            };
            lease::run_witness(&listen, &state_dir, token, name)
        }
        Cmd::Bench { what } => match what {
            BenchCmd::Disk { dir, size, seconds } => {
                let size = config::Size::parse(&size)?.0;
                print(&serde_json::to_value(bench::disk(&dir, size, seconds)?)?);
                Ok(())
            }
            BenchCmd::Serve {
                addr,
                token,
                for_seconds,
            } => bench::net_serve(&addr, &token, for_seconds.map(Duration::from_secs_f64)),
            BenchCmd::Net {
                addr,
                token,
                streams,
                seconds,
            } => {
                print(&serde_json::to_value(bench::net_run(
                    &addr, &token, streams, seconds,
                )?)?);
                Ok(())
            }
        },
    }
}

fn ctl(config: &Path, req: serde_json::Value) -> Result<()> {
    let cfg = config::Config::load(config)?;
    print(&control::request(&cfg.state_dir, &req)?);
    Ok(())
}

fn mount(path: &Path) -> Result<()> {
    let cfg = config::Config::load(path)?;
    // Modes are applied explicitly (mode & !umask from the caller), so the daemon's own umask
    // must not strip bits.
    unsafe { libc::umask(0) };
    std::fs::create_dir_all(&cfg.mount)
        .with_context(|| format!("creating {}", cfg.mount.display()))?;
    let pool = Arc::new(pool::Pool::new(cfg.clone())?);
    let n = pool.recover()?;
    if n > 0 {
        info!("recovered {n} interrupted move(s)");
    }

    // A clustered node listens for its peers and follows the primary while it is a replica.
    if let Some(c) = &cfg.cluster {
        let token = c.token()?;
        let log = pool.log.clone().expect("clustered pools have a log");
        let weak = Arc::downgrade(&pool);
        let voter = Arc::new(lease::Voter::open(
            &cfg.state_dir,
            Box::new(move || weak.upgrade().map(|p| lease::position(&p))),
        )?);
        let _ = pool.voter.set(voter.clone());
        repl::serve(pool.clone(), log, &c.listen, token.clone())?;
        {
            let (p, t) = (pool.clone(), token.clone());
            std::thread::spawn(move || repl::follow(p, t));
        }
        let eager = c.role == config::StartRole::Primary;
        {
            let p = pool.clone();
            std::thread::spawn(move || lease::run(p, voter, token, eager));
        }
        info!(
            "cluster: node {} starts {}",
            c.node,
            if eager {
                "asking for the lease"
            } else {
                "as a replica"
            }
        );
    }

    // D267: with a sync replica, writes must come through the daemon to be shipped, and the
    // kernel cannot mix passthrough and daemon I/O on one inode, so passthrough is off.
    let passthrough = cfg.passthrough && pool.sync_peers().is_empty();
    if cfg.passthrough && !passthrough {
        info!("cluster: a sync replica is configured; passthrough is off (docs/POOLFS.md §4.1)");
    }
    let pt = Arc::new(AtomicBool::new(passthrough));
    let fsys = fs::PoolFs::new(pool.clone(), pt.clone());
    let mut fcfg = fuser::Config::default();
    fcfg.mount_options = vec![
        fuser::MountOption::FSName(cfg.fsname.clone()),
        fuser::MountOption::Subtype("yoal-pool".into()),
        fuser::MountOption::DefaultPermissions,
    ];
    fcfg.acl = fuser::SessionACL::All;
    fcfg.n_threads = Some(cfg.threads);
    let session = fuser::spawn_mount(fsys, &cfg.mount, &fcfg)
        .with_context(|| format!("mounting {}", cfg.mount.display()))?;
    info!(
        "yoal-pool mounted at {} over {} branch(es)",
        cfg.mount.display(),
        pool.branches.len()
    );

    {
        let pt = pt.clone();
        control::serve(pool.clone(), move || pt.load(Ordering::Relaxed))?;
    }

    // Mover loop.
    // Dropping or sending on `stop_tx` wakes the mover early for shutdown.
    let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
    let mover = {
        let pool = pool.clone();
        std::thread::spawn(move || {
            // Floored at the old 500 ms tick, so a zero interval cannot spin the loop.
            let every = pool.cfg.tiering.interval.0.max(Duration::from_millis(500));
            // A draining branch is emptied sooner than the tiering interval (§3.4.1).
            let drain_every = every.min(Duration::from_secs(10));
            // `draining` comes from config and never changes, so the drain deadline only
            // matters when a branch is draining.
            let draining = pool.draining();
            let start = std::time::Instant::now();
            let mut next_tier = start + every;
            let mut next_drain = start;
            loop {
                let mut due = next_tier;
                if draining {
                    due = due.min(next_drain);
                }
                let wait = due.saturating_duration_since(std::time::Instant::now());
                match stop_rx.recv_timeout(wait) {
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    _ => break,
                }
                let now = std::time::Instant::now();
                if draining && now >= next_drain {
                    next_drain = now + drain_every;
                    pool.drain_pass();
                }
                if now < next_tier {
                    continue;
                }
                next_tier = now + every;
                if pool.cfg.tiering.enabled {
                    pool.run_mover();
                } else {
                    pool.save_heat();
                }
            }
        })
    };

    // Wait for SIGTERM or SIGINT.
    let mut signals = signal_hook::iterator::Signals::new([
        signal_hook::consts::SIGTERM,
        signal_hook::consts::SIGINT,
    ])?;
    let sig = signals.forever().next();
    info!("signal {sig:?}: unmounting");
    let _ = stop_tx.send(());
    let _ = mover.join();
    drop(session);
    pool.save_heat();
    if let Err(e) = std::fs::remove_file(control::socket_path(&pool.cfg.state_dir)) {
        warn!("removing control socket: {e}");
    }
    Ok(())
}
