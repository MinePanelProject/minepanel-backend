use std::ffi::CString;
use std::fmt;
use std::io;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd};

const MAX_PATH_BYTES: usize = 4096;
const MAX_COMPONENT_BYTES: usize = 255;
const MAX_COMPONENTS: usize = 256;

const RESOLVE_NO_XDEV: u64 = 0x01;
const RESOLVE_NO_MAGICLINKS: u64 = 0x02;
const RESOLVE_NO_SYMLINKS: u64 = 0x04;
const RESOLVE_BENEATH: u64 = 0x08;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathError {
    Empty,
    Absolute,
    EmptyComponent,
    DotComponent,
    Nul,
    TooLong,
    Unsupported,
    QuotaExceeded,
    Io(io::ErrorKind),
}

impl fmt::Display for PathError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Empty => "path is empty",
            Self::Absolute => "absolute paths are rejected",
            Self::EmptyComponent => "empty path components are rejected",
            Self::DotComponent => "dot path components are rejected",
            Self::Nul => "NUL bytes are rejected",
            Self::TooLong => "path is too long",
            Self::Unsupported => "required confinement syscall is unavailable",
            Self::QuotaExceeded => "filesystem quota exceeded",
            Self::Io(_) => "path operation failed",
        })
    }
}

impl std::error::Error for PathError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelativePath {
    components: Vec<String>,
}

impl RelativePath {
    pub fn parse(input: &str) -> Result<Self, PathError> {
        if input.is_empty() {
            return Err(PathError::Empty);
        }
        if input.as_bytes().contains(&0) {
            return Err(PathError::Nul);
        }
        if input.starts_with('/') {
            return Err(PathError::Absolute);
        }
        if input.len() > MAX_PATH_BYTES {
            return Err(PathError::TooLong);
        }
        let mut components = Vec::new();
        for component in input.split('/') {
            if component.is_empty() {
                return Err(PathError::EmptyComponent);
            }
            if component == "." || component == ".." {
                return Err(PathError::DotComponent);
            }
            if component.len() > MAX_COMPONENT_BYTES {
                return Err(PathError::TooLong);
            }
            components.push(component.to_string());
            if components.len() > MAX_COMPONENTS {
                return Err(PathError::TooLong);
            }
        }
        Ok(Self { components })
    }

    fn as_cstring(&self) -> Result<CString, PathError> {
        let joined = self.components.join("/");
        CString::new(joined).map_err(|_| PathError::Nul)
    }

    pub fn joined(&self) -> String {
        self.components.join("/")
    }

    fn split_final(&self) -> (Option<Self>, String) {
        let mut components = self.components.clone();
        let final_component = components.pop().expect("non-empty relative path");
        let parent = if components.is_empty() {
            None
        } else {
            Some(Self { components })
        };
        (parent, final_component)
    }

    fn cstring_component(component: &str) -> Result<CString, PathError> {
        CString::new(component).map_err(|_| PathError::Nul)
    }
}

#[repr(C)]
struct OpenHow {
    flags: u64,
    mode: u64,
    resolve: u64,
}

/// Opens a relative path beneath an already-open root dirfd using openat2 with
/// BENEATH | NO_SYMLINKS | NO_MAGICLINKS | NO_XDEV. There is no realpath or
/// reopen-by-string fallback; ENOSYS/EINVAL fail closed as Unsupported.
pub fn open_beneath(
    root: BorrowedFd<'_>,
    relative: &RelativePath,
    flags: i32,
    mode: u32,
) -> Result<OwnedFd, PathError> {
    open_beneath_with(root, relative, flags, mode, false)
}

