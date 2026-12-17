//! Per-file heat and the mover plan (§3.4). Pure: time is passed in, so it is unit-tested.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::config::{Tier, TieringConfig};

const MAX_HITS: usize = 16;
const MAX_ENTRIES: usize = 1_000_000;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FileHeat {
    /// Exponentially decayed open count, as of `last`.
    pub score: f64,
    /// Unix seconds of the last open.
    pub last: u64,
    /// Unix seconds of recent opens, oldest first.
    pub hits: VecDeque<u64>,
    /// Unix seconds of the last move by the mover (0 = never).
    pub moved_at: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Heat {
    pub files: HashMap<PathBuf, FileHeat>,
    /// Bumped by every change to `files`, so a snapshot can skip an unchanged map. Not saved.
    #[serde(skip)]
    generation: u64,
}

fn decay(score: f64, from: u64, to: u64, half_life: f64) -> f64 {
    if to <= from || half_life <= 0.0 {
        return score;
    }
    score * 0.5f64.powf((to - from) as f64 / half_life)
}

impl Heat {
    /// Changes every time `files` changes; equal values mean the map is the same as before.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn record_open(&mut self, rel: &Path, now: u64, half_life: f64) {
        self.generation += 1;
        if self.files.len() >= MAX_ENTRIES && !self.files.contains_key(rel) {
            self.evict_coldest(now, half_life);
        }
        let h = self.files.entry(rel.to_path_buf()).or_default();
        h.score = decay(h.score, h.last, now, half_life) + 1.0;
        h.last = now;
        h.hits.push_back(now);
        while h.hits.len() > MAX_HITS {
            h.hits.pop_front();
        }
    }

    pub fn score(&self, rel: &Path, now: u64, half_life: f64) -> f64 {
        self.files
            .get(rel)
            .map(|h| decay(h.score, h.last, now, half_life))
            .unwrap_or(0.0)
    }

    pub fn hits_within(&self, rel: &Path, window: u64, now: u64) -> usize {
        self.files
            .get(rel)
            .map(|h| {
                h.hits
                    .iter()
                    .filter(|&&t| now.saturating_sub(t) <= window)
                    .count()
            })
            .unwrap_or(0)
    }

    pub fn mark_moved(&mut self, rel: &Path, now: u64) {
        self.generation += 1;
        self.files.entry(rel.to_path_buf()).or_default().moved_at = now;
    }

    pub fn moved_at(&self, rel: &Path) -> u64 {
        self.files.get(rel).map(|h| h.moved_at).unwrap_or(0)
    }

    pub fn remove(&mut self, rel: &Path) {
        if self.files.remove(rel).is_some() {
            self.generation += 1;
        }
    }

    /// Rename a file (O(1)), or a directory and everything under it (a scan).
    pub fn rename(&mut self, from: &Path, to: &Path, is_dir: bool) {
        if !is_dir {
            if let Some(v) = self.files.remove(from) {
                self.files.insert(to.to_path_buf(), v);
                self.generation += 1;
            }
            return;
        }
        let keys: Vec<PathBuf> = self
            .files
            .keys()
            .filter(|k| k.starts_with(from))
            .cloned()
            .collect();
        if !keys.is_empty() {
            self.generation += 1;
        }
        for k in keys {
            let suffix = k.strip_prefix(from).unwrap().to_path_buf();
            let v = self.files.remove(&k).unwrap();
            let nk = if suffix.as_os_str().is_empty() {
                to.to_path_buf()
            } else {
                to.join(suffix)
            };
            self.files.insert(nk, v);
        }
    }

    fn evict_coldest(&mut self, now: u64, half_life: f64) {
        self.generation += 1;
        let mut all: Vec<(PathBuf, f64)> = self
            .files
            .iter()
            .map(|(k, h)| (k.clone(), decay(h.score, h.last, now, half_life)))
            .collect();
        all.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap());
        for (k, _) in all.into_iter().take(MAX_ENTRIES / 10) {
            self.files.remove(&k);
        }
    }
}

/// A file the planner may move.
#[derive(Debug, Clone)]
pub struct FileInfo {
    pub rel: PathBuf,
    pub branch: usize,
    pub size: u64,
    pub nlink: u64,
    pub open: bool,
    /// Unix seconds; the tiebreak among files with no recorded heat (older = colder).
    pub mtime: u64,
}

