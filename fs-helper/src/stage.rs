use std::fs::{self, File};
use std::io;
use std::os::fd::{AsFd, AsRawFd};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use crate::paths::{open_beneath_with, RelativePath};

const FS_IOC_FSGETXATTR: libc::c_ulong = 0x801c_581f;

#[repr(C)]
struct Fsxattr {
    fsx_xflags: u32,
    fsx_extsize: u32,
    fsx_nextents: u32,
    fsx_projid: u32,
    fsx_cowextsize: u32,
    fsx_pad: [u8; 8],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StageError {
    Missing,
    NotDirectory,
    Symlink,
    NotEmpty,
    ProfileUnavailable,
    IdentityMismatch,
    InsufficientBytes,
    InsufficientInodes,
    CleanupFailed,
    IoFailed,
}

impl StageError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Missing => "STAGE_MISSING",
            Self::NotDirectory => "STAGE_NOT_DIRECTORY",
            Self::Symlink => "STAGE_SYMLINK",
            Self::NotEmpty => "STAGE_NOT_EMPTY",
            Self::ProfileUnavailable => "QUOTA_PROFILE_UNAVAILABLE",
            Self::IdentityMismatch => "STAGE_IDENTITY_MISMATCH",
            Self::InsufficientBytes => "INSUFFICIENT_STAGE_BYTES",
            Self::InsufficientInodes => "INSUFFICIENT_STAGE_INODES",
            Self::CleanupFailed => "STAGE_CLEANUP_FAILED",
            Self::IoFailed => "STAGE_IO_FAILED",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StageIdentity {
    pub device: u64,
    pub inode: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StageProfile {
    pub identity: StageIdentity,
    pub project_id: u32,
    pub available_bytes: u64,
    pub available_inodes: u64,
}

/// Opens the pre-provisioned slot and proves the extract profile before any
/// archive parse. No directory is created: a missing slot is a fail-closed
/// provisioning error.
pub fn inspect_stage(
    stage_root_path: &Path,
    stage_root: &File,
    relative: &RelativePath,
    min_bytes: u64,
    min_inodes: u64,
) -> Result<StageProfile, StageError> {
    let root_stat = stage_root.metadata().map_err(|_| StageError::IoFailed)?;
    if !root_stat.is_dir() {
        return Err(StageError::NotDirectory);
    }
    let slot_path = stage_root_path.join(relative.joined());
    let path_stat = fs::symlink_metadata(&slot_path).map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => StageError::Missing,
        _ => StageError::IoFailed,
    })?;
    if path_stat.file_type().is_symlink() {
        return Err(StageError::Symlink);
    }
    if !path_stat.is_dir() {
        return Err(StageError::NotDirectory);
    }
    let fd = open_beneath_with(
        stage_root.as_fd(),
        relative,
        libc::O_RDONLY | libc::O_DIRECTORY,
        0,
        true,
    )
    .map_err(|_| StageError::IoFailed)?;
    let slot = File::from(fd);
    let slot_stat = slot.metadata().map_err(|_| StageError::IoFailed)?;
    if slot_stat.dev() != path_stat.dev() || slot_stat.ino() != path_stat.ino() {
        return Err(StageError::IdentityMismatch);
    }
    // The stage root is the container filesystem when only the exact slot is
    // bind-mounted; the slot itself is the quota-backed identity that matters.
    let mut entries = fs::read_dir(&slot_path).map_err(|_| StageError::IoFailed)?;
    if entries.next().is_some() {
        return Err(StageError::NotEmpty);
    }
    let project_id = project_id(&slot).ok_or(StageError::ProfileUnavailable)?;
    if project_id == 0 {
        return Err(StageError::ProfileUnavailable);
    }
    let (available_bytes, available_inodes) =
        headroom(&slot).ok_or(StageError::ProfileUnavailable)?;
    if available_bytes < min_bytes {
        return Err(StageError::InsufficientBytes);
    }
    if available_inodes < min_inodes {
        return Err(StageError::InsufficientInodes);
    }
    Ok(StageProfile {
        identity: StageIdentity {
            device: slot_stat.dev(),
            inode: slot_stat.ino(),
        },
        project_id,
        available_bytes,
        available_inodes,
    })
}