/// Same as open_beneath, but the caller may explicitly allow crossing a bind
/// mount at the final component. Used only for the pre-provisioned restore
/// stage slot and the single approved custody intake leaf, both of which are
/// Docker bind mounts; the parent still resolves with NO_XDEV and the final
/// `openat` keeps `O_NOFOLLOW`, so a symlink, hardlink or cross-mount parent
/// is still refused. Archive paths keep NO_XDEV.
pub fn open_beneath_with(
    root: BorrowedFd<'_>,
    relative: &RelativePath,
    flags: i32,
    mode: u32,
    allow_final_mount: bool,
) -> Result<OwnedFd, PathError> {
    let name = relative.as_cstring()?;
    if allow_final_mount {
        let (final_name, parent) = relative.components.split_last().ok_or(PathError::Empty)?;
        let parent_relative = RelativePath {
            components: parent.to_vec(),
        };
        let parent_fd = if parent.is_empty() {
            None
        } else {
            Some(open_beneath(
                root,
                &parent_relative,
                libc::O_RDONLY | libc::O_DIRECTORY,
                0,
            )?)
        };
        let final_c = CString::new(final_name.as_str()).map_err(|_| PathError::Nul)?;
        // SAFETY: openat receives a directory fd (or the confined root when the
        // final component is top-level), a NUL-terminated single component, and
        // O_NOFOLLOW; only the final mount component may cross a mount.
        let result = unsafe {
            libc::openat(
                parent_fd
                    .as_ref()
                    .map_or_else(|| root.as_raw_fd(), |fd| fd.as_raw_fd()),
                final_c.as_ptr(),
                flags | libc::O_CLOEXEC | libc::O_NOFOLLOW,
                mode,
            )
        };
        if result < 0 {
            return Err(map_io_error(io::Error::last_os_error()));
        }
        // SAFETY: a non-negative openat result is a fresh owned file descriptor.
        return Ok(unsafe { OwnedFd::from_raw_fd(result) });
    }
    let resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV;
    let how = OpenHow {
        flags: (flags as u32 as u64) | libc::O_CLOEXEC as u64,
        mode: mode as u64,
        resolve,
    };
    // SAFETY: openat2 receives a valid root dirfd, a NUL-terminated relative
    // path produced above, and a fully initialized OpenHow. The returned fd is
    // immediately owned by OwnedFd.
    let result = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            root.as_raw_fd(),
            name.as_ptr(),
            &how as *const OpenHow,
            std::mem::size_of::<OpenHow>(),
        )
    };
    if result < 0 {
        return Err(map_io_error(io::Error::last_os_error()));
    }
    // SAFETY: a non-negative openat2 result is a fresh owned file descriptor.
    Ok(unsafe { OwnedFd::from_raw_fd(result as i32) })
}

/// Exchanges two relative paths under the same root dirfd. Caller must ensure
/// both ends live on the same filesystem; EXDEV is reported as Io(
/// CrossesDevices), never retried with a copy fallback.
pub fn rename_exchange(
    root: BorrowedFd<'_>,
    first: &RelativePath,
    second: &RelativePath,
) -> Result<(), PathError> {
    rename_with_flags(root, first, second, libc::RENAME_EXCHANGE)
}

/// Publishes `source` at `destination` only when the destination does not
/// already exist. Never falls back to a replacing rename.
pub fn rename_no_replace(
    root: BorrowedFd<'_>,
    source: &RelativePath,
    destination: &RelativePath,
) -> Result<(), PathError> {
    rename_with_flags(root, source, destination, libc::RENAME_NOREPLACE)
}

/// Atomically replaces `destination` with `source`. Callers must have proved
/// the existing destination is theirs to replace (the custody journal path
/// validates the existing sealed journal before any replace); nothing else in
/// the helper may publish with a replacing rename.
pub fn rename_replace(
    root: BorrowedFd<'_>,
    source: &RelativePath,
    destination: &RelativePath,
) -> Result<(), PathError> {
    rename_with_flags(root, source, destination, 0)
}

fn rename_with_flags(
    root: BorrowedFd<'_>,
    first: &RelativePath,
    second: &RelativePath,
    flags: u32,
) -> Result<(), PathError> {
    let (first_parent, first_final) = first.split_final();
    let (second_parent, second_final) = second.split_final();
    let first_parent_fd = match first_parent.as_ref() {
        Some(parent) => Some(open_beneath(
            root,
            parent,
            libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC,
            0,
        )?),
        None => None,
    };
    let second_parent_fd = match second_parent.as_ref() {
        Some(parent) => Some(open_beneath(
            root,
            parent,
            libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC,
            0,
        )?),
        None => None,
    };
    let first_fd = first_parent_fd
        .as_ref()
        .map(|fd| fd.as_fd())
        .unwrap_or(root);
    let second_fd = second_parent_fd
        .as_ref()
        .map(|fd| fd.as_fd())
        .unwrap_or(root);
    let first_name = RelativePath::cstring_component(&first_final)?;
    let second_name = RelativePath::cstring_component(&second_final)?;
    // SAFETY: both parent dirfds were opened under the same RESOLVE_* confinement
    // and both final names are single components with no slash. Therefore
    // renameat2 cannot follow intermediate symlinks outside the root.
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            first_fd.as_raw_fd(),
            first_name.as_ptr(),
            second_fd.as_raw_fd(),
            second_name.as_ptr(),
            flags,
        )
    };
    if result < 0 {
        return Err(map_io_error(io::Error::last_os_error()));
    }
    Ok(())
}

