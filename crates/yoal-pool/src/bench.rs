//! Built-in speed tests (D264, §6): disks and node-to-node links. Results are JSON.

use std::alloc::{Layout, alloc_zeroed, dealloc};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream, ToSocketAddrs};
use std::os::unix::fs::{FileExt, OpenOptionsExt};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use serde::Serialize;

const ALIGN: usize = 4096;

/// A heap buffer aligned for O_DIRECT.
pub(crate) struct AlignedBuf {
    ptr: *mut u8,
    len: usize,
}
// The buffer is plain owned memory.
unsafe impl Send for AlignedBuf {}
impl AlignedBuf {
    /// A zeroed buffer of at least `len` bytes, rounded up to the 4 KiB alignment.
    pub(crate) fn zeroed(len: usize) -> Self {
        let len = len.max(1).div_ceil(ALIGN) * ALIGN;
        let layout = Layout::from_size_align(len, ALIGN).unwrap();
        let ptr = unsafe { alloc_zeroed(layout) };
        assert!(!ptr.is_null());
        AlignedBuf { ptr, len }
    }
    fn new(len: usize) -> Self {
        let b = Self::zeroed(len);
        // Incompressible contents, so storage that compresses or dedups is measured honestly.
        let s = unsafe { std::slice::from_raw_parts_mut(b.ptr, b.len) };
        let mut x: u64 = 0x9E3779B97F4A7C15;
        for chunk in s.chunks_mut(8) {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            let bytes = x.to_le_bytes();
            chunk.copy_from_slice(&bytes[..chunk.len()]);
        }
        b
    }
    pub(crate) fn as_slice(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }
    pub(crate) fn as_mut(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.ptr, self.len) }
    }
}
impl Drop for AlignedBuf {
    fn drop(&mut self) {
        unsafe { dealloc(self.ptr, Layout::from_size_align(self.len, ALIGN).unwrap()) }
    }
}

#[derive(Debug, Serialize)]
pub struct DiskReport {
    pub path: String,
    /// false when the filesystem refused O_DIRECT (results then include page-cache effects)
    pub direct: bool,
    pub size_bytes: u64,
    pub seq_write_mbps: f64,
    pub seq_read_mbps: f64,
    pub rand_read_iops: f64,
    pub rand_read_p50_us: f64,
    pub flush_iops: f64,
    pub flush_p50_ms: f64,
    pub flush_p99_ms: f64,
}

fn pct(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    sorted[((sorted.len() - 1) as f64 * p).round() as usize]
}

fn open_test(path: &Path, direct: bool, create: bool) -> io::Result<File> {
    let mut o = OpenOptions::new();
    o.read(true).write(true);
    if create {
        o.create(true).truncate(true);
    }
    if direct {
        o.custom_flags(libc::O_DIRECT);
    }
    o.open(path)
}

/// Sequential write/read (1 MiB, O_DIRECT), 4 KiB random reads for `seconds`, and 4 KiB writes
/// with fdatasync after each for `seconds`. Uses a scratch file in `dir` and removes it.
pub fn disk(dir: &Path, size: u64, seconds: f64) -> Result<DiskReport> {
    if !dir.is_dir() {
        bail!("{} is not a directory", dir.display());
    }
    let path = dir.join(format!(".yoal-pool-bench-{}", std::process::id()));
    let result = disk_inner(dir, &path, size, seconds);
    let _ = fs::remove_file(&path);
    result
}

