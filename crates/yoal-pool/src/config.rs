//! `pool.toml`: branches, placement and tiering settings (docs/POOLFS.md §3.1).

use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Deserializer, Serialize};

/// Storage tier. Order matters: `Fast` sorts before `Bulk`, and placement prefers earlier tiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    Fast,
    Bulk,
}

impl fmt::Display for Tier {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Tier::Fast => "fast",
            Tier::Bulk => "bulk",
        })
    }
}

/// A byte count written as `10GiB`, `512M`, `200MiB` or a bare integer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct Size(pub u64);

impl Size {
    pub fn parse(s: &str) -> Result<Size> {
        let s = s.trim();
        let split = s
            .find(|c: char| !c.is_ascii_digit() && c != '.')
            .unwrap_or(s.len());
        let (num, unit) = s.split_at(split);
        let n: f64 = num.parse().with_context(|| format!("bad size {s:?}"))?;
        let mult: u64 = match unit.trim().to_ascii_lowercase().as_str() {
            "" | "b" => 1,
            "k" | "kb" | "kib" => 1 << 10,
            "m" | "mb" | "mib" => 1 << 20,
            "g" | "gb" | "gib" => 1 << 30,
            "t" | "tb" | "tib" => 1 << 40,
            u => bail!("bad size unit {u:?} in {s:?}"),
        };
        Ok(Size((n * mult as f64) as u64))
    }
}

impl<'de> Deserialize<'de> for Size {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Raw {
            N(u64),
            S(String),
        }
        match Raw::deserialize(d)? {
            Raw::N(n) => Ok(Size(n)),
            Raw::S(s) => Size::parse(&s).map_err(serde::de::Error::custom),
        }
    }
}

/// A duration written as `500ms`, `30s`, `10m`, `1h`, `7d` or a bare number of seconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct Dur(pub Duration);

impl Dur {
    pub fn parse(s: &str) -> Result<Dur> {
        let s = s.trim();
        let split = s
            .find(|c: char| !c.is_ascii_digit() && c != '.')
            .unwrap_or(s.len());
        let (num, unit) = s.split_at(split);
        let n: f64 = num.parse().with_context(|| format!("bad duration {s:?}"))?;
        let secs = match unit.trim() {
            "ms" => n / 1000.0,
            "" | "s" => n,
            "m" => n * 60.0,
            "h" => n * 3600.0,
            "d" => n * 86400.0,
            u => bail!("bad duration unit {u:?} in {s:?}"),
        };
        let d = Duration::try_from_secs_f64(secs)
            .with_context(|| format!("duration {s:?} is out of range"))?;
        Ok(Dur(d))
    }
}

impl<'de> Deserialize<'de> for Dur {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Raw {
            N(f64),
            S(String),
        }
        match Raw::deserialize(d)? {
            Raw::N(n) => Duration::try_from_secs_f64(n)
                .map(Dur)
                .map_err(|e| serde::de::Error::custom(format!("duration {n}: {e}"))),
            Raw::S(s) => Dur::parse(&s).map_err(serde::de::Error::custom),
        }
    }
}