#[derive(Debug, Clone, Copy)]
pub struct BranchState {
    pub idx: usize,
    pub tier: Tier,
    pub total: u64,
    pub free: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Move {
    pub rel: PathBuf,
    pub from: usize,
    pub to: usize,
    pub size: u64,
    pub promote: bool,
}

/// Fraction of the fast tier in use, or None when there is no fast tier.
pub fn fast_fill(branches: &[BranchState]) -> Option<f64> {
    let (total, free) = branches
        .iter()
        .filter(|b| b.tier == Tier::Fast)
        .fold((0u64, 0u64), |(t, f), b| (t + b.total, f + b.free));
    (total > 0).then(|| 1.0 - free as f64 / total as f64)
}

/// What the mover should do now. `fast_files` are the files on fast branches (demotion
/// candidates), `bulk_hot` the heat-tracked files found on bulk branches (promotion candidates).
pub fn plan(
    fast_files: &[FileInfo],
    bulk_hot: &[FileInfo],
    heat: &Heat,
    branches: &[BranchState],
    cfg: &TieringConfig,
    min_free: u64,
    now: u64,
) -> Vec<Move> {
    let half_life = cfg.promote_window.0.as_secs_f64();
    let residency = cfg.min_residency.0.as_secs();
    let eligible = |f: &FileInfo| {
        !f.open
            && f.nlink <= 1
            && f.size <= cfg.max_file_size.0
            && now.saturating_sub(heat.moved_at(&f.rel)) >= residency
    };
    let mut state: Vec<BranchState> = branches.to_vec();
    let mut moves = Vec::new();
    let Some(mut fill) = fast_fill(&state) else {
        return moves;
    };

    // 1. Demote the coldest files while the fast tier is above the high watermark.
    if fill > cfg.fast_high_watermark {
        // Score each candidate once; a comparator would decay it on every comparison.
        let mut cold: Vec<(f64, &FileInfo)> = fast_files
            .iter()
            .filter(|f| eligible(f))
            .map(|f| (heat.score(&f.rel, now, half_life), f))
            .collect();
        cold.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.mtime.cmp(&b.1.mtime)));
        for (_, f) in cold {
            if fill <= cfg.fast_low_watermark {
                break;
            }
            let Some(to) = state
                .iter()
                .filter(|b| b.tier == Tier::Bulk && b.free > f.size + min_free)
                .max_by_key(|b| b.free)
                .map(|b| b.idx)
            else {
                break; // nowhere to put it
            };
            adjust(&mut state, f.branch, to, f.size);
            moves.push(Move {
                rel: f.rel.clone(),
                from: f.branch,
                to,
                size: f.size,
                promote: false,
            });
            fill = fast_fill(&state).unwrap();
        }
        return moves; // never promote in the same pass as a demotion
    }

    // 2. Promote hot files from bulk while the fast tier stays below the low watermark.
    let window = cfg.promote_window.0.as_secs();
    let mut hot: Vec<&FileInfo> = bulk_hot
        .iter()
        .filter(|f| eligible(f) && heat.hits_within(&f.rel, window, now) >= cfg.promote_after_hits)
        .collect();
    hot.sort_by(|a, b| {
        heat.score(&b.rel, now, half_life)
            .partial_cmp(&heat.score(&a.rel, now, half_life))
            .unwrap()
    });
    for f in hot {
        let Some(to) = state
            .iter()
            .filter(|b| b.tier == Tier::Fast && b.free > f.size + min_free)
            .max_by_key(|b| b.free)
            .map(|b| b.idx)
        else {
            continue;
        };
        let mut trial = state.clone();
        adjust(&mut trial, f.branch, to, f.size);
        if fast_fill(&trial).unwrap() > cfg.fast_low_watermark {
            continue;
        }
        state = trial;
        moves.push(Move {
            rel: f.rel.clone(),
            from: f.branch,
            to,
            size: f.size,
            promote: true,
        });
    }
    let _ = &mut fill;
    moves
}

