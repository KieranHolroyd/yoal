//! Branch-relative filesystem calls. Every operation on a branch goes through the branch root's
//! `O_PATH` descriptor and a path relative to it (`openat`, `mkdirat`, `renameat2`, …), so a pool
//! path of up to PATH_MAX works even though `<branch root>/<pool path>` would not, and a symlink
//! swapped into the branch prefix cannot redirect us (docs/POOLFS.md §3.7).

use std::ffi::{CString, OsStr, OsString};
use std::fs::{File, Metadata};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};

/// The root of a branch, opened `O_PATH | O_DIRECTORY`.
#[derive(Debug)]
pub struct Root(OwnedFd);

impl Root {
    pub fn open(path: &Path) -> io::Result<Root> {
        let c = cstr(path.as_os_str())?;
        let fd = unsafe {
            libc::open(
                c.as_ptr(),
                libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Root(unsafe { OwnedFd::from_raw_fd(fd) }))
    }
    pub fn fd(&self) -> RawFd {
        self.0.as_raw_fd()
    }
}

fn cstr(s: &OsStr) -> io::Result<CString> {
    CString::new(s.as_bytes()).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))
}

/// A relative path for an `*at` call; the pool root ("") is ".".
pub fn crel(rel: &Path) -> io::Result<CString> {
    if rel.as_os_str().is_empty() {
        Ok(CString::new(".").unwrap())
    } else {
        cstr(rel.as_os_str())
    }
}