/// What an O_DIRECT open gets when passthrough is on (docs/POOLFS.md §3.2.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DirectIo {
    /// Served by the inode's shared buffered passthrough backing: fast, same data, but the I/O
    /// goes through the page cache.
    #[default]
    Passthrough,
    /// A real O_DIRECT descriptor with daemon I/O when the inode has no backing yet: the page
    /// cache is bypassed as asked, at daemon-I/O speed.
    Honor,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BranchConfig {
    pub name: String,
    pub path: PathBuf,
    pub tier: Tier,
    /// Leaving the pool: takes no new files, and the mover empties it onto the other branches
    /// (§3.4.1). Remove it from the config once `status` reports it drained.
    #[serde(default)]
    pub drain: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct PlacementConfig {
    /// A branch with less free space than this takes no new files.
    pub min_free: Size,
}

impl Default for PlacementConfig {
    fn default() -> Self {
        PlacementConfig {
            min_free: Size(10 << 30),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct TieringConfig {
    pub enabled: bool,
    pub fast_high_watermark: f64,
    pub fast_low_watermark: f64,
    pub promote_after_hits: usize,
    pub promote_window: Dur,
    pub min_residency: Dur,
    pub max_file_size: Size,
    /// Bytes per second the mover may copy.
    pub mover_rate: Size,
    pub interval: Dur,
    /// Read each moved file back and compare its BLAKE3 hash before committing.
    pub verify: bool,
}

impl Default for TieringConfig {
    fn default() -> Self {
        TieringConfig {
            enabled: true,
            fast_high_watermark: 0.85,
            fast_low_watermark: 0.70,
            promote_after_hits: 2,
            promote_window: Dur(Duration::from_secs(3600)),
            min_residency: Dur(Duration::from_secs(600)),
            max_file_size: Size(64 << 30),
            mover_rate: Size(200 << 20),
            interval: Dur(Duration::from_secs(60)),
            verify: true,
        }
    }
}

/// How the primary waits for a replica (docs/POOLFS.md §4.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReplMode {
    /// Never wait; the lag is the loss window.
    #[default]
    Async,
    /// fsync, close-after-write and namespace ops wait for this replica's acknowledgement.
    Sync,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PeerRole {
    #[default]
    Storage,
    /// Votes on leases, stores no file data (§5).
    Witness,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PeerConfig {
    pub node: String,
    /// host:port of the peer's cluster listener.
    pub addr: String,
    #[serde(default)]
    pub role: PeerRole,
    #[serde(default)]
    pub mode: ReplMode,
}

/// Starting role until leases decide (P2a stage 1: fixed).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StartRole {
    Primary,
    #[default]
    Replica,
}

fn default_lease() -> Dur {
    Dur(Duration::from_secs(10))
}
fn default_sync_timeout() -> Dur {
    Dur(Duration::from_secs(5))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClusterConfig {
    /// This node's name.
    pub node: String,
    /// host:port this node's cluster listener binds (storage traffic: put the private network here).
    pub listen: String,
    /// Shared secret every node presents. `token_file` is read when `token` is empty.
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub token_file: Option<PathBuf>,
    #[serde(default)]
    pub role: StartRole,
    #[serde(default = "default_lease")]
    pub lease: Dur,
    #[serde(default = "default_sync_timeout")]
    pub sync_timeout: Dur,
    #[serde(default, rename = "peer")]
    pub peers: Vec<PeerConfig>,
}

impl ClusterConfig {
    pub fn token(&self) -> Result<String> {
        if !self.token.is_empty() {
            return Ok(self.token.clone());
        }
        let Some(f) = &self.token_file else {
            bail!("cluster: set token or token_file")
        };
        Ok(std::fs::read_to_string(f)
            .with_context(|| format!("reading {}", f.display()))?
            .trim()
            .to_string())
    }
}

fn default_state_dir() -> PathBuf {
    PathBuf::from("/var/lib/yoal-pool")
}
fn default_true() -> bool {
    true
}
fn default_fsname() -> String {
    "yoal-pool".into()
}

fn default_threads() -> usize {
    4
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub mount: PathBuf,
    /// The mount's source as `findmnt` shows it (Yoal sets `yoal-pool:<pool id>`).
    #[serde(default = "default_fsname")]
    pub fsname: String,
    #[serde(default = "default_state_dir")]
    pub state_dir: PathBuf,
    /// Hand open files to the kernel (Linux >= 6.9). Falls back to daemon I/O when unsupported.
    #[serde(default = "default_true")]
    pub passthrough: bool,
    #[serde(default)]
    pub direct_io: DirectIo,
    /// FUSE worker threads.
    #[serde(default = "default_threads")]
    pub threads: usize,
    #[serde(rename = "branch")]
    pub branches: Vec<BranchConfig>,
    #[serde(default)]
    pub placement: PlacementConfig,
    #[serde(default)]
    pub tiering: TieringConfig,
    /// Multi-node pool (P2a). Absent: a single-node pool.
    #[serde(default)]
    pub cluster: Option<ClusterConfig>,
}

impl Config {
    pub fn load(path: &Path) -> Result<Config> {
        let text =
            std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
        let cfg: Config =
            toml::from_str(&text).with_context(|| format!("parsing {}", path.display()))?;
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn validate(&self) -> Result<()> {
        if self.branches.is_empty() {
            bail!("at least one [[branch]] is needed");
        }
        if !self.mount.is_absolute() {
            bail!("mount must be an absolute path");
        }
        let mut names = std::collections::HashSet::new();
        for b in &self.branches {
            if !names.insert(&b.name) {
                bail!("branch name {:?} is used twice", b.name);
            }
            if !b.path.is_absolute() {
                bail!("branch {}: path must be absolute", b.name);
            }
            if b.path.starts_with(&self.mount) || self.mount.starts_with(&b.path) {
                bail!(
                    "branch {}: path and mount must not contain each other",
                    b.name
                );
            }
        }
        if self.branches.iter().all(|b| b.drain) {
            bail!("at least one branch must not be draining");
        }
        let t = &self.tiering;
        if !(0.0 < t.fast_low_watermark
            && t.fast_low_watermark < t.fast_high_watermark
            && t.fast_high_watermark <= 1.0)
        {
            bail!("tiering: need 0 < fast_low_watermark < fast_high_watermark <= 1");
        }
        if t.promote_after_hits == 0 {
            bail!("tiering: promote_after_hits must be at least 1");
        }
        if self.threads == 0 {
            bail!("threads must be at least 1");
        }
        if let Some(c) = &self.cluster {
            let mut seen = std::collections::HashSet::from([c.node.as_str()]);
            for p in &c.peers {
                if !seen.insert(p.node.as_str()) {
                    bail!("cluster: node name {:?} is used twice", p.node);
                }
            }
            if c.token.is_empty() && c.token_file.is_none() {
                bail!("cluster: set token or token_file");
            }
            if c.lease.0.is_zero() {
                bail!("cluster: lease must be greater than 0");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_and_durations() {
        assert_eq!(Size::parse("10GiB").unwrap().0, 10 << 30);
        assert_eq!(Size::parse("512M").unwrap().0, 512 << 20);
        assert_eq!(Size::parse("1.5k").unwrap().0, 1536);
        assert_eq!(Size::parse("42").unwrap().0, 42);
        assert!(Size::parse("3 parsecs").is_err());
        assert_eq!(Dur::parse("1h").unwrap().0, Duration::from_secs(3600));
        assert_eq!(Dur::parse("500ms").unwrap().0, Duration::from_millis(500));
        assert_eq!(Dur::parse("10m").unwrap().0, Duration::from_secs(600));
    }

    #[test]
    fn parses_and_validates() {
        let cfg: Config = toml::from_str(
            r#"
            mount = "/mnt/pool"
            [[branch]]
            name = "nvme"
            path = "/srv/d1/pool"
            tier = "fast"
            [[branch]]
            name = "hdd"
            path = "/srv/d2/pool"
            tier = "bulk"
            [placement]
            min_free = "1GiB"
            [tiering]
            promote_window = "30m"
            "#,
        )
        .unwrap();
        cfg.validate().unwrap();
        assert_eq!(cfg.branches.len(), 2);
        assert_eq!(cfg.placement.min_free.0, 1 << 30);
        assert_eq!(cfg.tiering.promote_window.0, Duration::from_secs(1800));
        assert!(cfg.passthrough);
        assert_eq!(cfg.direct_io, DirectIo::Passthrough);

        let mut bad = cfg.clone();
        bad.branches[1].name = "nvme".into();
        assert!(bad.validate().is_err());
        let mut nested = cfg.clone();
        nested.branches[0].path = "/mnt/pool/inner".into();
        assert!(nested.validate().is_err());
        let mut wm = cfg;
        wm.tiering.fast_low_watermark = 0.9;
        assert!(wm.validate().is_err());
    }

    #[test]
    fn rejects_negative_and_overflowing_durations() {
        #[derive(Deserialize)]
        struct W {
            d: Dur,
        }
        assert!(toml::from_str::<W>("d = -1").is_err());
        assert!(toml::from_str::<W>("d = -10.5").is_err());
        assert!(toml::from_str::<W>("d = inf").is_err());
        assert_eq!(
            toml::from_str::<W>("d = 1.5").unwrap().d.0,
            Duration::from_millis(1500)
        );
        assert!(Dur::parse(&format!("{}9s", "9".repeat(400))).is_err());
        assert!(Dur::parse("-5s").is_err());
    }

    #[test]
    fn rejects_zero_lease() {
        let mut cfg: Config = toml::from_str(
            r#"
            mount = "/mnt/pool"
            [[branch]]
            name = "nvme"
            path = "/srv/d1/pool"
            tier = "fast"
            [cluster]
            node = "a"
            listen = "127.0.0.1:7000"
            token = "x"
            lease = 0
            "#,
        )
        .unwrap();
        assert!(cfg.validate().is_err());
        cfg.cluster.as_mut().unwrap().lease = Dur(Duration::from_secs(5));
        cfg.validate().unwrap();
    }
}
