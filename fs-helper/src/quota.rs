use std::fs;
use std::path::Path;

use serde::Serialize;

const MAX_INVENTORY_ENTRIES: u64 = 200_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capacity {
    pub version: u8,
    pub quota_bytes: u64,
    pub used_bytes: u64,
    pub archive_budget_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuotaError {
    NotReady,
    IoFailed,
}

impl QuotaError {
    pub fn code(self) -> &'static str {
        match self {
            Self::NotReady => "NOT_READY",
            Self::IoFailed => "IO_FAILED",
        }
    }
}

pub fn inventory_used(root: &Path) -> Result<u64, QuotaError> {
    let mut total = 0_u64;
    let mut entries = 0_u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(directory) = stack.pop() {
        let iterator = fs::read_dir(&directory).map_err(|_| QuotaError::NotReady)?;
        for entry in iterator {
            let entry = entry.map_err(|_| QuotaError::NotReady)?;
            entries = entries.saturating_add(1);
            if entries > MAX_INVENTORY_ENTRIES {
                return Err(QuotaError::NotReady);
            }
            let metadata = fs::symlink_metadata(entry.path()).map_err(|_| QuotaError::NotReady)?;
            if metadata.file_type().is_symlink() {
                return Err(QuotaError::NotReady);
            }
            if metadata.is_dir() {
                stack.push(entry.path());
            } else if metadata.is_file() {
                total = total.saturating_add(metadata.len());
            } else {
                return Err(QuotaError::NotReady);
            }
        }
    }
    Ok(total)
}

pub fn capacity(
    root: &Path,
    quota_bytes: u64,
    min_free_disk_mb: u64,
) -> Result<Capacity, QuotaError> {
    let used = inventory_used(root)?;
    if used > quota_bytes {
        return Ok(Capacity {
            version: 1,
            quota_bytes,
            used_bytes: used,
            archive_budget_bytes: 0,
        });
    }
    let free = free_bytes(root)?;
    let reserve = min_free_disk_mb.saturating_mul(1024 * 1024);
    let free_headroom = free.saturating_sub(reserve);
    let inode_headroom = inode_headroom(root)?;
    let available = if inode_headroom < 1024 {
        0
    } else {
        free_headroom
    };
    Ok(Capacity {
        version: 1,
        quota_bytes,
        used_bytes: used,
        archive_budget_bytes: (quota_bytes - used).min(available),
    })
}

fn free_bytes(root: &Path) -> Result<u64, QuotaError> {
    let stat = statvfs(root)?;
    Ok(stat.f_bavail.saturating_mul(stat.f_frsize))
}

fn inode_headroom(root: &Path) -> Result<u64, QuotaError> {
    let stat = statvfs(root)?;
    Ok(stat.f_favail)
}

fn statvfs(root: &Path) -> Result<libc::statvfs, QuotaError> {
    let c_path = std::ffi::CString::new(root.as_os_str().as_encoded_bytes())
        .map_err(|_| QuotaError::NotReady)?;
    let mut stat = unsafe { std::mem::zeroed::<libc::statvfs>() };
    let result = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if result != 0 {
        return Err(QuotaError::IoFailed);
    }
    Ok(stat)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    struct Fixture(std::path::PathBuf);

    impl Fixture {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let root =
                std::env::temp_dir().join(format!("fs-helper-quota-{}-{id}", std::process::id()));
            fs::create_dir_all(&root).expect("root");
            Self(root)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn inventory_counts_files_and_rejects_symlinks() {
        let fixture = Fixture::new();
        fs::write(fixture.0.join("a"), b"1234").expect("a");
        fs::create_dir(fixture.0.join("dir")).expect("dir");
        fs::write(fixture.0.join("dir/b"), b"12").expect("b");
        assert_eq!(inventory_used(&fixture.0).expect("used"), 6);
        std::os::unix::fs::symlink("/etc/passwd", fixture.0.join("link")).expect("link");
        assert_eq!(
            inventory_used(&fixture.0).unwrap_err(),
            QuotaError::NotReady
        );
    }

    #[test]
    fn zero_budget_is_valid_when_quota_is_full() {
        let fixture = Fixture::new();
        fs::write(fixture.0.join("a"), b"1234").expect("a");
        let capacity = capacity(&fixture.0, 1, 0).expect("capacity");
        assert_eq!(capacity.used_bytes, 4);
        assert_eq!(capacity.archive_budget_bytes, 0);
    }

    #[test]
    fn free_floor_can_zero_the_budget() {
        let fixture = Fixture::new();
        let capacity = capacity(&fixture.0, u64::MAX, u64::MAX).expect("capacity");
        assert_eq!(capacity.archive_budget_bytes, 0);
    }
}