fn check(r: libc::c_int) -> io::Result<()> {
    if r < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn fd_file(fd: libc::c_int) -> io::Result<File> {
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

/// `lstat` relative to a directory: the entry itself, never a symlink's target.
pub fn lstat(dir: RawFd, rel: &Path) -> io::Result<Metadata> {
    let c = crel(rel)?;
    let f = fd_file(unsafe {
        libc::openat(
            dir,
            c.as_ptr(),
            libc::O_PATH | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    })?;
    f.metadata()
}

/// `openat` with `O_NOFOLLOW | O_CLOEXEC` added: the kernel resolves pool symlinks before asking
/// us, so a backing symlink here is never one we should follow.
pub fn open(dir: RawFd, rel: &Path, flags: i32, mode: u32) -> io::Result<File> {
    let c = crel(rel)?;
    fd_file(unsafe {
        libc::openat(
            dir,
            c.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            mode as libc::c_uint,
        )
    })
}

pub fn open_dir(dir: RawFd, rel: &Path) -> io::Result<File> {
    open(dir, rel, libc::O_RDONLY | libc::O_DIRECTORY, 0)
}

pub fn mkdir(dir: RawFd, rel: &Path, mode: u32) -> io::Result<()> {
    let c = crel(rel)?;
    check(unsafe { libc::mkdirat(dir, c.as_ptr(), mode as libc::mode_t) })
}

pub fn unlink(dir: RawFd, rel: &Path) -> io::Result<()> {
    let c = crel(rel)?;
    check(unsafe { libc::unlinkat(dir, c.as_ptr(), 0) })
}

pub fn rmdir(dir: RawFd, rel: &Path) -> io::Result<()> {
    let c = crel(rel)?;
    check(unsafe { libc::unlinkat(dir, c.as_ptr(), libc::AT_REMOVEDIR) })
}

pub fn rename(
    from_dir: RawFd,
    from: &Path,
    to_dir: RawFd,
    to: &Path,
    flags: u32,
) -> io::Result<()> {
    let (a, b) = (crel(from)?, crel(to)?);
    // The raw syscall: musl (the static release build) has no `renameat2` wrapper.
    let rc = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            from_dir,
            a.as_ptr(),
            to_dir,
            b.as_ptr(),
            flags,
        )
    };
    check(rc as libc::c_int)
}

pub fn link(dir: RawFd, from: &Path, to: &Path) -> io::Result<()> {
    let (a, b) = (crel(from)?, crel(to)?);
    check(unsafe { libc::linkat(dir, a.as_ptr(), dir, b.as_ptr(), 0) })
}

pub fn symlink(target: &Path, dir: RawFd, rel: &Path) -> io::Result<()> {
    let (t, c) = (cstr(target.as_os_str())?, crel(rel)?);
    check(unsafe { libc::symlinkat(t.as_ptr(), dir, c.as_ptr()) })
}

pub fn readlink(dir: RawFd, rel: &Path) -> io::Result<PathBuf> {
    let c = crel(rel)?;
    let mut buf = vec![0u8; libc::PATH_MAX as usize + 1];
    let n = unsafe { libc::readlinkat(dir, c.as_ptr(), buf.as_mut_ptr() as *mut _, buf.len()) };
    if n < 0 {
        return Err(io::Error::last_os_error());
    }
    buf.truncate(n as usize);
    Ok(PathBuf::from(OsString::from_vec(buf)))
}

pub fn mknod(dir: RawFd, rel: &Path, mode: u32, dev: u64) -> io::Result<()> {
    let c = crel(rel)?;
    check(unsafe { libc::mknodat(dir, c.as_ptr(), mode as libc::mode_t, dev as libc::dev_t) })
}

/// chmod; symlinks have no mode of their own on Linux, so callers skip them.
pub fn chmod(dir: RawFd, rel: &Path, mode: u32) -> io::Result<()> {
    let c = crel(rel)?;
    check(unsafe { libc::fchmodat(dir, c.as_ptr(), mode as libc::mode_t, 0) })
}

/// lchown; `u32::MAX` leaves that id unchanged.
pub fn chown(dir: RawFd, rel: &Path, uid: u32, gid: u32) -> io::Result<()> {
    let c = crel(rel)?;
    check(unsafe { libc::fchownat(dir, c.as_ptr(), uid, gid, libc::AT_SYMLINK_NOFOLLOW) })
}

pub fn utimens(dir: RawFd, rel: &Path, times: &[libc::timespec; 2]) -> io::Result<()> {
    let c = crel(rel)?;
    check(unsafe { libc::utimensat(dir, c.as_ptr(), times.as_ptr(), libc::AT_SYMLINK_NOFOLLOW) })
}

pub fn timespec(sec: i64, nsec: i64) -> libc::timespec {
    libc::timespec {
        tv_sec: sec as _,
        tv_nsec: nsec as _,
    }
}

pub fn truncate(dir: RawFd, rel: &Path, len: u64) -> io::Result<()> {
    open(dir, rel, libc::O_WRONLY, 0)?.set_len(len)
}

pub fn fsync_dir(dir: RawFd, rel: &Path) -> io::Result<()> {
    open_dir(dir, rel)?.sync_all()
}

/// Flush the whole filesystem a branch is on (`syncfs` needs a real descriptor, not O_PATH).
pub fn syncfs(dir: RawFd) -> io::Result<()> {
    let d = open_dir(dir, Path::new(""))?;
    check(unsafe { libc::syncfs(d.as_raw_fd()) })
}

/// Entries of a directory (without `.` and `..`), each with its lstat metadata.
pub fn read_dir(dir: RawFd, rel: &Path) -> io::Result<Vec<(OsString, Metadata)>> {
    read_dir_where(dir, rel, |_| false)
}

/// Like `read_dir`, but names for which `skip` returns true are dropped before their lstat.
pub fn read_dir_where(
    dir: RawFd,
    rel: &Path,
    mut skip: impl FnMut(&OsStr) -> bool,
) -> io::Result<Vec<(OsString, Metadata)>> {
    let d = open_dir(dir, rel)?;
    let dup = unsafe { libc::dup(d.as_raw_fd()) };
    if dup < 0 {
        return Err(io::Error::last_os_error());
    }
    let dp = unsafe { libc::fdopendir(dup) };
    if dp.is_null() {
        let e = io::Error::last_os_error();
        unsafe { libc::close(dup) };
        return Err(e);
    }
    let mut out = Vec::new();
    loop {
        let ent = unsafe { libc::readdir(dp) };
        if ent.is_null() {
            break;
        }
        let name = unsafe { std::ffi::CStr::from_ptr((*ent).d_name.as_ptr()) }.to_bytes();
        if name == b"." || name == b".." {
            continue;
        }
        let name = OsStr::from_bytes(name);
        if skip(name) {
            continue;
        }
        let name = name.to_os_string();
        if let Ok(m) = lstat(d.as_raw_fd(), Path::new(&name)) {
            out.push((name, m));
        }
    }
    unsafe { libc::closedir(dp) };
    Ok(out)
}

// ---- xattrs: the *xattrat syscalls (Linux 6.13), else the path-based l*xattr calls ----------

const SYS_SETXATTRAT: libc::c_long = 463;
const SYS_GETXATTRAT: libc::c_long = 464;
const SYS_LISTXATTRAT: libc::c_long = 465;
const SYS_REMOVEXATTRAT: libc::c_long = 466;

#[repr(C)]
struct XattrArgs {
    value: u64,
    size: u32,
    flags: u32,
}

fn enosys(r: isize) -> bool {
    r < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ENOSYS)
}

/// The full path, for kernels without the *xattrat calls (limited to PATH_MAX).
fn proc_path(dir: RawFd, rel: &Path) -> io::Result<CString> {
    let mut p = OsString::from(format!("/proc/self/fd/{dir}/"));
    p.push(rel.as_os_str());
    cstr(&p)
}

/// One getxattr call: returns the length (and fills `buf` when it is non-empty).
pub fn getxattr(dir: RawFd, rel: &Path, name: &OsStr, buf: &mut [u8]) -> io::Result<usize> {
    let (c, n) = (crel(rel)?, cstr(name)?);
    let mut args = XattrArgs {
        value: buf.as_mut_ptr() as u64,
        size: buf.len() as u32,
        flags: 0,
    };
    let r = unsafe {
        libc::syscall(
            SYS_GETXATTRAT,
            dir,
            c.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
            n.as_ptr(),
            &mut args as *mut XattrArgs,
            std::mem::size_of::<XattrArgs>(),
        )
    } as isize;
    let r = if enosys(r) {
        let p = proc_path(dir, rel)?;
        unsafe {
            libc::lgetxattr(
                p.as_ptr(),
                n.as_ptr(),
                buf.as_mut_ptr() as *mut _,
                buf.len(),
            )
        }
    } else {
        r
    };
    if r < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(r as usize)
    }
}