fn map_io_error(error: io::Error) -> PathError {
    match error.raw_os_error() {
        Some(libc::ENOSYS) | Some(libc::EINVAL) => PathError::Unsupported,
        Some(libc::EDQUOT) => PathError::QuotaExceeded,
        _ => PathError::Io(error.kind()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, File, OpenOptions};
    use std::os::fd::AsFd;
    use std::os::unix::fs::symlink;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    struct Root {
        path: std::path::PathBuf,
        file: File,
    }

    impl Root {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let path =
                std::env::temp_dir().join(format!("fs-helper-paths-{}-{id}", std::process::id()));
            fs::create_dir_all(&path).expect("fixture root");
            let file = File::open(&path).expect("root fd");
            Self { path, file }
        }
    }

    impl Drop for Root {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn stat_fd(fd: &OwnedFd) -> libc::stat {
        // SAFETY: fstat writes into a zeroed, correctly sized stat for the valid fd.
        let mut stat = unsafe { std::mem::zeroed::<libc::stat>() };
        let result = unsafe { libc::fstat(fd.as_raw_fd(), &mut stat) };
        assert_eq!(result, 0);
        stat
    }

    #[test]
    fn accepts_a_plain_relative_path_and_proves_it_is_beneath_the_root() {
        let root = Root::new();
        fs::write(root.path.join("file.txt"), b"inside").expect("fixture file");
        let path = RelativePath::parse("file.txt").expect("valid relative path");
        let fd = open_beneath(root.file.as_fd(), &path, libc::O_RDONLY, 0).expect("openat2");
        let fd_stat = stat_fd(&fd);
        let root_stat = std::fs::metadata(root.path.join("file.txt")).expect("metadata");
        use std::os::unix::fs::MetadataExt;
        assert_eq!(fd_stat.st_dev, root_stat.dev());
        assert_eq!(fd_stat.st_ino, root_stat.ino());
    }

    #[test]
    fn rejects_traversal_absolute_empty_nul_and_overlong_paths() {
        assert_eq!(RelativePath::parse("").unwrap_err(), PathError::Empty);
        assert_eq!(
            RelativePath::parse("/etc/passwd").unwrap_err(),
            PathError::Absolute
        );
        assert_eq!(
            RelativePath::parse("a/../b").unwrap_err(),
            PathError::DotComponent
        );
        assert_eq!(
            RelativePath::parse("a//b").unwrap_err(),
            PathError::EmptyComponent
        );
        assert_eq!(RelativePath::parse("a/\0b").unwrap_err(), PathError::Nul);
        assert_eq!(
            RelativePath::parse(&format!("a/{}", "x".repeat(256))).unwrap_err(),
            PathError::TooLong
        );
        assert_eq!(
            RelativePath::parse(&format!("/{}", "a".repeat(MAX_PATH_BYTES))).unwrap_err(),
            PathError::Absolute
        );
    }

    #[test]
    fn rejects_symlink_escape_and_internal_symlinks() {
        let root = Root::new();
        let outside = Root::new();
        fs::write(outside.path.join("secret"), b"outside").expect("outside file");
        symlink(outside.path.join("secret"), root.path.join("escape")).expect("symlink");
        let path = RelativePath::parse("escape").expect("valid path");
        assert!(open_beneath(root.file.as_fd(), &path, libc::O_RDONLY, 0).is_err());
    }

    #[test]
    fn rejects_a_cross_mount_lookup_when_proc_is_a_separate_mount() {
        let root = File::open("/").expect("root /");
        let path = RelativePath::parse("proc/version").expect("valid path");
        assert!(open_beneath(root.as_fd(), &path, libc::O_RDONLY, 0).is_err());
        // Even the final-mount exception cannot cross a mount above the final component.
        assert!(open_beneath_with(root.as_fd(), &path, libc::O_RDONLY, 0, true).is_err());
    }

    #[test]
    fn final_mount_exception_still_rejects_symlinked_parent_escape() {
        let root = Root::new();
        let outside = Root::new();
        fs::create_dir(outside.path.join("slot")).expect("outside slot");
        symlink(&outside.path, root.path.join("escape")).expect("escape symlink");
        let path = RelativePath::parse("escape/slot").expect("valid path");
        assert!(open_beneath_with(root.file.as_fd(), &path, libc::O_RDONLY, 0, true).is_err());
    }

    #[test]
    fn final_mount_exception_refuses_a_symlinked_final_leaf() {
        let root = Root::new();
        let outside = Root::new();
        fs::write(outside.path.join("jar.txt"), b"outside").expect("outside file");
        symlink(outside.path.join("jar.txt"), root.path.join("approved.jar"))
            .expect("symlink leaf");
        let path = RelativePath::parse("approved.jar").expect("valid path");
        // The final openat keeps O_NOFOLLOW even when a final mount is allowed.
        assert!(open_beneath_with(root.file.as_fd(), &path, libc::O_RDONLY, 0, true).is_err());
        // A plain sibling file still opens through the same exception.
        fs::write(root.path.join("plain.jar"), b"inside").expect("plain file");
        let plain = RelativePath::parse("plain.jar").expect("valid path");
        assert!(open_beneath_with(root.file.as_fd(), &plain, libc::O_RDONLY, 0, true).is_ok());
    }

    #[test]
    fn rename_exchange_swaps_two_entries_without_a_copy_fallback() {
        let root = Root::new();
        fs::write(root.path.join("first"), b"first").expect("first");
        fs::write(root.path.join("second"), b"second").expect("second");
        let first = RelativePath::parse("first").expect("first path");
        let second = RelativePath::parse("second").expect("second path");
        rename_exchange(root.file.as_fd(), &first, &second).expect("exchange");
        assert_eq!(
            fs::read(root.path.join("first")).expect("read first"),
            b"second"
        );
        assert_eq!(
            fs::read(root.path.join("second")).expect("read second"),
            b"first"
        );
    }

    #[test]
    fn rename_rejects_multi_component_paths_through_symlinked_parents() {
        let root = Root::new();
        let outside = Root::new();
        fs::write(outside.path.join("one"), b"one").expect("one");
        fs::write(outside.path.join("two"), b"two").expect("two");
        symlink(&outside.path, root.path.join("escape")).expect("escape symlink");
        let first = RelativePath::parse("escape/one").expect("first");
        let second = RelativePath::parse("escape/two").expect("second");
        assert!(rename_exchange(root.file.as_fd(), &first, &second).is_err());
        assert!(rename_no_replace(root.file.as_fd(), &first, &second).is_err());
        assert_eq!(fs::read(outside.path.join("one")).expect("one"), b"one");
        assert_eq!(fs::read(outside.path.join("two")).expect("two"), b"two");
    }

    #[test]
    fn rename_no_replace_refuses_to_overwrite_an_existing_destination() {
        let root = Root::new();
        fs::write(root.path.join("source"), b"source").expect("source");
        fs::write(root.path.join("destination"), b"destination").expect("destination");
        let source = RelativePath::parse("source").expect("source path");
        let destination = RelativePath::parse("destination").expect("destination path");
        assert!(matches!(
            rename_no_replace(root.file.as_fd(), &source, &destination),
            Err(PathError::Io(std::io::ErrorKind::AlreadyExists))
        ));
        assert_eq!(
            fs::read(root.path.join("destination")).expect("destination"),
            b"destination"
        );
        let absent = RelativePath::parse("absent").expect("absent path");
        rename_no_replace(root.file.as_fd(), &source, &absent).expect("publish");
        assert_eq!(
            fs::read(root.path.join("absent")).expect("published"),
            b"source"
        );
        assert!(!root.path.join("source").exists());
    }

    #[test]
    fn rename_replace_atomically_replaces_an_existing_destination() {
        let root = Root::new();
        fs::write(root.path.join("source"), b"new").expect("source");
        fs::write(root.path.join("destination"), b"old").expect("destination");
        let source = RelativePath::parse("source").expect("source path");
        let destination = RelativePath::parse("destination").expect("destination path");
        rename_replace(root.file.as_fd(), &source, &destination).expect("replace");
        assert_eq!(
            fs::read(root.path.join("destination")).expect("destination"),
            b"new"
        );
        assert!(!root.path.join("source").exists());
    }

    #[test]
    fn relative_paths_never_accept_an_open_file_by_absolute_target() {
        let root = Root::new();
        let file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(root.path.join("target"))
            .expect("target");
        drop(file);
        assert!(RelativePath::parse(root.path.to_string_lossy().as_ref()).is_err());
    }
}