fn adjust(state: &mut [BranchState], from: usize, to: usize, size: u64) {
    for b in state.iter_mut() {
        if b.idx == from {
            b.free += size;
        }
        if b.idx == to {
            b.free = b.free.saturating_sub(size);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const G: u64 = 1 << 30;

    fn file(rel: &str, branch: usize, size: u64) -> FileInfo {
        FileInfo {
            rel: rel.into(),
            branch,
            size,
            nlink: 1,
            open: false,
            mtime: 0,
        }
    }

    fn cfg() -> TieringConfig {
        TieringConfig::default()
    }

    #[test]
    fn generation_changes_only_when_the_map_changes() {
        let mut h = Heat::default();
        let g0 = h.generation();
        let p = Path::new("a");
        // Reads never bump it.
        let _ = h.score(p, 1000, 3600.0);
        let _ = h.hits_within(p, 3600, 1000);
        let _ = h.moved_at(p);
        assert_eq!(h.generation(), g0);
        // Each mutation does.
        h.record_open(p, 1000, 3600.0);
        let g1 = h.generation();
        assert!(g1 > g0);
        h.mark_moved(p, 1001);
        let g2 = h.generation();
        assert!(g2 > g1);
        h.rename(p, Path::new("b"), false);
        let g3 = h.generation();
        assert!(g3 > g2);
        // Removing or renaming something absent changes nothing.
        h.remove(Path::new("missing"));
        h.rename(Path::new("missing"), Path::new("x"), false);
        h.rename(Path::new("missing"), Path::new("x"), true);
        assert_eq!(h.generation(), g3);
        h.remove(Path::new("b"));
        assert!(h.generation() > g3);
    }

    #[test]
    fn heat_decays_and_counts_hits() {
        let mut h = Heat::default();
        let p = Path::new("a");
        h.record_open(p, 1000, 3600.0);
        h.record_open(p, 1000, 3600.0);
        assert!((h.score(p, 1000, 3600.0) - 2.0).abs() < 1e-9);
        assert!((h.score(p, 1000 + 3600, 3600.0) - 1.0).abs() < 1e-9);
        assert_eq!(h.hits_within(p, 3600, 1000 + 3600), 2);
        assert_eq!(h.hits_within(p, 3600, 1000 + 3601), 0);
    }

    #[test]
    fn rename_moves_directory_children() {
        let mut h = Heat::default();
        h.record_open(Path::new("d/x"), 1, 10.0);
        h.record_open(Path::new("d"), 1, 10.0);
        h.record_open(Path::new("dx"), 1, 10.0);
        h.rename(Path::new("d"), Path::new("e"), true);
        assert!(h.files.contains_key(Path::new("e/x")));
        assert!(h.files.contains_key(Path::new("e")));
        assert!(
            h.files.contains_key(Path::new("dx")),
            "a sibling with a common prefix is untouched"
        );
    }

    #[test]
    fn demotes_coldest_until_low_watermark() {
        // fast: 100 GiB, 10 free (90 % full); bulk: lots free.
        let branches = [
            BranchState {
                idx: 0,
                tier: Tier::Fast,
                total: 100 * G,
                free: 10 * G,
            },
            BranchState {
                idx: 1,
                tier: Tier::Bulk,
                total: 1000 * G,
                free: 900 * G,
            },
        ];
        let mut heat = Heat::default();
        let now = 100_000;
        for _ in 0..5 {
            heat.record_open(Path::new("hot"), now, 3600.0);
        }
        let fast = [
            file("hot", 0, 30 * G),
            file("cold1", 0, 10 * G),
            file("cold2", 0, 15 * G),
        ];
        let moves = plan(&fast, &[], &heat, &branches, &cfg(), G, now);
        let names: Vec<_> = moves.iter().map(|m| m.rel.to_str().unwrap()).collect();
        // 90 % -> needs >= 20 GiB out to reach 70 %; cold1 (10) + cold2 (15) do it, hot stays.
        assert_eq!(names, ["cold1", "cold2"]);
        assert!(moves.iter().all(|m| !m.promote && m.to == 1));
    }

    #[test]
    fn promotes_on_second_hit_only_and_respects_low_watermark() {
        let branches = [
            BranchState {
                idx: 0,
                tier: Tier::Fast,
                total: 100 * G,
                free: 60 * G,
            }, // 40 % full
            BranchState {
                idx: 1,
                tier: Tier::Bulk,
                total: 1000 * G,
                free: 500 * G,
            },
        ];
        let now = 50_000;
        let mut heat = Heat::default();
        heat.record_open(Path::new("once"), now, 3600.0);
        heat.record_open(Path::new("twice"), now - 10, 3600.0);
        heat.record_open(Path::new("twice"), now, 3600.0);
        heat.record_open(Path::new("big"), now, 3600.0);
        heat.record_open(Path::new("big"), now, 3600.0);
        let bulk = [
            file("once", 1, G),
            file("twice", 1, G),
            file("big", 1, 40 * G),
        ];
        let moves = plan(&[], &bulk, &heat, &branches, &cfg(), G, now);
        // "big" would push fast to 80 % (> 70 %), "once" has one hit.
        assert_eq!(moves.len(), 1);
        assert_eq!(moves[0].rel, PathBuf::from("twice"));
        assert!(moves[0].promote && moves[0].to == 0);
    }

    #[test]
    fn skips_open_linked_large_and_recently_moved() {
        let branches = [
            BranchState {
                idx: 0,
                tier: Tier::Fast,
                total: 100 * G,
                free: 5 * G,
            },
            BranchState {
                idx: 1,
                tier: Tier::Bulk,
                total: 1000 * G,
                free: 900 * G,
            },
        ];
        let now = 10_000_000;
        let mut heat = Heat::default();
        heat.mark_moved(Path::new("fresh"), now - 60);
        let mut open = file("open", 0, G);
        open.open = true;
        let mut linked = file("linked", 0, G);
        linked.nlink = 2;
        let huge = file("huge", 0, 100 * G);
        let fresh = file("fresh", 0, G);
        let ok = file("ok", 0, G);
        let moves = plan(
            &[open, linked, huge, fresh, ok],
            &[],
            &heat,
            &branches,
            &cfg(),
            G,
            now,
        );
        let names: Vec<_> = moves.iter().map(|m| m.rel.to_str().unwrap()).collect();
        assert_eq!(names, ["ok"]);
    }
}