pub fn listxattr(dir: RawFd, rel: &Path, buf: &mut [u8]) -> io::Result<usize> {
    let c = crel(rel)?;
    let r = unsafe {
        libc::syscall(
            SYS_LISTXATTRAT,
            dir,
            c.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
            buf.as_mut_ptr(),
            buf.len(),
        )
    } as isize;
    let r = if enosys(r) {
        let p = proc_path(dir, rel)?;
        unsafe { libc::llistxattr(p.as_ptr(), buf.as_mut_ptr() as *mut _, buf.len()) }
    } else {
        r
    };
    if r < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(r as usize)
    }
}

pub fn setxattr(dir: RawFd, rel: &Path, name: &OsStr, value: &[u8], flags: i32) -> io::Result<()> {
    let (c, n) = (crel(rel)?, cstr(name)?);
    let args = XattrArgs {
        value: value.as_ptr() as u64,
        size: value.len() as u32,
        flags: flags as u32,
    };
    let r = unsafe {
        libc::syscall(
            SYS_SETXATTRAT,
            dir,
            c.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
            n.as_ptr(),
            &args as *const XattrArgs,
            std::mem::size_of::<XattrArgs>(),
        )
    } as isize;
    if enosys(r) {
        let p = proc_path(dir, rel)?;
        return check(unsafe {
            libc::lsetxattr(
                p.as_ptr(),
                n.as_ptr(),
                value.as_ptr() as *const _,
                value.len(),
                flags,
            )
        });
    }
    if r < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub fn removexattr(dir: RawFd, rel: &Path, name: &OsStr) -> io::Result<()> {
    let (c, n) = (crel(rel)?, cstr(name)?);
    let r = unsafe {
        libc::syscall(
            SYS_REMOVEXATTRAT,
            dir,
            c.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
            n.as_ptr(),
        )
    } as isize;
    if enosys(r) {
        let p = proc_path(dir, rel)?;
        return check(unsafe { libc::lremovexattr(p.as_ptr(), n.as_ptr()) });
    }
    if r < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// Read a whole xattr value or name list, retrying if it grows between the two calls.
pub fn read_xattr(f: impl Fn(&mut [u8]) -> io::Result<usize>) -> io::Result<Vec<u8>> {
    loop {
        let len = f(&mut [])?;
        let mut buf = vec![0u8; len];
        match f(&mut buf) {
            Ok(n) => {
                buf.truncate(n);
                return Ok(buf);
            }
            Err(e) if e.raw_os_error() == Some(libc::ERANGE) => continue,
            Err(e) => return Err(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_relative_paths_work_where_absolute_ones_would_not() {
        let tmp = tempfile::tempdir().unwrap();
        // A branch root with a long path of its own, as real mounts can have.
        let base = tmp.path().join("p".repeat(200));
        std::fs::create_dir(&base).unwrap();
        let root = Root::open(&base).unwrap();
        // ~3,900 bytes relative: fine for *at calls, over PATH_MAX once the root is prefixed.
        let mut rel = PathBuf::new();
        for i in 0..16 {
            let comp = format!("{i:02}{}", "x".repeat(240));
            rel.push(&comp);
            mkdir(root.fd(), &rel, 0o755).unwrap();
        }
        assert!(base.join(&rel).join("file").as_os_str().len() > libc::PATH_MAX as usize);
        assert!(
            std::fs::metadata(base.join(&rel)).is_err(),
            "the absolute path is too long"
        );
        let f = rel.join("file");
        open(root.fd(), &f, libc::O_CREAT | libc::O_WRONLY, 0o644).unwrap();
        assert!(lstat(root.fd(), &f).unwrap().is_file());
        symlink(Path::new("file"), root.fd(), &rel.join("ln")).unwrap();
        assert_eq!(
            readlink(root.fd(), &rel.join("ln")).unwrap(),
            PathBuf::from("file")
        );
        assert!(
            lstat(root.fd(), &rel.join("ln"))
                .unwrap()
                .file_type()
                .is_symlink(),
            "lstat does not follow"
        );
        let names: Vec<_> = read_dir(root.fd(), &rel)
            .unwrap()
            .into_iter()
            .map(|(n, _)| n)
            .collect();
        assert_eq!(names.len(), 2);
        setxattr(root.fd(), &f, OsStr::new("user.t"), b"v", 0).unwrap();
        let v = read_xattr(|b| getxattr(root.fd(), &f, OsStr::new("user.t"), b)).unwrap();
        assert_eq!(v, b"v");
        rename(root.fd(), &f, root.fd(), &rel.join("moved"), 0).unwrap();
        unlink(root.fd(), &rel.join("moved")).unwrap();
    }
}