fn disk_inner(dir: &Path, path: &Path, size: u64, seconds: f64) -> Result<DiskReport> {
    let block = 1usize << 20;
    let size = (size / block as u64).max(16) * block as u64;
    let direct = open_test(path, true, true).is_ok();
    let buf = AlignedBuf::new(block);

    // Sequential write.
    let f = open_test(path, direct, true)?;
    let t = Instant::now();
    let mut off = 0;
    while off < size {
        f.write_all_at(buf.as_slice(), off)?;
        off += block as u64;
    }
    f.sync_data()?;
    let seq_write = size as f64 / t.elapsed().as_secs_f64() / 1e6;
    drop(f);
    drop_caches(path);

    // Sequential read.
    let f = open_test(path, direct, false)?;
    let mut rbuf = AlignedBuf::new(block);
    let t = Instant::now();
    let mut off = 0;
    while off < size {
        let n = f.read_at(rbuf.as_mut(), off)?;
        if n == 0 {
            break;
        }
        off += n as u64;
    }
    let seq_read = off as f64 / t.elapsed().as_secs_f64() / 1e6;

    // Random 4 KiB reads.
    let mut small = AlignedBuf::new(4096);
    let blocks = size / 4096;
    let mut x: u64 = 0x2545F4914F6CDD1D;
    let mut lat = Vec::new();
    let t = Instant::now();
    while t.elapsed().as_secs_f64() < seconds {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        let s = Instant::now();
        f.read_at(small.as_mut(), (x % blocks) * 4096)?;
        lat.push(s.elapsed().as_secs_f64() * 1e6);
    }
    let rand_iops = lat.len() as f64 / t.elapsed().as_secs_f64();
    lat.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let rand_p50 = pct(&lat, 0.5);
    drop(f);

    // Flush latency: 4 KiB write + fdatasync.
    let f = open_test(path, direct, false)?;
    let wbuf = AlignedBuf::new(4096);
    let mut flush = Vec::new();
    let t = Instant::now();
    let mut i = 0u64;
    while t.elapsed().as_secs_f64() < seconds {
        let s = Instant::now();
        f.write_all_at(wbuf.as_slice(), (i % blocks) * 4096)?;
        f.sync_data()?;
        flush.push(s.elapsed().as_secs_f64() * 1e3);
        i += 1;
    }
    let flush_iops = flush.len() as f64 / t.elapsed().as_secs_f64();
    flush.sort_by(|a, b| a.partial_cmp(b).unwrap());

    Ok(DiskReport {
        path: dir.display().to_string(),
        direct,
        size_bytes: size,
        seq_write_mbps: round1(seq_write),
        seq_read_mbps: round1(seq_read),
        rand_read_iops: rand_iops.round(),
        rand_read_p50_us: round1(rand_p50),
        flush_iops: flush_iops.round(),
        flush_p50_ms: round3(pct(&flush, 0.5)),
        flush_p99_ms: round3(pct(&flush, 0.99)),
    })
}

fn drop_caches(path: &Path) {
    if let Ok(f) = File::open(path) {
        use std::os::fd::AsRawFd;
        unsafe { libc::posix_fadvise(f.as_raw_fd(), 0, 0, libc::POSIX_FADV_DONTNEED) };
    }
}

fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}
fn round3(x: f64) -> f64 {
    (x * 1000.0).round() / 1000.0
}

// ---- network --------------------------------------------------------------------------------

const OP_SINK: u8 = b'S'; // client sends, server discards
const OP_SOURCE: u8 = b'R'; // server sends until the client closes
const OP_PING: u8 = b'P'; // echo 64-byte messages

fn handshake(s: &mut TcpStream, token: &str) -> io::Result<()> {
    let t = token.as_bytes();
    s.write_all(&(t.len() as u16).to_be_bytes())?;
    s.write_all(t)
}

fn check_token(s: &mut TcpStream, token: &str) -> io::Result<bool> {
    let mut len = [0u8; 2];
    s.read_exact(&mut len)?;
    let mut got = vec![0u8; u16::from_be_bytes(len) as usize];
    s.read_exact(&mut got)?;
    Ok(got == token.as_bytes())
}