pub fn recheck_identity(
    stage_root_path: &Path,
    relative: &RelativePath,
    expected: StageIdentity,
) -> Result<(), StageError> {
    let slot_path = stage_root_path.join(relative.joined());
    let stat = fs::symlink_metadata(&slot_path).map_err(|_| StageError::IoFailed)?;
    if stat.file_type().is_symlink() {
        return Err(StageError::Symlink);
    }
    if !stat.is_dir() {
        return Err(StageError::NotDirectory);
    }
    if stat.dev() != expected.device || stat.ino() != expected.inode {
        return Err(StageError::IdentityMismatch);
    }
    Ok(())
}

/// Removes only the dedicated, still-empty-before-use slot after a failed
/// extraction. Identity is checked immediately before the removal so a swapped
/// path cannot redirect cleanup outside the pre-provisioned slot.
pub fn cleanup_stage(
    stage_root_path: &Path,
    relative: &RelativePath,
    expected: StageIdentity,
) -> Result<(), StageError> {
    recheck_identity(stage_root_path, relative, expected)?;
    let slot_path = stage_root_path.join(relative.joined());
    fs::remove_dir_all(&slot_path).map_err(|_| StageError::CleanupFailed)?;
    Ok(())
}

pub fn slot_path(stage_root_path: &Path, relative: &RelativePath) -> PathBuf {
    stage_root_path.join(relative.joined())
}

fn project_id(slot: &File) -> Option<u32> {
    let mut xattr = Fsxattr {
        fsx_xflags: 0,
        fsx_extsize: 0,
        fsx_nextents: 0,
        fsx_projid: 0,
        fsx_cowextsize: 0,
        fsx_pad: [0; 8],
    };
    // SAFETY: the ioctl number matches struct fsxattr (28 bytes) and the
    // initialized destination is writable for the duration of the call.
    let result = unsafe { libc::ioctl(slot.as_raw_fd(), FS_IOC_FSGETXATTR as _, &mut xattr) };
    if result == 0 {
        Some(xattr.fsx_projid)
    } else {
        None
    }
}

fn headroom(slot: &File) -> Option<(u64, u64)> {
    // SAFETY: fstatvfs writes only into the initialized statvfs value and the
    // fd is owned by the caller.
    let mut stat = unsafe { std::mem::zeroed::<libc::statvfs>() };
    if unsafe { libc::fstatvfs(slot.as_raw_fd(), &mut stat) } != 0 {
        return None;
    }
    let bytes = stat.f_bavail.saturating_mul(stat.f_frsize);
    Some((bytes, stat.f_favail))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let root =
                std::env::temp_dir().join(format!("fs-helper-stage-{}-{id}", std::process::id()));
            fs::create_dir_all(&root).expect("stage root");
            Self(root)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn stage_profile_fails_closed_without_a_project_quota_id() {
        let fixture = Fixture::new();
        let slot = fixture.0.join("server/restore");
        fs::create_dir_all(&slot).expect("slot");
        let root = File::open(&fixture.0).expect("root");
        let relative = RelativePath::parse("server/restore").expect("relative");
        let result = inspect_stage(&fixture.0, &root, &relative, 0, 0);
        assert_eq!(result, Err(StageError::ProfileUnavailable));
    }

    #[test]
    fn stage_rejects_nonempty_slots_and_symlinks_before_use() {
        let fixture = Fixture::new();
        let slot = fixture.0.join("server/restore");
        fs::create_dir_all(&slot).expect("slot");
        fs::write(slot.join("leftover"), b"x").expect("leftover");
        let root = File::open(&fixture.0).expect("root");
        let relative = RelativePath::parse("server/restore").expect("relative");
        assert_eq!(
            inspect_stage(&fixture.0, &root, &relative, 0, 0),
            Err(StageError::NotEmpty)
        );
        fs::remove_file(slot.join("leftover")).expect("remove leftover");
        let other = fixture.0.join("other");
        fs::create_dir(&other).expect("other");
        symlink(&other, fixture.0.join("link")).expect("link");
        let link_relative = RelativePath::parse("link").expect("link relative");
        assert_eq!(
            inspect_stage(&fixture.0, &root, &link_relative, 0, 0),
            Err(StageError::Symlink)
        );
    }
}