/// Serve speed tests until killed, or for `limit`. Every connection must present `token`.
pub fn net_serve(addr: &str, token: &str, limit: Option<Duration>) -> Result<()> {
    let l = TcpListener::bind(addr).with_context(|| format!("binding {addr}"))?;
    eprintln!("yoal-pool bench: listening on {}", l.local_addr()?);
    if let Some(limit) = limit {
        // A one-off listener for a dashboard test: leave on time even mid-test.
        thread::spawn(move || {
            thread::sleep(limit);
            std::process::exit(0);
        });
    }
    for conn in l.incoming() {
        let Ok(mut s) = conn else { continue };
        let token = token.to_string();
        thread::spawn(move || {
            let _ = s.set_nodelay(true);
            if !matches!(check_token(&mut s, &token), Ok(true)) {
                return;
            }
            let mut op = [0u8];
            if s.read_exact(&mut op).is_err() {
                return;
            }
            let mut buf = vec![0u8; 1 << 20];
            match op[0] {
                OP_SINK => while matches!(s.read(&mut buf), Ok(n) if n > 0) {},
                OP_SOURCE => while s.write_all(&buf).is_ok() {},
                OP_PING => {
                    let mut m = [0u8; 64];
                    while s.read_exact(&mut m).is_ok() && s.write_all(&m).is_ok() {}
                }
                _ => {}
            }
        });
    }
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct NetReport {
    pub peer: String,
    pub streams: usize,
    pub seconds: f64,
    pub rtt_p50_ms: f64,
    pub rtt_p99_ms: f64,
    pub upload_gbps: f64,
    pub download_gbps: f64,
}

fn connect(addr: &str, token: &str, op: u8) -> Result<TcpStream> {
    let sa = addr.to_socket_addrs()?.next().context("no address")?;
    let mut s = TcpStream::connect_timeout(&sa, Duration::from_secs(5))
        .with_context(|| format!("connecting {addr}"))?;
    s.set_nodelay(true)?;
    handshake(&mut s, token)?;
    s.write_all(&[op])?;
    Ok(s)
}

fn throughput(addr: &str, token: &str, op: u8, streams: usize, seconds: f64) -> Result<f64> {
    let bytes = Arc::new(AtomicU64::new(0));
    let stop = Arc::new(AtomicBool::new(false));
    let mut threads = Vec::new();
    for _ in 0..streams {
        let mut s = connect(addr, token, op)?;
        let (bytes, stop) = (bytes.clone(), stop.clone());
        threads.push(thread::spawn(move || {
            let mut buf = vec![0u8; 1 << 20];
            while !stop.load(Ordering::Relaxed) {
                let r = if op == OP_SINK {
                    s.write(&buf)
                } else {
                    s.read(&mut buf)
                };
                match r {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        bytes.fetch_add(n as u64, Ordering::Relaxed);
                    }
                }
            }
            let _ = s.shutdown(std::net::Shutdown::Both);
        }));
    }
    // Skip the first half second (TCP slow start), then measure.
    thread::sleep(Duration::from_millis(500));
    let b0 = bytes.load(Ordering::Relaxed);
    let t = Instant::now();
    thread::sleep(Duration::from_secs_f64(seconds));
    let moved = bytes.load(Ordering::Relaxed) - b0;
    let el = t.elapsed().as_secs_f64();
    stop.store(true, Ordering::Relaxed);
    for t in threads {
        let _ = t.join();
    }
    Ok(moved as f64 * 8.0 / el / 1e9)
}

/// RTT (50 round trips), then upload and download with `streams` connections for `seconds` each.
pub fn net_run(addr: &str, token: &str, streams: usize, seconds: f64) -> Result<NetReport> {
    let mut s = connect(addr, token, OP_PING)?;
    let mut m = [7u8; 64];
    let mut rtts = Vec::new();
    for _ in 0..50 {
        let t = Instant::now();
        s.write_all(&m)?;
        s.read_exact(&mut m)?;
        rtts.push(t.elapsed().as_secs_f64() * 1e3);
    }
    drop(s);
    rtts.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let up = throughput(addr, token, OP_SINK, streams, seconds)?;
    let down = throughput(addr, token, OP_SOURCE, streams, seconds)?;
    Ok(NetReport {
        peer: addr.to_string(),
        streams,
        seconds,
        rtt_p50_ms: round3(pct(&rtts, 0.5)),
        rtt_p99_ms: round3(pct(&rtts, 0.99)),
        upload_gbps: (up * 100.0).round() / 100.0,
        download_gbps: (down * 100.0).round() / 100.0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_net_test() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap().to_string();
        drop(l);
        let a = addr.clone();
        thread::spawn(move || net_serve(&a, "t", None).unwrap());
        thread::sleep(Duration::from_millis(200));
        let r = net_run(&addr, "t", 2, 0.3).unwrap();
        assert!(r.upload_gbps > 0.0 && r.download_gbps > 0.0 && r.rtt_p50_ms > 0.0);
        assert!(
            connect(&addr, "wrong", OP_PING)
                .and_then(|mut s| {
                    s.write_all(&[0u8; 64])?;
                    let mut b = [0u8; 64];
                    Ok(s.read_exact(&mut b).is_err())
                })
                .unwrap(),
            "a bad token gets no echo"
        );
    }

    #[test]
    fn disk_test_on_tmp() {
        let d = std::env::temp_dir().join(format!("ypb-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        let r = disk(&d, 16 << 20, 0.2).unwrap();
        assert!(r.seq_write_mbps > 0.0 && r.seq_read_mbps > 0.0 && r.flush_iops > 0.0);
        fs::remove_dir_all(&d).unwrap();
    }
}
