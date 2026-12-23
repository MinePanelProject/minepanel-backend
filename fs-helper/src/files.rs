use std::collections::HashMap;
use std::ffi::CString;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::SocketAddr;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
#[cfg(test)]
thread_local! {
    static FAIL_WORKSPACE_FSYNC: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path as AxumPath, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use futures_core::Stream;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;

use crate::auth::is_authorized;
use crate::paths::{open_beneath, RelativePath};

pub const FILES_PROFILE: &str = "files-v1";
pub const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
pub const MAX_CHUNK_BYTES: usize = 64 * 1024;
pub const PAYLOAD_IDLE_SECONDS: u64 = 5;
pub const PAYLOAD_TOTAL_SECONDS: u64 = 30;
pub const MAX_DEADLINE_SECONDS: u64 = 30 * 60;
pub const MAX_NAME_CHARS: usize = 63;
const DEFAULT_BIND: &str = "0.0.0.0:8091";
const DEFAULT_SECRET_FILE: &str = "/run/secrets/fs_helper_token";
const TMP_DIR: &str = ".minepanel-tmp";
const LOCK_XATTR: &str = "user.minepanel.version";
const RENAME_NOREPLACE: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilesConfigError {
    NotCanonicalWorkspace,
    WorkspaceMissing,
    WorkspaceNotDirectory,
    WorkspaceOwner,
    LockMissing,
    LockInvalid,
    LockBusy,
    ProfileInvalid,
    EpochInvalid,
    XattrUnsupported,
    RenameUnsupported,
    Openat2Unsupported,
    SecretInvalid,
    WorkspaceBoundary,
    WorkspaceEntryInvalid,
    WorkspaceOperationActive,
    CapacityInvalid,
    CapacityUnavailable,
}

impl FilesConfigError {
    pub fn message(self) -> &'static str {
        match self {
            Self::NotCanonicalWorkspace => "files workspace root is not canonical",
            Self::WorkspaceMissing => "files workspace is missing",
            Self::WorkspaceNotDirectory => "files workspace is not a directory",
            Self::WorkspaceOwner => "files workspace must be owned by 1000:1000",
            Self::LockMissing => "files lock inode is missing",
            Self::LockInvalid => "files lock inode is invalid",
            Self::LockBusy => "files lock is already held",
            Self::ProfileInvalid => "FS_FILES_PROFILE must be files-v1",
            Self::EpochInvalid => "FS_FILES_EPOCH is invalid",
            Self::XattrUnsupported => "user xattrs are unsupported",
            Self::RenameUnsupported => "renameat2 RENAME_NOREPLACE is unsupported",
            Self::Openat2Unsupported => "openat2 is unsupported",
            Self::SecretInvalid => "files bearer secret is invalid",
            Self::WorkspaceBoundary => "files workspace contains an unknown entry",
            Self::WorkspaceEntryInvalid => "files workspace entry is invalid",
            Self::WorkspaceOperationActive => "files workspace has an active operation",
            Self::CapacityInvalid => "FS_FILES_QUOTA_* is invalid",
            Self::CapacityUnavailable => "files workspace capacity is unavailable",
        }
    }
}

#[derive(Clone, Debug)]
pub struct FilesConfig {
    pub bind: SocketAddr,
    pub token_digest: [u8; 32],
    pub workspace_path: PathBuf,
    pub workspace: Arc<File>,
    pub workspace_device: u64,
    pub workspace_inode: u64,
    pub workspace_nodev: bool,
    pub files_quota_bytes: u64,
    pub files_quota_inodes: u64,
    pub files_reserve_bytes: u64,
    pub files_reserve_inodes: u64,
    pub epoch: String,
    _lock: Arc<File>,
}

fn cleanup_stale_probes(tmp_file: &File) -> Result<(), FilesConfigError> {
    for stale_name in ["probe", "probe2"] {
        let c_name = CString::new(stale_name).map_err(|_| FilesConfigError::WorkspaceBoundary)?;
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::fstatat(
                tmp_file.as_raw_fd(),
                c_name.as_ptr(),
                &mut stat,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if rc != 0 {
            continue;
        }
        let regular = (stat.st_mode & libc::S_IFMT) == libc::S_IFREG;
        if !regular || stat.st_uid != 1000 || stat.st_gid != 1000 || stat.st_nlink != 1 {
            return Err(FilesConfigError::WorkspaceBoundary);
        }
        unlinkat(tmp_file, stale_name).map_err(|_| FilesConfigError::WorkspaceBoundary)?;
    }
    Ok(())
}

impl FilesConfig {
    pub fn from_env() -> Result<Self, FilesConfigError> {
        let bind = std::env::var("FS_HELPER_BIND")
            .unwrap_or_else(|_| DEFAULT_BIND.to_string())
            .parse::<SocketAddr>()
            .map_err(|_| FilesConfigError::ProfileInvalid)?;
        let workspace = std::env::var("FS_FILES_WORKSPACE_ROOT")
            .map_err(|_| FilesConfigError::WorkspaceMissing)?;
        let profile = std::env::var("FS_FILES_PROFILE").unwrap_or_default();
        let epoch = std::env::var("FS_FILES_EPOCH").unwrap_or_default();
        let lock = std::env::var("FS_FILES_LOCK_PATH").unwrap_or_default();
        let secret_file = std::env::var("FS_HELPER_SECRET_FILE")
            .unwrap_or_else(|_| DEFAULT_SECRET_FILE.to_string());
        let raw = fs::read(secret_file).map_err(|_| FilesConfigError::SecretInvalid)?;
        let raw = raw.strip_suffix(b"\n").unwrap_or(&raw);
        if raw.is_empty() || raw.len() > 16 * 1024 {
            return Err(FilesConfigError::SecretInvalid);
        }
        let digest: [u8; 32] = Sha256::digest(raw).into();
        let mut config = Self::open(
            Path::new(&workspace),
            &profile,
            &epoch,
            Path::new(&lock),
            digest,
            bind,
        )?;
        config.files_quota_bytes = parse_capacity_env("FS_FILES_QUOTA_BYTES", 64 * 1024 * 1024)?;
        config.files_quota_inodes = parse_capacity_env("FS_FILES_QUOTA_INODES", 256)?;
        config.files_reserve_bytes = parse_capacity_env("FS_FILES_RESERVE_BYTES", 8 * 1024 * 1024)?;
        config.files_reserve_inodes = parse_capacity_env("FS_FILES_RESERVE_INODES", 32)?;
        Ok(config)
    }

    pub fn open(
        workspace_path: &Path,
        profile: &str,
        epoch: &str,
        lock_path: &Path,
        token_digest: [u8; 32],
        bind: SocketAddr,
    ) -> Result<Self, FilesConfigError> {
        if profile != FILES_PROFILE {
            return Err(FilesConfigError::ProfileInvalid);
        }
        validate_epoch(epoch)?;
        if !workspace_path.is_absolute() || workspace_path.to_str().is_none() {
            return Err(FilesConfigError::NotCanonicalWorkspace);
        }
        let canonical =
            fs::canonicalize(workspace_path).map_err(|_| FilesConfigError::WorkspaceMissing)?;
        if canonical != workspace_path {
            return Err(FilesConfigError::NotCanonicalWorkspace);
        }
        let meta =
            fs::symlink_metadata(workspace_path).map_err(|_| FilesConfigError::WorkspaceMissing)?;
        if !meta.is_dir() {
            return Err(FilesConfigError::WorkspaceNotDirectory);
        }
        if meta.uid() != 1000 || meta.gid() != 1000 {
            return Err(FilesConfigError::WorkspaceOwner);
        }
        let workspace =
            File::open(workspace_path).map_err(|_| FilesConfigError::WorkspaceMissing)?;
        let fd_meta = workspace
            .metadata()
            .map_err(|_| FilesConfigError::WorkspaceMissing)?;
        if !fd_meta.is_dir() || fd_meta.uid() != 1000 || fd_meta.gid() != 1000 {
            return Err(FilesConfigError::WorkspaceOwner);
        }
        let workspace_device = fd_meta.dev();
        let workspace_inode = fd_meta.ino();
        let mut statvfs: libc::statvfs = unsafe { std::mem::zeroed() };
        let nodev = if unsafe { libc::fstatvfs(workspace.as_raw_fd(), &mut statvfs) } == 0 {
            statvfs.f_flag & libc::ST_NODEV != 0
        } else {
            false
        };

        let lock_canonical =
            fs::canonicalize(lock_path).map_err(|_| FilesConfigError::LockMissing)?;
        if lock_canonical != lock_path {
            return Err(FilesConfigError::LockInvalid);
        }
        let lock_meta =
            fs::symlink_metadata(lock_path).map_err(|_| FilesConfigError::LockMissing)?;
        if !lock_meta.is_file()
            || lock_meta.nlink() != 1
            || lock_meta.uid() != 1000
            || lock_meta.gid() != 1000
        {
            return Err(FilesConfigError::LockInvalid);
        }
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(lock_path)
            .map_err(|_| FilesConfigError::LockMissing)?;
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(FilesConfigError::LockBusy);
        }

        let config = Self {
            bind,
            token_digest,
            workspace_path: workspace_path.to_path_buf(),
            workspace: Arc::new(workspace),
            workspace_device,
            workspace_inode,
            workspace_nodev: nodev,
            files_quota_bytes: 64 * 1024 * 1024,
            files_quota_inodes: 256,
            files_reserve_bytes: 8 * 1024 * 1024,
            files_reserve_inodes: 32,
            epoch: epoch.to_string(),
            _lock: Arc::new(lock),
        };
        config.probe_support()?;
        Ok(config)
    }

    fn probe_support(&self) -> Result<(), FilesConfigError> {
        ensure_tmp_dir(self.workspace.as_fd())?;
        let tmp = open_beneath(
            self.workspace.as_fd(),
            &RelativePath::parse(TMP_DIR).map_err(|_| FilesConfigError::Openat2Unsupported)?,
            libc::O_RDONLY | libc::O_DIRECTORY,
            0,
        )
        .map_err(|_| FilesConfigError::Openat2Unsupported)?;
        let tmp_file = File::from(tmp);
        cleanup_stale_probes(&tmp_file)?;
        let _ = fsync_fd(tmp_file.as_fd());
        let probe = openat_create(
            &tmp_file,
            "probe",
            libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
            0o600,
        )
        .map_err(|_| FilesConfigError::Openat2Unsupported)?;
        let probe_file = File::from(probe);
        let name = CString::new(LOCK_XATTR).map_err(|_| FilesConfigError::XattrUnsupported)?;
        let value = b"probe";
        if unsafe {
            libc::fsetxattr(
                probe_file.as_raw_fd(),
                name.as_ptr(),
                value.as_ptr().cast(),
                value.len(),
                0,
            )
        } != 0
        {
            let _ = unlinkat(&tmp_file, "probe");
            let _ = fsync_fd(tmp_file.as_fd());
            return Err(FilesConfigError::XattrUnsupported);
        }
        let rc = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                tmp_file.as_raw_fd(),
                c"probe".as_ptr(),
                tmp_file.as_raw_fd(),
                c"probe2".as_ptr(),
                RENAME_NOREPLACE,
            )
        };
        let _ = unlinkat(&tmp_file, "probe");
        let _ = unlinkat(&tmp_file, "probe2");
        let _ = fsync_fd(tmp_file.as_fd());
        if rc != 0 {
            return Err(FilesConfigError::RenameUnsupported);
        }
        Ok(())
    }

    pub fn capabilities(&self) -> serde_json::Value {
        serde_json::json!({
            "profile": FILES_PROFILE,
            "epoch": self.epoch,
            "workspace": {
                "device": self.workspace_device.to_string(),
                "inode": self.workspace_inode.to_string(),
            },
            "probes": { "nodev": self.workspace_nodev },
            "limits": {
                "maxFileBytes": MAX_FILE_BYTES,
                "maxPayloadChunkBytes": MAX_CHUNK_BYTES,
                "payloadIdleSeconds": PAYLOAD_IDLE_SECONDS,
                "payloadTotalSeconds": PAYLOAD_TOTAL_SECONDS,
                "operationDeadlineSeconds": MAX_DEADLINE_SECONDS,
                "maxNameLength": MAX_NAME_CHARS,
            },
        })
    }
}

fn parse_capacity_env(name: &str, default: u64) -> Result<u64, FilesConfigError> {
    let Some(raw) = std::env::var(name).ok() else {
        return Ok(default);
    };
    if raw.is_empty()
        || (raw != "0" && raw.starts_with('0'))
        || !raw.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(FilesConfigError::CapacityInvalid);
    }
    let value = raw
        .parse::<u64>()
        .map_err(|_| FilesConfigError::CapacityInvalid)?;
    if value == 0 {
        return Err(FilesConfigError::CapacityInvalid);
    }
    Ok(value)
}

fn validate_epoch(epoch: &str) -> Result<(), FilesConfigError> {
    if epoch.is_empty()
        || epoch.len() > 64
        || !epoch
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return Err(FilesConfigError::EpochInvalid);
    }
    Ok(())
}

fn ensure_tmp_dir(root: BorrowedFd) -> Result<(), FilesConfigError> {
    match open_beneath(
        root,
        &RelativePath::parse(TMP_DIR).map_err(|_| FilesConfigError::WorkspaceOwner)?,
        libc::O_RDONLY | libc::O_DIRECTORY,
        0,
    ) {
        Ok(fd) => {
            let file = File::from(fd);
            let meta = file
                .metadata()
                .map_err(|_| FilesConfigError::WorkspaceOwner)?;
            if meta.uid() != 1000 || meta.gid() != 1000 {
                return Err(FilesConfigError::WorkspaceOwner);
            }
            Ok(())
        }
        Err(_) => {
            let name = CString::new(TMP_DIR).map_err(|_| FilesConfigError::WorkspaceOwner)?;
            let rc = unsafe { libc::mkdirat(root.as_raw_fd(), name.as_ptr(), 0o700) };
            if rc != 0 {
                return Err(FilesConfigError::WorkspaceOwner);
            }
            let fd = open_beneath(
                root,
                &RelativePath::parse(TMP_DIR).map_err(|_| FilesConfigError::WorkspaceOwner)?,
                libc::O_RDONLY | libc::O_DIRECTORY,
                0,
            )
            .map_err(|_| FilesConfigError::WorkspaceOwner)?;
            let file = File::from(fd);
            let meta = file
                .metadata()
                .map_err(|_| FilesConfigError::WorkspaceOwner)?;
            if meta.uid() != 1000 || meta.gid() != 1000 {
                return Err(FilesConfigError::WorkspaceOwner);
            }
            fsync_fd(root).map_err(|_| FilesConfigError::WorkspaceOwner)?;
            Ok(())
        }
    }
}

fn openat_create(dir: &File, name: &str, flags: i32, mode: u32) -> std::io::Result<OwnedFd> {
    let name =
        CString::new(name).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_CLOEXEC | libc::O_NOFOLLOW,
            mode,
        )
    };
    if fd < 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }
}

fn unlinkat(dir: &File, name: &str) -> std::io::Result<()> {
    let name =
        CString::new(name).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let rc = unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), 0) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

fn workspace_fsync(fd: BorrowedFd) -> std::io::Result<()> {
    #[cfg(test)]
    if FAIL_WORKSPACE_FSYNC.with(|flag| flag.replace(false)) {
        return Err(std::io::Error::from(std::io::ErrorKind::Other));
    }
    fsync_fd(fd)
}

fn fsync_fd(fd: BorrowedFd) -> std::io::Result<()> {
    if unsafe { libc::fsync(fd.as_raw_fd()) } == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum OperationState {
    Reserved,
    Staged,
    PublishIntent,
    Ambiguous,
    Committed,
    Sealed,
    Failed,
}

impl OperationState {
    fn terminal(self) -> bool {
        matches!(self, Self::Committed | Self::Sealed | Self::Failed)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Journal {
    pub version: u32,
    pub operation_id: String,
    pub epoch: String,
    pub workspace_device: String,
    pub workspace_inode: String,
    pub name: String,
    pub state: OperationState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    #[serde(default)]
    pub generation_id: String,
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_etag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<EvidenceReceipt>,
}

fn default_kind() -> String {
    "CREATE".to_string()
}

#[derive(Debug, Clone)]
struct Operation {
    journal: Journal,
    deadline: Instant,
    payload_in_flight: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntryReceipt {
    pub name: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
    pub etag: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvidenceReceipt {
    pub entry: EntryReceipt,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    pub disposition: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommitReceipt {
    pub state: OperationState,
    pub entry: EntryReceipt,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<EvidenceReceipt>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateIntent {
    pub kind: String,
    pub name: String,
    pub expected_absent: bool,
    #[serde(default)]
    pub expected_etag: Option<String>,
    pub deadline_seconds: u64,
    #[serde(default, rename = "operationId")]
    pub operation_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationView {
    pub operation_id: String,
    pub epoch: String,
    pub name: String,
    pub state: OperationState,
    pub size_bytes: Option<u64>,
    pub digest: Option<String>,
    pub etag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry: Option<EntryReceipt>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<EvidenceReceipt>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilesError {
    InvalidName,
    InvalidIntent,
    InvalidEpoch,
    NotFound,
    ActiveOperation,
    Sealed,
    Conflict,
    TargetExists,
    PayloadTooLarge,
    PayloadMismatch,
    UnsupportedMedia,
    PayloadUnavailable,
    WorkspaceIdentity,
    Io,
    EntriesUnavailable,
    TargetStale,
    TargetAbsent,
    PreconditionInvalid,
    ReadBlocked,
}

impl FilesError {
    pub fn status_and_code(&self) -> (StatusCode, &'static str) {
        match self {
            Self::InvalidName => (StatusCode::BAD_REQUEST, "INVALID_NAME"),
            Self::InvalidIntent => (StatusCode::BAD_REQUEST, "INVALID_INTENT"),
            Self::InvalidEpoch => (StatusCode::CONFLICT, "EPOCH_MISMATCH"),
            Self::NotFound => (StatusCode::NOT_FOUND, "NOT_FOUND"),
            Self::ActiveOperation => (StatusCode::CONFLICT, "ACTIVE_OPERATION"),
            Self::Sealed => (StatusCode::CONFLICT, "HELPER_SEALED"),
            Self::Conflict => (StatusCode::CONFLICT, "STATE_CONFLICT"),
            Self::TargetExists => (StatusCode::PRECONDITION_FAILED, "TARGET_EXISTS"),
            Self::PayloadTooLarge => (StatusCode::PAYLOAD_TOO_LARGE, "PAYLOAD_TOO_LARGE"),
            Self::PayloadMismatch => (StatusCode::BAD_REQUEST, "PAYLOAD_MISMATCH"),
            Self::UnsupportedMedia => (StatusCode::UNSUPPORTED_MEDIA_TYPE, "UNSUPPORTED_MEDIA"),
            Self::PayloadUnavailable => (StatusCode::CONFLICT, "PAYLOAD_UNAVAILABLE"),
            Self::WorkspaceIdentity => (StatusCode::CONFLICT, "WORKSPACE_IDENTITY_MISMATCH"),
            Self::Io => (StatusCode::INTERNAL_SERVER_ERROR, "FILES_HELPER_IO"),
            Self::EntriesUnavailable => (StatusCode::INTERNAL_SERVER_ERROR, "ENTRIES_UNAVAILABLE"),
            Self::TargetStale => (StatusCode::PRECONDITION_FAILED, "TARGET_STALE"),
            Self::TargetAbsent => (StatusCode::PRECONDITION_FAILED, "TARGET_ABSENT"),
            Self::PreconditionInvalid => (StatusCode::BAD_REQUEST, "PRECONDITION_INVALID"),
            Self::ReadBlocked => (StatusCode::CONFLICT, "READ_BLOCKED"),
        }
    }
}

fn is_strong_etag(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 69
        && bytes.starts_with(b"\"v1.")
        && bytes.ends_with(b"\"")
        && bytes[4..68]
            .iter()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn get_xattr(file: &File, key: &str) -> Option<Vec<u8>> {
    let name = CString::new(key).ok()?;
    let mut buf = [0u8; 128];
    let len = unsafe {
        libc::fgetxattr(
            file.as_raw_fd(),
            name.as_ptr(),
            buf.as_mut_ptr().cast(),
            buf.len(),
        )
    };
    if len <= 0 {
        return None;
    }
    Some(buf[..len as usize].to_vec())
}

fn digest_file(file: &File, size: u64) -> Result<String, FilesError> {
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut offset = 0u64;
    while offset < size {
        let n = std::os::unix::fs::FileExt::read_at(file, &mut buf, offset)
            .map_err(|_| FilesError::Io)?;
        if n == 0 {
            return Err(FilesError::Io);
        }
        hasher.update(&buf[..n]);
        offset += n as u64;
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn open_live_entry(
    config: &FilesConfig,
    name: &str,
) -> Result<(File, EntryReceipt, String), FilesError> {
    validate_name(name)?;
    verify_workspace_identity(config)?;
    let probe = open_beneath(
        config.workspace.as_fd(),
        &RelativePath::parse(name).map_err(|_| FilesError::InvalidName)?,
        libc::O_PATH | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        0,
    )
    .map_err(|_| FilesError::NotFound)?;
    let probe_file = File::from(probe);
    let meta = probe_file.metadata().map_err(|_| FilesError::NotFound)?;
    if !meta.is_file()
        || meta.nlink() != 1
        || meta.uid() != 1000
        || meta.gid() != 1000
        || meta.dev() != config.workspace_device
        || meta.len() > MAX_FILE_BYTES
    {
        return Err(FilesError::EntriesUnavailable);
    }
    let fd = open_beneath(
        config.workspace.as_fd(),
        &RelativePath::parse(name).map_err(|_| FilesError::InvalidName)?,
        libc::O_RDONLY | libc::O_NONBLOCK | libc::O_CLOEXEC,
        0,
    )
    .map_err(|_| FilesError::NotFound)?;
    let file = File::from(fd);
    let meta2 = file.metadata().map_err(|_| FilesError::Io)?;
    if !meta2.is_file()
        || meta2.nlink() != 1
        || meta2.uid() != 1000
        || meta2.gid() != 1000
        || meta2.dev() != config.workspace_device
        || meta2.ino() != meta.ino()
        || meta2.dev() != meta.dev()
        || meta2.len() != meta.len()
    {
        return Err(FilesError::EntriesUnavailable);
    }
    let generation = get_xattr(&file, LOCK_XATTR)
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .filter(|value| is_canonical_uuid_v4(value))
        .ok_or(FilesError::EntriesUnavailable)?;
    let digest = digest_file(&file, meta.len())?;
    let etag = opaque_etag(
        config.workspace_device,
        config.workspace_inode,
        name,
        &generation,
        &digest,
    );
    Ok((
        file,
        EntryReceipt {
            name: name.to_string(),
            size_bytes: meta.len(),
            etag,
        },
        digest,
    ))
}

fn bounded_list_body(
    epoch: &str,
    mut items: Vec<serde_json::Value>,
) -> Result<serde_json::Value, FilesError> {
    if items.len() > 64 {
        return Err(FilesError::EntriesUnavailable);
    }
    items.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    let body = serde_json::json!({
        "version": 1,
        "epoch": epoch,
        "items": items,
    });
    let bytes = serde_json::to_vec(&body).map_err(|_| FilesError::EntriesUnavailable)?;
    if bytes.len() > 8192 {
        return Err(FilesError::EntriesUnavailable);
    }
    Ok(body)
}

fn is_canonical_uuid_v4(value: &str) -> bool {
    let b = value.as_bytes();
    b.len() == 36
        && b[8] == b'-'
        && b[13] == b'-'
        && b[18] == b'-'
        && b[23] == b'-'
        && b[14] == b'4'
        && matches!(b[19], b'8' | b'9' | b'a' | b'b')
        && b.iter()
            .enumerate()
            .all(|(i, c)| matches!(i, 8 | 13 | 18 | 23) || c.is_ascii_hexdigit())
}

fn random_generation_uuid() -> Result<String, FilesError> {
    let mut bytes = [0u8; 16];
    let mut file = File::open("/dev/urandom").map_err(|_| FilesError::Io)?;
    file.read_exact(&mut bytes).map_err(|_| FilesError::Io)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    ))
}

fn opaque_etag(device: u64, inode: u64, name: &str, generation: &str, digest: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"minepanel-files-etag-v1\x00");
    hasher.update(device.to_string().as_bytes());
    hasher.update(b"\x00");
    hasher.update(inode.to_string().as_bytes());
    hasher.update(b"\x00");
    hasher.update(name.as_bytes());
    hasher.update(b"\x00");
    hasher.update(generation.as_bytes());
    hasher.update(b"\x00");
    hasher.update(digest.as_bytes());
    format!("\"v1.{:x}\"", hasher.finalize())
}

pub fn validate_name(name: &str) -> Result<(), FilesError> {
    let (stem, ext) = name.rsplit_once('.').ok_or(FilesError::InvalidName)?;
    if ext != "txt" && ext != "json" {
        return Err(FilesError::InvalidName);
    }
    let bytes = stem.as_bytes();
    if bytes.is_empty() || bytes.len() > 63 {
        return Err(FilesError::InvalidName);
    }
    let first = bytes[0];
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return Err(FilesError::InvalidName);
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
    {
        return Err(FilesError::InvalidName);
    }
    Ok(())
}

#[derive(Debug)]
struct Inner {
    ops: HashMap<String, Operation>,
    active: Option<String>,
    sealed: bool,
}

#[derive(Debug)]
pub struct ContentStream {
    file: File,
    offset: u64,
    remaining: u64,
}

impl ContentStream {
    fn collect_all(mut self) -> Result<Vec<u8>, FilesError> {
        let mut out = Vec::with_capacity(self.remaining as usize);
        while self.remaining > 0 {
            let chunk = self.next_chunk()?;
            let Some(bytes) = chunk else {
                return Err(FilesError::Io);
            };
            out.extend_from_slice(&bytes);
        }
        Ok(out)
    }

    fn next_chunk(&mut self) -> Result<Option<axum::body::Bytes>, FilesError> {
        if self.remaining == 0 {
            return Ok(None);
        }
        let want = std::cmp::min(self.remaining, 64 * 1024) as usize;
        let mut buf = vec![0u8; want];
        let n = std::os::unix::fs::FileExt::read_at(&self.file, &mut buf, self.offset)
            .map_err(|_| FilesError::Io)?;
        if n == 0 {
            return Err(FilesError::Io);
        }
        buf.truncate(n);
        self.offset += n as u64;
        self.remaining -= n as u64;
        Ok(Some(axum::body::Bytes::from(buf)))
    }
}

impl futures_core::Stream for ContentStream {
    type Item = Result<axum::body::Bytes, std::io::Error>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        match self.next_chunk() {
            Ok(Some(bytes)) => std::task::Poll::Ready(Some(Ok(bytes))),
            Ok(None) => std::task::Poll::Ready(None),
            Err(_) => std::task::Poll::Ready(Some(Err(std::io::Error::other("read failed")))),
        }
    }
}

impl std::fmt::Debug for FilesState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("FilesState")
    }
}

pub struct FilesState {
    pub config: FilesConfig,
    inner: tokio::sync::Mutex<Inner>,
}

impl FilesState {
    pub fn new(config: FilesConfig) -> Result<Self, FilesConfigError> {
        check_workspace_boundary(&config)?;
        let tmp = open_beneath(
            config.workspace.as_fd(),
            &RelativePath::parse(TMP_DIR).map_err(|_| FilesConfigError::WorkspaceBoundary)?,
            libc::O_RDONLY | libc::O_DIRECTORY,
            0,
        )
        .map_err(|_| FilesConfigError::WorkspaceBoundary)?;
        let tmp_file = File::from(tmp);
        cleanup_stale_probes(&tmp_file)?;
        let _ = fsync_fd(tmp_file.as_fd());
        let loaded = load_operations(&config)?;
        let mut ops = HashMap::new();
        let mut active = None;
        for op in loaded {
            if !op.journal.state.terminal() {
                active = Some(op.journal.operation_id.clone());
            }
            ops.insert(op.journal.operation_id.clone(), op);
        }
        Ok(Self {
            config,
            inner: tokio::sync::Mutex::new(Inner {
                ops,
                active,
                sealed: false,
            }),
        })
    }

    pub async fn capabilities(&self) -> serde_json::Value {
        self.config.capabilities()
    }

    pub async fn reserve(
        &self,
        intent: CreateIntent,
        epoch: &str,
    ) -> Result<OperationView, FilesError> {
        if intent.deadline_seconds == 0 || intent.deadline_seconds > MAX_DEADLINE_SECONDS {
            return Err(FilesError::InvalidIntent);
        }
        match intent.kind.as_str() {
            "CREATE" => {
                if !intent.expected_absent || intent.expected_etag.is_some() {
                    return Err(FilesError::InvalidIntent);
                }
            }
            "REPLACE" | "DELETE" => {
                if intent.expected_absent {
                    return Err(FilesError::InvalidIntent);
                }
                let Some(expected) = intent.expected_etag.as_deref() else {
                    return Err(FilesError::InvalidIntent);
                };
                if !is_strong_etag(expected) {
                    return Err(FilesError::InvalidIntent);
                }
            }
            _ => return Err(FilesError::InvalidIntent),
        }
        validate_name(&intent.name)?;
        let Some(op_id) = intent.operation_id.clone() else {
            return Err(FilesError::InvalidIntent);
        };
        if !is_canonical_uuid_v4(&op_id) {
            return Err(FilesError::InvalidIntent);
        }
        if epoch != self.config.epoch {
            return Err(FilesError::InvalidEpoch);
        }
        let mut inner = self.inner.lock().await;
        if inner.sealed {
            return Err(FilesError::Sealed);
        }
        if let Some(existing) = inner.ops.get(&op_id) {
            if existing.journal.name == intent.name
                && existing.journal.kind == intent.kind
                && existing.journal.expected_etag == intent.expected_etag
                && existing.journal.epoch == self.config.epoch
                && existing.journal.state == OperationState::Reserved
            {
                return Ok(view(&existing.journal));
            }
            return Err(FilesError::Conflict);
        }
        if inner.active.is_some() {
            return Err(FilesError::ActiveOperation);
        }
        let journal = Journal {
            version: 1,
            operation_id: op_id.clone(),
            epoch: self.config.epoch.clone(),
            workspace_device: self.config.workspace_device.to_string(),
            workspace_inode: self.config.workspace_inode.to_string(),
            name: intent.name.clone(),
            state: OperationState::Reserved,
            size_bytes: None,
            digest: None,
            etag: None,
            generation_id: String::new(),
            kind: intent.kind.clone(),
            expected_etag: intent.expected_etag.clone(),
            evidence: None,
        };
        create_op_with_journal(&self.config, &journal)?;
        inner.ops.insert(
            op_id.clone(),
            Operation {
                journal: journal.clone(),
                deadline: Instant::now() + Duration::from_secs(intent.deadline_seconds),
                payload_in_flight: false,
            },
        );
        inner.active = Some(op_id);
        Ok(view(&journal))
    }

    pub async fn begin_payload(&self, id: &str) -> Result<(File, u64), FilesError> {
        let mut inner = self.inner.lock().await;
        if inner.sealed {
            return Err(FilesError::Sealed);
        }
        let op = inner.ops.get_mut(id).ok_or(FilesError::NotFound)?;
        if op.journal.state != OperationState::Reserved
            || op.payload_in_flight
            || op.journal.kind == "DELETE"
        {
            return Err(FilesError::InvalidIntent);
        }
        if op.deadline < Instant::now() {
            return Err(FilesError::Conflict);
        }
        op.payload_in_flight = true;
        let tmp = open_tmp(&self.config).map_err(|_| FilesError::Io)?;
        let op_dir = open_beneath(
            tmp.as_fd(),
            &RelativePath::parse(id).map_err(|_| FilesError::Io)?,
            libc::O_RDONLY | libc::O_DIRECTORY,
            0,
        )
        .map_err(|_| FilesError::Io)?;
        let op_dir = File::from(op_dir);
        let fd = openat_create(
            &op_dir,
            "payload",
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
            0o600,
        )
        .map_err(|_| FilesError::PayloadUnavailable)?;
        let file = File::from(fd);
        let meta = file.metadata().map_err(|_| FilesError::Io)?;
        if !meta.is_file() || meta.nlink() != 1 || meta.uid() != 1000 || meta.gid() != 1000 {
            return Err(FilesError::PayloadUnavailable);
        }
        Ok((file, MAX_FILE_BYTES))
    }

    pub async fn finish_payload(
        &self,
        id: &str,
        file: File,
        digest: String,
        size_bytes: u64,
    ) -> Result<OperationView, FilesError> {
        if file.sync_all().is_err() {
            self.abort_payload(id, "IO").await;
            return Err(FilesError::Io);
        }
        let mut inner = self.inner.lock().await;
        let op = inner.ops.get_mut(id).ok_or(FilesError::NotFound)?;
        if op.journal.state != OperationState::Reserved {
            return Err(FilesError::Conflict);
        }
        op.payload_in_flight = false;
        op.journal.state = OperationState::Staged;
        op.journal.size_bytes = Some(size_bytes);
        op.journal.digest = Some(digest.clone());
        op.journal.generation_id = random_generation_uuid()?;
        op.journal.etag = Some(opaque_etag(
            self.config.workspace_device,
            self.config.workspace_inode,
            &op.journal.name,
            &op.journal.generation_id,
            &digest,
        ));
        write_journal(&self.config, &op.journal)?;
        let out = view(&op.journal);
        Ok(out)
    }

    pub async fn commit(&self, id: &str, epoch: &str) -> Result<CommitReceipt, FilesError> {
        if epoch != self.config.epoch {
            return Err(FilesError::InvalidEpoch);
        }
        let mut inner = self.inner.lock().await;
        if inner.sealed {
            return Err(FilesError::Sealed);
        }
        let op = inner.ops.get(id).ok_or(FilesError::NotFound)?.clone();
        if op.deadline < Instant::now() {
            return Err(FilesError::Conflict);
        }
        if op.journal.state == OperationState::Committed {
            return Err(FilesError::Conflict);
        }
        if op.journal.kind == "DELETE" {
            if op.journal.state != OperationState::Reserved {
                return Err(FilesError::Conflict);
            }
            verify_workspace_identity(&self.config)?;
            let name = op.journal.name.clone();
            let expected = op
                .journal
                .expected_etag
                .clone()
                .ok_or(FilesError::Conflict)?;
            let live = match open_live_entry(&self.config, &name) {
                Ok((file, entry, digest)) => {
                    if entry.etag != expected {
                        let mut next = op.journal.clone();
                        next.state = OperationState::Failed;
                        let _ = write_journal(&self.config, &next);
                        if let Some(entry) = inner.ops.get_mut(id) {
                            entry.journal = next;
                        }
                        if inner.active.as_deref() == Some(id) {
                            inner.active = None;
                        }
                        return Err(FilesError::TargetStale);
                    }
                    (file, entry, digest)
                }
                Err(FilesError::NotFound) => {
                    let mut next = op.journal.clone();
                    next.state = OperationState::Failed;
                    let _ = write_journal(&self.config, &next);
                    if let Some(entry) = inner.ops.get_mut(id) {
                        entry.journal = next;
                    }
                    if inner.active.as_deref() == Some(id) {
                        inner.active = None;
                    }
                    return Err(FilesError::TargetAbsent);
                }
                Err(error) => return Err(error),
            };
            let _ = live.0;
            let tmp = open_tmp(&self.config).map_err(|_| FilesError::Io)?;
            let tmp_file = File::from(tmp);
            let op_dir = open_beneath(
                tmp_file.as_fd(),
                &RelativePath::parse(id).map_err(|_| FilesError::Io)?,
                libc::O_RDONLY | libc::O_DIRECTORY,
                0,
            )
            .map_err(|_| FilesError::Io)?;
            let op_dir = File::from(op_dir);
            let mut intent = op.journal.clone();
            intent.state = OperationState::PublishIntent;
            intent.evidence = Some(EvidenceReceipt {
                entry: live.1.clone(),
                digest: Some(live.2.clone()),
                disposition: "trash".into(),
            });
            write_journal(&self.config, &intent)?;
            let old_name = CString::new(name.clone()).map_err(|_| FilesError::InvalidName)?;
            let trash = CString::new("trash").map_err(|_| FilesError::Io)?;
            let rc = unsafe {
                libc::syscall(
                    libc::SYS_renameat2,
                    self.config.workspace.as_raw_fd(),
                    old_name.as_ptr(),
                    op_dir.as_raw_fd(),
                    trash.as_ptr(),
                    RENAME_NOREPLACE,
                )
            };
            if rc != 0 {
                let errno = std::io::Error::last_os_error().raw_os_error();
                let mut next = op.journal.clone();
                if errno == Some(libc::EEXIST) {
                    next.state = OperationState::Failed;
                    let _ = write_journal(&self.config, &next);
                    if let Some(entry) = inner.ops.get_mut(id) {
                        entry.journal = next;
                    }
                    if inner.active.as_deref() == Some(id) {
                        inner.active = None;
                    }
                    return Err(FilesError::Conflict);
                }
                next.state = OperationState::Ambiguous;
                let _ = write_journal(&self.config, &next);
                if let Some(entry) = inner.ops.get_mut(id) {
                    entry.journal = next;
                }
                return Err(FilesError::Io);
            }
            if workspace_fsync(self.config.workspace.as_fd()).is_err() || op_dir.sync_all().is_err()
            {
                let mut next = op.journal.clone();
                next.state = OperationState::Ambiguous;
                next.evidence = intent.evidence.clone();
                let _ = write_journal(&self.config, &next);
                if let Some(entry) = inner.ops.get_mut(id) {
                    entry.journal = next;
                }
                return Err(FilesError::Io);
            }
            let mut committed = op.journal.clone();
            committed.state = OperationState::Committed;
            committed.size_bytes = Some(live.1.size_bytes);
            committed.etag = Some(live.1.etag.clone());
            committed.evidence = Some(EvidenceReceipt {
                entry: live.1.clone(),
                digest: Some(live.2.clone()),
                disposition: "trash".into(),
            });
            if write_journal(&self.config, &committed).is_err() {
                let mut next = op.journal.clone();
                next.state = OperationState::Ambiguous;
                next.evidence = intent.evidence.clone();
                let _ = write_journal(&self.config, &next);
                if let Some(entry) = inner.ops.get_mut(id) {
                    entry.journal = next;
                }
                return Err(FilesError::Io);
            }
            if let Some(entry) = inner.ops.get_mut(id) {
                entry.journal = committed.clone();
            }
            inner.active = None;
            return Ok(CommitReceipt {
                state: OperationState::Committed,
                entry: live.1.clone(),
                evidence: Some(EvidenceReceipt {
                    entry: live.1,
                    digest: Some(live.2),
                    disposition: "trash".into(),
                }),
            });
        }
        if op.journal.state != OperationState::Staged {
            return Err(FilesError::Conflict);
        }
        let size = op.journal.size_bytes.ok_or(FilesError::Conflict)?;
        let digest = op.journal.digest.clone().ok_or(FilesError::Conflict)?;
        let etag = op.journal.etag.clone().ok_or(FilesError::Conflict)?;
        if size > MAX_FILE_BYTES {
            return Err(FilesError::PayloadTooLarge);
        }
        verify_workspace_identity(&self.config)?;
        let tmp = open_tmp(&self.config).map_err(|_| FilesError::Io)?;
        let tmp_file = File::from(tmp);
        let op_dir = open_beneath(
            tmp_file.as_fd(),
            &RelativePath::parse(id).map_err(|_| FilesError::Io)?,
            libc::O_RDONLY | libc::O_DIRECTORY,
            0,
        )
        .map_err(|_| FilesError::Io)?;
        let op_dir = File::from(op_dir);
        let probe = open_beneath(
            op_dir.as_fd(),
            &RelativePath::parse("payload").map_err(|_| FilesError::Io)?,
            libc::O_PATH | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0,
        )
        .map_err(|_| FilesError::PayloadUnavailable)?;
        let probe_file = File::from(probe);
        let probe_meta = probe_file
            .metadata()
            .map_err(|_| FilesError::PayloadUnavailable)?;
        if !probe_meta.is_file()
            || (probe_meta.mode() & libc::S_IFMT) != libc::S_IFREG
            || probe_meta.nlink() != 1
            || probe_meta.uid() != 1000
            || probe_meta.gid() != 1000
            || probe_meta.len() != size
        {
            return Err(FilesError::PayloadMismatch);
        }
        let payload = open_beneath(
            op_dir.as_fd(),
            &RelativePath::parse("payload").map_err(|_| FilesError::Io)?,
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_CLOEXEC,
            0,
        )
        .map_err(|_| FilesError::PayloadUnavailable)?;
        let payload_file = File::from(payload);
        let payload_meta = payload_file
            .metadata()
            .map_err(|_| FilesError::PayloadUnavailable)?;
        if !payload_meta.is_file()
            || payload_meta.dev() != probe_meta.dev()
            || payload_meta.ino() != probe_meta.ino()
            || payload_meta.len() != probe_meta.len()
            || (payload_meta.mode() & libc::S_IFMT) != libc::S_IFREG
        {
            return Err(FilesError::PayloadUnavailable);
        }
        verify_payload(&payload_file, size, &digest)?;
        if op.journal.generation_id.is_empty() {
            return Err(FilesError::Conflict);
        }
        set_xattr(
            &payload_file,
            LOCK_XATTR,
            op.journal.generation_id.as_bytes(),
        )?;
        payload_file.sync_all().map_err(|_| FilesError::Io)?;

        let is_replace = op.journal.kind == "REPLACE";
        let mut replaced_evidence: Option<EvidenceReceipt> = None;
        if is_replace {
            let expected = op
                .journal
                .expected_etag
                .clone()
                .ok_or(FilesError::Conflict)?;
            match open_live_entry(&self.config, &op.journal.name) {
                Ok((_, entry, _digest)) => {
                    if entry.etag != expected {
                        let mut next = op.journal.clone();
                        next.state = OperationState::Failed;
                        let _ = write_journal(&self.config, &next);
                        if let Some(entry) = inner.ops.get_mut(id) {
                            entry.journal = next;
                        }
                        if inner.active.as_deref() == Some(id) {
                            inner.active = None;
                        }
                        return Err(FilesError::TargetStale);
                    }
                }
                Err(FilesError::NotFound) => {
                    let mut next = op.journal.clone();
                    next.state = OperationState::Failed;
                    let _ = write_journal(&self.config, &next);
                    if let Some(entry) = inner.ops.get_mut(id) {
                        entry.journal = next;
                    }
                    if inner.active.as_deref() == Some(id) {
                        inner.active = None;
                    }
                    return Err(FilesError::TargetAbsent);
                }
                Err(error) => return Err(error),
            }
        }
        if is_replace {
            let (_, old_entry, old_digest) = open_live_entry(&self.config, &op.journal.name)?;
            replaced_evidence = Some(EvidenceReceipt {
                entry: old_entry,
                digest: Some(old_digest),
                disposition: "payload".into(),
            });
        }
        let mut intent = op.journal.clone();
        intent.state = OperationState::PublishIntent;
        intent.evidence = replaced_evidence.clone();
        write_journal(&self.config, &intent)?;
        let name = CString::new(op.journal.name.clone()).map_err(|_| FilesError::InvalidName)?;
        let rc = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                op_dir.as_raw_fd(),
                c"payload".as_ptr(),
                self.config.workspace.as_raw_fd(),
                name.as_ptr(),
                if is_replace {
                    libc::RENAME_EXCHANGE
                } else {
                    RENAME_NOREPLACE
                },
            )
        };
        if rc != 0 {
            let errno = std::io::Error::last_os_error().raw_os_error();
            let mut next = op.journal.clone();
            if errno == Some(libc::EEXIST) {
                next.state = OperationState::Failed;
                let _ = write_journal(&self.config, &next);
                if let Some(entry) = inner.ops.get_mut(id) {
                    entry.journal = next;
                }
                if inner.active.as_deref() == Some(id) {
                    inner.active = None;
                }
                return Err(FilesError::TargetExists);
            }
            next.state = OperationState::Ambiguous;
            let _ = write_journal(&self.config, &next);
            if let Some(entry) = inner.ops.get_mut(id) {
                entry.journal = next;
            }
            return Err(FilesError::Io);
        }
        if workspace_fsync(self.config.workspace.as_fd()).is_err()
            || (is_replace && op_dir.sync_all().is_err())
        {
            let mut next = op.journal.clone();
            next.state = OperationState::Ambiguous;
            next.evidence = replaced_evidence.clone();
            let _ = write_journal(&self.config, &next);
            if let Some(entry) = inner.ops.get_mut(id) {
                entry.journal = next;
            }
            return Err(FilesError::Io);
        }
        let mut committed = op.journal.clone();
        committed.etag = Some(opaque_etag(
            self.config.workspace_device,
            self.config.workspace_inode,
            &committed.name,
            &committed.generation_id,
            &digest,
        ));
        committed.state = OperationState::Committed;
        committed.evidence = replaced_evidence.clone();
        if write_journal(&self.config, &committed).is_err() {
            let mut next = op.journal.clone();
            next.state = OperationState::Ambiguous;
            next.evidence = replaced_evidence.clone();
            let _ = write_journal(&self.config, &next);
            if let Some(entry) = inner.ops.get_mut(id) {
                entry.journal = next;
            }
            return Err(FilesError::Io);
        }
        if let Some(entry) = inner.ops.get_mut(id) {
            entry.journal = committed.clone();
        }
        inner.active = None;
        let _ = op_dir.sync_all();
        Ok(CommitReceipt {
            state: OperationState::Committed,
            entry: EntryReceipt {
                name: committed.name.clone(),
                size_bytes: size,
                etag,
            },
            evidence: committed.evidence.clone(),
        })
    }

    pub async fn list_entries(&self, epoch: &str) -> Result<serde_json::Value, FilesError> {
        if epoch != self.config.epoch {
            return Err(FilesError::InvalidEpoch);
        }
        let inner = self.inner.lock().await;
        if inner.active.is_some() {
            return Err(FilesError::ReadBlocked);
        }
        verify_workspace_identity(&self.config)?;
        let dup = unsafe {
            libc::openat(
                self.config.workspace.as_raw_fd(),
                c".".as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if dup < 0 {
            return Err(FilesError::EntriesUnavailable);
        }
        let dir = unsafe { libc::fdopendir(dup) };
        if dir.is_null() {
            unsafe { libc::close(dup) };
            return Err(FilesError::EntriesUnavailable);
        }
        struct DirGuard(*mut libc::DIR);
        impl Drop for DirGuard {
            fn drop(&mut self) {
                unsafe { libc::closedir(self.0) };
            }
        }
        let _dir_guard = DirGuard(dir);
        let mut raw = 0usize;
        let mut items = Vec::new();
        loop {
            unsafe { *libc::__errno_location() = 0 };
            let dirent = unsafe { libc::readdir(dir) };
            if dirent.is_null() {
                let errno = unsafe { *libc::__errno_location() };
                if errno != 0 {
                    return Err(FilesError::EntriesUnavailable);
                }
                break;
            }
            let c_name = unsafe { std::ffi::CStr::from_ptr((*dirent).d_name.as_ptr()) };
            let Ok(name) = c_name.to_str() else {
                return Err(FilesError::EntriesUnavailable);
            };
            if name == "." || name == ".." {
                continue;
            }
            raw += 1;
            if raw > 64 {
                return Err(FilesError::EntriesUnavailable);
            }
            let name = name.to_string();
            if name == TMP_DIR {
                let tmp = open_tmp(&self.config).map_err(|_| FilesError::EntriesUnavailable)?;
                let tmp_file = File::from(tmp);
                let m = tmp_file
                    .metadata()
                    .map_err(|_| FilesError::EntriesUnavailable)?;
                if !m.is_dir() || m.uid() != 1000 || m.gid() != 1000 {
                    return Err(FilesError::EntriesUnavailable);
                }
                continue;
            }
            if validate_name(&name).is_err() {
                return Err(FilesError::EntriesUnavailable);
            }
            let fd = open_beneath(
                self.config.workspace.as_fd(),
                &RelativePath::parse(&name).map_err(|_| FilesError::EntriesUnavailable)?,
                libc::O_PATH | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0,
            )
            .map_err(|_| FilesError::EntriesUnavailable)?;
            let file = File::from(fd);
            let m = file
                .metadata()
                .map_err(|_| FilesError::EntriesUnavailable)?;
            if !m.is_file()
                || m.nlink() != 1
                || m.uid() != 1000
                || m.gid() != 1000
                || m.dev() != self.config.workspace_device
                || m.len() > MAX_FILE_BYTES
            {
                return Err(FilesError::EntriesUnavailable);
            }
            items.push(serde_json::json!({ "name": name, "sizeBytes": m.len() }));
        }
        bounded_list_body(&self.config.epoch, items)
    }

    pub async fn read_entry(
        &self,
        name: &str,
        epoch: &str,
        expected: Option<&str>,
    ) -> Result<EntryReceipt, FilesError> {
        if epoch != self.config.epoch {
            return Err(FilesError::InvalidEpoch);
        }
        let inner = self.inner.lock().await;
        if inner.active.is_some() {
            return Err(FilesError::ReadBlocked);
        }
        let (_, entry, _) = open_live_entry(&self.config, name)?;
        if let Some(expected) = expected {
            if expected != entry.etag {
                return Err(FilesError::TargetStale);
            }
        }
        Ok(entry)
    }

    pub async fn read_content_stream(
        &self,
        name: &str,
        epoch: &str,
        expected: Option<&str>,
    ) -> Result<(ContentStream, EntryReceipt), FilesError> {
        if epoch != self.config.epoch {
            return Err(FilesError::InvalidEpoch);
        }
        let inner = self.inner.lock().await;
        if inner.active.is_some() {
            return Err(FilesError::ReadBlocked);
        }
        let (file, entry, _) = open_live_entry(&self.config, name)?;
        if let Some(expected) = expected {
            if expected != entry.etag {
                return Err(FilesError::TargetStale);
            }
        }
        if entry.size_bytes > MAX_FILE_BYTES {
            return Err(FilesError::EntriesUnavailable);
        }
        Ok((
            ContentStream {
                file,
                offset: 0,
                remaining: entry.size_bytes,
            },
            entry,
        ))
    }

    pub async fn read_content(
        &self,
        name: &str,
        epoch: &str,
        expected: Option<&str>,
    ) -> Result<(Vec<u8>, EntryReceipt), FilesError> {
        let (stream, entry) = self.read_content_stream(name, epoch, expected).await?;
        let bytes = stream.collect_all()?;
        Ok((bytes, entry))
    }

    pub async fn status(&self, id: &str) -> Result<OperationView, FilesError> {
        let inner = self.inner.lock().await;
        let op = inner.ops.get(id).ok_or(FilesError::NotFound)?;
        Ok(view(&op.journal))
    }

    pub async fn abort_payload(&self, id: &str, reason: &str) {
        let mut inner = self.inner.lock().await;
        let Some(op) = inner.ops.get_mut(id) else {
            return;
        };
        op.payload_in_flight = false;
        if op.journal.state == OperationState::Reserved {
            op.journal.state = OperationState::Failed;
            let _ = write_journal(&self.config, &op.journal);
        }
        if inner.active.as_deref() == Some(id) {
            inner.active = None;
        }
        let _ = reason;
    }

    pub async fn seal(&self, id: &str, epoch: &str) -> Result<OperationView, FilesError> {
        if epoch != self.config.epoch {
            return Err(FilesError::InvalidEpoch);
        }
        let mut inner = self.inner.lock().await;
        let op = inner.ops.get_mut(id).ok_or(FilesError::NotFound)?;
        if op.payload_in_flight
            || matches!(
                op.journal.state,
                OperationState::Committed
                    | OperationState::PublishIntent
                    | OperationState::Ambiguous
            )
        {
            return Err(FilesError::Conflict);
        }
        if op.journal.state != OperationState::Sealed {
            op.journal.state = OperationState::Sealed;
            write_journal(&self.config, &op.journal)?;
        }
        let out = view(&op.journal);
        if inner.active.as_deref() == Some(id) {
            inner.active = None;
        }
        Ok(out)
    }
}

fn view(journal: &Journal) -> OperationView {
    OperationView {
        operation_id: journal.operation_id.clone(),
        epoch: journal.epoch.clone(),
        name: journal.name.clone(),
        state: journal.state,
        size_bytes: journal.size_bytes,
        digest: journal.digest.clone(),
        etag: journal.etag.clone(),
        kind: (journal.kind != "CREATE").then(|| journal.kind.clone()),
        evidence: journal.evidence.clone(),
        entry: if journal.kind != "CREATE" && journal.state == OperationState::Committed {
            journal
                .size_bytes
                .zip(journal.etag.clone())
                .map(|(size_bytes, etag)| EntryReceipt {
                    name: journal.name.clone(),
                    size_bytes,
                    etag,
                })
        } else {
            None
        },
    }
}

fn open_tmp(config: &FilesConfig) -> std::io::Result<OwnedFd> {
    open_beneath(
        config.workspace.as_fd(),
        &RelativePath::parse(TMP_DIR)
            .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?,
        libc::O_RDONLY | libc::O_DIRECTORY,
        0,
    )
    .map_err(|_| std::io::Error::from(std::io::ErrorKind::Other))
}

fn create_op_with_journal(config: &FilesConfig, journal: &Journal) -> Result<(), FilesError> {
    let tmp = open_tmp(config).map_err(|_| FilesError::Io)?;
    let tmp_file = File::from(tmp);
    let id = CString::new(journal.operation_id.as_str()).map_err(|_| FilesError::Io)?;
    if unsafe { libc::mkdirat(tmp_file.as_raw_fd(), id.as_ptr(), 0o700) } != 0 {
        return Err(FilesError::Io);
    }
    write_journal(config, journal)?;
    fsync_fd(tmp_file.as_fd()).map_err(|_| FilesError::Io)?;
    Ok(())
}

fn write_journal(config: &FilesConfig, journal: &Journal) -> Result<(), FilesError> {
    let tmp = open_tmp(config).map_err(|_| FilesError::Io)?;
    let tmp_file = File::from(tmp);
    let op_dir = open_beneath(
        tmp_file.as_fd(),
        &RelativePath::parse(&journal.operation_id).map_err(|_| FilesError::Io)?,
        libc::O_RDONLY | libc::O_DIRECTORY,
        0,
    )
    .map_err(|_| FilesError::Io)?;
    let op_dir = File::from(op_dir);
    let bytes = serde_json::to_vec(journal).map_err(|_| FilesError::Io)?;
    let tmp_name = "journal.tmp";
    let fd = openat_create(
        &op_dir,
        tmp_name,
        libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC,
        0o600,
    )
    .map_err(|_| FilesError::Io)?;
    let mut file = File::from(fd);
    file.write_all(&bytes).map_err(|_| FilesError::Io)?;
    file.sync_all().map_err(|_| FilesError::Io)?;
    let name = CString::new(journal.operation_id.as_str()).map_err(|_| FilesError::Io)?;
    let _ = name;
    let journal_old = CString::new("journal.json").map_err(|_| FilesError::Io)?;
    let tmp_c = CString::new(tmp_name).map_err(|_| FilesError::Io)?;
    let rc = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            op_dir.as_raw_fd(),
            tmp_c.as_ptr(),
            op_dir.as_raw_fd(),
            journal_old.as_ptr(),
            0,
        )
    };
    if rc != 0 {
        return Err(FilesError::Io);
    }
    fsync_fd(op_dir.as_fd()).map_err(|_| FilesError::Io)?;
    Ok(())
}

fn verify_workspace_identity(config: &FilesConfig) -> Result<(), FilesError> {
    let meta =
        fs::symlink_metadata(&config.workspace_path).map_err(|_| FilesError::WorkspaceIdentity)?;
    if meta.dev() != config.workspace_device || meta.ino() != config.workspace_inode {
        return Err(FilesError::WorkspaceIdentity);
    }
    Ok(())
}

fn verify_payload(
    file: &File,
    expected_size: u64,
    expected_digest: &str,
) -> Result<(), FilesError> {
    let meta = file.metadata().map_err(|_| FilesError::Io)?;
    if !meta.is_file()
        || meta.nlink() != 1
        || meta.uid() != 1000
        || meta.gid() != 1000
        || meta.len() != expected_size
    {
        return Err(FilesError::PayloadMismatch);
    }
    let mut reader = file.try_clone().map_err(|_| FilesError::Io)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf).map_err(|_| FilesError::Io)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let actual = format!("{:x}", hasher.finalize());
    if actual != expected_digest {
        return Err(FilesError::PayloadMismatch);
    }
    Ok(())
}

fn set_xattr(file: &File, key: &str, value: &[u8]) -> Result<(), FilesError> {
    let name = CString::new(key).map_err(|_| FilesError::Io)?;
    let rc = unsafe {
        libc::fsetxattr(
            file.as_raw_fd(),
            name.as_ptr(),
            value.as_ptr().cast(),
            value.len(),
            0,
        )
    };
    if rc == 0 {
        Ok(())
    } else {
        Err(FilesError::Io)
    }
}

fn check_workspace_boundary(config: &FilesConfig) -> Result<(), FilesConfigError> {
    let entries =
        fs::read_dir(&config.workspace_path).map_err(|_| FilesConfigError::WorkspaceMissing)?;
    let mut seen = 0usize;
    for entry in entries {
        seen += 1;
        if seen > 1024 {
            return Err(FilesConfigError::WorkspaceBoundary);
        }
        let entry = entry.map_err(|_| FilesConfigError::WorkspaceBoundary)?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return Err(FilesConfigError::WorkspaceBoundary);
        };
        if name == TMP_DIR {
            continue;
        }
        if validate_name(name).is_err() {
            return Err(FilesConfigError::WorkspaceBoundary);
        }
        let meta = fs::symlink_metadata(entry.path())
            .map_err(|_| FilesConfigError::WorkspaceEntryInvalid)?;
        if !meta.is_file() || meta.uid() != 1000 || meta.gid() != 1000 || meta.nlink() != 1 {
            return Err(FilesConfigError::WorkspaceEntryInvalid);
        }
    }
    let workspace_meta = config
        .workspace
        .metadata()
        .map_err(|_| FilesConfigError::WorkspaceMissing)?;
    if workspace_meta.dev() != config.workspace_device
        || workspace_meta.ino() != config.workspace_inode
    {
        return Err(FilesConfigError::WorkspaceBoundary);
    }
    let tmp = open_tmp(config).map_err(|_| FilesConfigError::WorkspaceBoundary)?;
    let tmp_file = File::from(tmp);
    let tmp_meta = tmp_file
        .metadata()
        .map_err(|_| FilesConfigError::WorkspaceBoundary)?;
    if tmp_meta.dev() != config.workspace_device {
        return Err(FilesConfigError::WorkspaceBoundary);
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapacityView {
    pub version: u32,
    pub quota_bytes: u64,
    pub used_bytes: u64,
    pub quota_inodes: u64,
    pub used_inodes: u64,
    pub active_files: u64,
    pub reserve_bytes: u64,
    pub reserve_inodes: u64,
}

struct CapacityCounter {
    used_bytes: u64,
    used_inodes: u64,
    active_files: u64,
    raw_entries: u64,
}

impl CapacityCounter {
    fn walk(&mut self, dir: &File, rel: &str, depth: usize) -> Result<(), FilesConfigError> {
        if depth > 16 {
            return Err(FilesConfigError::CapacityUnavailable);
        }
        let entries =
            fs::read_dir(dir_path(dir)).map_err(|_| FilesConfigError::CapacityUnavailable)?;
        for entry in entries {
            self.raw_entries += 1;
            if self.raw_entries > 1024 {
                return Err(FilesConfigError::CapacityUnavailable);
            }
            let entry = entry.map_err(|_| FilesConfigError::CapacityUnavailable)?;
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                return Err(FilesConfigError::CapacityUnavailable);
            };
            let child_rel = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            let path =
                RelativePath::parse(&name).map_err(|_| FilesConfigError::CapacityUnavailable)?;
            let fd = open_beneath(
                dir.as_fd(),
                &path,
                libc::O_PATH | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0,
            )
            .map_err(|_| FilesConfigError::CapacityUnavailable)?;
            let file = File::from(fd);
            let meta = file
                .metadata()
                .map_err(|_| FilesConfigError::CapacityUnavailable)?;
            let kind = meta.mode() & libc::S_IFMT;
            if kind == libc::S_IFDIR {
                self.used_inodes += 1;
                self.walk(&file, &child_rel, depth + 1)?;
            } else if kind == libc::S_IFREG {
                self.used_inodes += 1;
                self.used_bytes = self
                    .used_bytes
                    .checked_add(meta.len())
                    .ok_or(FilesConfigError::CapacityUnavailable)?;
                if !child_rel.starts_with(&format!("{TMP_DIR}/")) && child_rel != TMP_DIR {
                    self.active_files += 1;
                }
            } else {
                return Err(FilesConfigError::CapacityUnavailable);
            }
        }
        Ok(())
    }
}

fn dir_path(dir: &File) -> PathBuf {
    fs::read_link(format!("/proc/self/fd/{}", dir.as_raw_fd())).unwrap_or_else(|_| PathBuf::new())
}

fn files_capacity(config: &FilesConfig) -> Result<CapacityView, FilesConfigError> {
    let root =
        File::open(&config.workspace_path).map_err(|_| FilesConfigError::CapacityUnavailable)?;
    let mut counter = CapacityCounter {
        used_bytes: 0,
        used_inodes: 0,
        active_files: 0,
        raw_entries: 0,
    };
    counter.walk(&root, "", 0)?;
    Ok(CapacityView {
        version: 1,
        quota_bytes: config.files_quota_bytes,
        used_bytes: counter.used_bytes,
        quota_inodes: config.files_quota_inodes,
        used_inodes: counter.used_inodes,
        active_files: counter.active_files,
        reserve_bytes: config.files_reserve_bytes,
        reserve_inodes: config.files_reserve_inodes,
    })
}

fn load_operations(config: &FilesConfig) -> Result<Vec<Operation>, FilesConfigError> {
    let tmp_path = config.workspace_path.join(TMP_DIR);
    let entries = fs::read_dir(&tmp_path).map_err(|_| FilesConfigError::WorkspaceBoundary)?;
    let mut seen = 0usize;
    let mut ops = Vec::new();
    let mut active = 0usize;
    for entry in entries {
        seen += 1;
        if seen > 1024 {
            return Err(FilesConfigError::WorkspaceBoundary);
        }
        let entry = entry.map_err(|_| FilesConfigError::WorkspaceBoundary)?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return Err(FilesConfigError::WorkspaceBoundary);
        };
        if !is_canonical_uuid_v4(name) {
            return Err(FilesConfigError::WorkspaceBoundary);
        }
        let meta = fs::symlink_metadata(entry.path())
            .map_err(|_| FilesConfigError::WorkspaceEntryInvalid)?;
        if !meta.is_dir() || meta.uid() != 1000 || meta.gid() != 1000 {
            return Err(FilesConfigError::WorkspaceEntryInvalid);
        }
        for child in
            fs::read_dir(entry.path()).map_err(|_| FilesConfigError::WorkspaceEntryInvalid)?
        {
            let child = child.map_err(|_| FilesConfigError::WorkspaceEntryInvalid)?;
            let cname = child.file_name();
            let Some(cname) = cname.to_str() else {
                return Err(FilesConfigError::WorkspaceBoundary);
            };
            if cname != "journal.json" && cname != "journal.tmp" && cname != "payload" {
                return Err(FilesConfigError::WorkspaceBoundary);
            }
            let cmeta = fs::symlink_metadata(child.path())
                .map_err(|_| FilesConfigError::WorkspaceEntryInvalid)?;
            if cmeta.is_symlink() {
                return Err(FilesConfigError::WorkspaceEntryInvalid);
            }
        }
        let mut journal = read_journal_confined(config, name)?;
        if journal.operation_id != name
            || journal.epoch != config.epoch
            || journal.workspace_device != config.workspace_device.to_string()
            || journal.workspace_inode != config.workspace_inode.to_string()
        {
            return Err(FilesConfigError::WorkspaceEntryInvalid);
        }
        if !journal.generation_id.is_empty() && !is_canonical_uuid_v4(&journal.generation_id) {
            return Err(FilesConfigError::WorkspaceEntryInvalid);
        }
        if !journal.generation_id.is_empty() {
            if let (Some(digest), true) = (
                journal.digest.clone(),
                journal.state == OperationState::Committed
                    || journal.state == OperationState::Staged,
            ) {
                journal.etag = Some(opaque_etag(
                    config.workspace_device,
                    config.workspace_inode,
                    &journal.name,
                    &journal.generation_id,
                    &digest,
                ));
            }
        }
        if !journal.state.terminal() {
            active += 1;
        }
        ops.push(Operation {
            journal,
            deadline: Instant::now() + Duration::from_secs(MAX_DEADLINE_SECONDS),
            payload_in_flight: false,
        });
    }
    if active > 1 {
        return Err(FilesConfigError::WorkspaceOperationActive);
    }
    Ok(ops)
}

fn read_journal_confined(config: &FilesConfig, id: &str) -> Result<Journal, FilesConfigError> {
    let tmp = open_tmp(config).map_err(|_| FilesConfigError::WorkspaceBoundary)?;
    let tmp_file = File::from(tmp);
    let op_dir = open_beneath(
        tmp_file.as_fd(),
        &RelativePath::parse(id).map_err(|_| FilesConfigError::WorkspaceBoundary)?,
        libc::O_RDONLY | libc::O_DIRECTORY,
        0,
    )
    .map_err(|_| FilesConfigError::WorkspaceEntryInvalid)?;
    let op_file = File::from(op_dir);
    let fd = open_beneath(
        op_file.as_fd(),
        &RelativePath::parse("journal.json")
            .map_err(|_| FilesConfigError::WorkspaceEntryInvalid)?,
        libc::O_RDONLY,
        0,
    )
    .map_err(|_| FilesConfigError::WorkspaceEntryInvalid)?;
    let file = File::from(fd);
    let meta = file
        .metadata()
        .map_err(|_| FilesConfigError::WorkspaceEntryInvalid)?;
    if !meta.is_file() || meta.uid() != 1000 || meta.gid() != 1000 || meta.nlink() != 1 {
        return Err(FilesConfigError::WorkspaceEntryInvalid);
    }
    let mut reader = file.take(4097);
    let mut bytes = Vec::new();
    reader
        .read_to_end(&mut bytes)
        .map_err(|_| FilesConfigError::WorkspaceEntryInvalid)?;
    if bytes.len() > 4096 {
        return Err(FilesConfigError::WorkspaceEntryInvalid);
    }
    serde_json::from_slice(&bytes).map_err(|_| FilesConfigError::WorkspaceEntryInvalid)
}

fn error_response(error: FilesError) -> Response {
    let (status, code) = error.status_and_code();
    (status, Json(serde_json::json!({ "error": code }))).into_response()
}

async fn files_auth(
    State(state): State<Arc<FilesState>>,
    headers: HeaderMap,
    request: axum::extract::Request,
    next: Next,
) -> Response {
    let authorized = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| is_authorized(value, &state.config.token_digest));
    if !authorized {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if headers.contains_key(header::CONTENT_ENCODING) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if !request.uri().path().ends_with("/payload") {
        let too_large = headers
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .is_some_and(|length| length > 4096);
        if too_large {
            return StatusCode::PAYLOAD_TOO_LARGE.into_response();
        }
    }
    next.run(request).await
}

async fn capabilities(State(state): State<Arc<FilesState>>) -> Response {
    Json(state.capabilities().await).into_response()
}

pub const CONTROL_BODY_LIMIT: usize = 4096;

fn control_timeout() -> Duration {
    if cfg!(test) {
        Duration::from_millis(300)
    } else {
        Duration::from_secs(5)
    }
}

async fn read_control_body(body: Body) -> Result<Vec<u8>, FilesError> {
    let mut stream = body.into_data_stream();
    let deadline = Instant::now() + control_timeout();
    let mut bytes = Vec::new();
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(FilesError::InvalidIntent);
        }
        let next = std::future::poll_fn(|cx| std::pin::Pin::new(&mut stream).poll_next(cx));
        match tokio::time::timeout(remaining, next).await {
            Ok(Some(Ok(chunk))) => {
                if bytes.len() + chunk.len() > CONTROL_BODY_LIMIT {
                    return Err(FilesError::PayloadTooLarge);
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(Some(Err(_))) => return Err(FilesError::InvalidIntent),
            Ok(None) => return Ok(bytes),
            Err(_) => return Err(FilesError::InvalidIntent),
        }
    }
}

async fn reserve(State(state): State<Arc<FilesState>>, headers: HeaderMap, body: Body) -> Response {
    let epoch = header_epoch(&headers).unwrap_or_default();
    let bytes = match read_control_body(body).await {
        Ok(bytes) => bytes,
        Err(error) => return error_response(error),
    };
    let intent: CreateIntent = match serde_json::from_slice(&bytes) {
        Ok(intent) => intent,
        Err(_) => return error_response(FilesError::InvalidIntent),
    };
    match state.reserve(intent, &epoch).await {
        Ok(view) => (StatusCode::CREATED, Json(view)).into_response(),
        Err(error) => error_response(error),
    }
}

fn header_epoch(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-minepanel-files-epoch")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
}

async fn payload(
    State(state): State<Arc<FilesState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let media_ok = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value == "application/octet-stream");
    if !media_ok {
        return error_response(FilesError::UnsupportedMedia);
    }
    if header_epoch(&headers).as_deref() != Some(state.config.epoch.as_str()) {
        return error_response(FilesError::InvalidEpoch);
    }
    let declared = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok());
    if declared.is_some_and(|length| length > MAX_FILE_BYTES) {
        return error_response(FilesError::PayloadTooLarge);
    }
    let (file, max) = match state.begin_payload(&id).await {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    let mut file = file;
    let mut stream = body.into_data_stream();
    let mut hasher = Sha256::new();
    let mut count = 0u64;
    let deadline = Instant::now() + Duration::from_secs(PAYLOAD_TOTAL_SECONDS);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            state.abort_payload(&id, "PAYLOAD_TOTAL_TIMEOUT").await;
            return error_response(FilesError::PayloadMismatch);
        }
        let next = std::future::poll_fn(|cx| std::pin::Pin::new(&mut stream).poll_next(cx));
        let chunk = match tokio::time::timeout(
            Duration::from_secs(PAYLOAD_IDLE_SECONDS).min(remaining),
            next,
        )
        .await
        {
            Ok(Some(Ok(bytes))) => bytes,
            Ok(Some(Err(_))) | Ok(None) => break,
            Err(_) => {
                state.abort_payload(&id, "PAYLOAD_IDLE_TIMEOUT").await;
                return error_response(FilesError::PayloadMismatch);
            }
        };
        count += chunk.len() as u64;
        if count > max || declared.is_some_and(|length| count > length) {
            state.abort_payload(&id, "PAYLOAD_TOO_LARGE").await;
            return error_response(FilesError::PayloadTooLarge);
        }
        if file.write_all(&chunk).is_err() {
            state.abort_payload(&id, "IO").await;
            return error_response(FilesError::Io);
        }
        hasher.update(&chunk);
    }
    if declared.is_some_and(|length| count != length) {
        state.abort_payload(&id, "PAYLOAD_MISMATCH").await;
        return error_response(FilesError::PayloadMismatch);
    }
    let digest = format!("{:x}", hasher.finalize());
    match state.finish_payload(&id, file, digest, count).await {
        Ok(view) => Json(view).into_response(),
        Err(error) => error_response(error),
    }
}

async fn commit(
    State(state): State<Arc<FilesState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(error) = read_control_body(body).await {
        return error_response(error);
    }
    let epoch = header_epoch(&headers).unwrap_or_default();
    match state.commit(&id, &epoch).await {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => error_response(error),
    }
}

async fn status(
    State(state): State<Arc<FilesState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if header_epoch(&headers).as_deref() != Some(state.config.epoch.as_str()) {
        return error_response(FilesError::InvalidEpoch);
    }
    match state.status(&id).await {
        Ok(view) => Json(view).into_response(),
        Err(error) => error_response(error),
    }
}

async fn seal(
    State(state): State<Arc<FilesState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(error) = read_control_body(body).await {
        return error_response(error);
    }
    let epoch = header_epoch(&headers).unwrap_or_default();
    match state.seal(&id, &epoch).await {
        Ok(view) => Json(view).into_response(),
        Err(error) => error_response(error),
    }
}

async fn files_capacity_handler(State(state): State<Arc<FilesState>>) -> Response {
    match files_capacity(&state.config) {
        Ok(view) => Json(view).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": "CAPACITY_UNAVAILABLE" })),
        )
            .into_response(),
    }
}

fn single_header(headers: &HeaderMap, name: &str) -> Result<Option<String>, FilesError> {
    let values: Vec<_> = headers.get_all(name).iter().collect();
    if values.len() > 1 {
        return Err(FilesError::PreconditionInvalid);
    }
    match values.first() {
        None => Ok(None),
        Some(value) => value
            .to_str()
            .map(|v| Some(v.to_string()))
            .map_err(|_| FilesError::PreconditionInvalid),
    }
}

fn read_name_header(headers: &HeaderMap) -> Result<String, FilesError> {
    single_header(headers, "x-minepanel-file-name")?.ok_or(FilesError::InvalidName)
}

fn read_expected_header(headers: &HeaderMap) -> Result<Option<String>, FilesError> {
    match single_header(headers, "if-match")? {
        None => Ok(None),
        Some(value) if is_strong_etag(&value) => Ok(Some(value)),
        Some(_) => Err(FilesError::PreconditionInvalid),
    }
}

async fn entries_handler(State(state): State<Arc<FilesState>>, headers: HeaderMap) -> Response {
    let epoch = header_epoch(&headers).unwrap_or_default();
    match state.list_entries(&epoch).await {
        Ok(body) => Json(body).into_response(),
        Err(error) => error_response(error),
    }
}

async fn entry_handler(State(state): State<Arc<FilesState>>, headers: HeaderMap) -> Response {
    let epoch = header_epoch(&headers).unwrap_or_default();
    let name = match read_name_header(&headers) {
        Ok(name) => name,
        Err(error) => return error_response(error),
    };
    let expected = match read_expected_header(&headers) {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    match state.read_entry(&name, &epoch, expected.as_deref()).await {
        Ok(entry) => Json(serde_json::json!({
            "version": 1,
            "epoch": state.config.epoch,
            "entry": entry,
        }))
        .into_response(),
        Err(error) => error_response(error),
    }
}

async fn content_handler(State(state): State<Arc<FilesState>>, headers: HeaderMap) -> Response {
    let epoch = header_epoch(&headers).unwrap_or_default();
    let name = match read_name_header(&headers) {
        Ok(name) => name,
        Err(error) => return error_response(error),
    };
    let expected = match read_expected_header(&headers) {
        Ok(value) => value,
        Err(error) => return error_response(error),
    };
    match state
        .read_content_stream(&name, &epoch, expected.as_deref())
        .await
    {
        Ok((stream, entry)) => {
            let mut response = Response::new(Body::from_stream(stream));
            *response.status_mut() = StatusCode::OK;
            let headers = response.headers_mut();
            headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            );
            headers.insert(
                header::CONTENT_LENGTH,
                HeaderValue::from_str(&entry.size_bytes.to_string()).unwrap(),
            );
            headers.insert(header::ETAG, HeaderValue::from_str(&entry.etag).unwrap());
            response
        }
        Err(error) => error_response(error),
    }
}

pub fn files_router(state: Arc<FilesState>) -> Router {
    Router::new()
        .route("/v1/files/entries", get(entries_handler))
        .route("/v1/files/entry", get(entry_handler))
        .route("/v1/files/content", get(content_handler))
        .route("/v1/files/capabilities", get(capabilities))
        .route("/v1/files/capacity", get(files_capacity_handler))
        .route("/v1/files/ops", post(reserve))
        .route("/v1/files/ops/{id}", get(status))
        .route("/v1/files/ops/{id}/payload", put(payload))
        .route("/v1/files/ops/{id}/commit", post(commit))
        .route("/v1/files/ops/{id}/seal", post(seal))
        .layer(middleware::from_fn_with_state(state.clone(), files_auth))
        .layer(DefaultBodyLimit::max(MAX_FILE_BYTES as usize))
        .with_state(state)
}

pub async fn run_files_server() -> i32 {
    if unsafe { libc::geteuid() } != 1000 || unsafe { libc::getegid() } != 1000 {
        eprintln!("files mode requires uid:gid 1000:1000");
        return 1;
    }
    let config = match FilesConfig::from_env() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("fs-helper files configuration error: {}", error.message());
            return 1;
        }
    };
    let state = match FilesState::new(config.clone()) {
        Ok(state) => Arc::new(state),
        Err(error) => {
            eprintln!("fs-helper files state error: {}", error.message());
            return 1;
        }
    };
    let app = files_router(state);
    let listener = match TcpListener::bind(config.bind).await {
        Ok(listener) => listener,
        Err(_) => {
            eprintln!("fs-helper files bind error");
            return 1;
        }
    };
    eprintln!("fs-helper files listening");
    if axum::serve(listener, app).await.is_err() {
        eprintln!("fs-helper files server error");
        return 1;
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    static NEXT_INTENT: AtomicU64 = AtomicU64::new(1);

    struct Fixture {
        root: PathBuf,
        workspace: PathBuf,
        lock: PathBuf,
        config: FilesConfig,
    }

    impl Fixture {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::SeqCst);
            let root =
                std::env::temp_dir().join(format!("fs-helper-files-{}-{id}", std::process::id()));
            fs::create_dir_all(&root).expect("root");
            let workspace = root.join("workspace");
            let lock = root.join("lock");
            fs::create_dir(&workspace).expect("workspace");
            fs::write(&lock, b"lock").expect("lock");
            let config = FilesConfig::open(
                &workspace,
                FILES_PROFILE,
                "epoch-1",
                &lock,
                [7u8; 32],
                "127.0.0.1:0".parse().expect("bind"),
            )
            .expect("config");
            Self {
                root,
                workspace,
                lock,
                config,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn intent(name: &str) -> CreateIntent {
        let seq = NEXT_INTENT.fetch_add(1, Ordering::SeqCst);
        let d = Sha256::digest(format!("{name}-{seq}").as_bytes());
        let operation_id = format!(
            "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-4{:01x}{:02x}-8{:01x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
            d[0], d[1], d[2], d[3], d[4], d[5], d[6] & 0x0f, d[7], d[8] & 0x0f, d[9], d[10], d[11], d[12], d[13], d[14], d[15]
        );
        CreateIntent {
            kind: "CREATE".into(),
            name: name.into(),
            expected_absent: true,
            expected_etag: None,
            deadline_seconds: 60,
            operation_id: Some(operation_id),
        }
    }

    fn kind_intent(kind: &str, name: &str, expected_etag: Option<String>) -> CreateIntent {
        let mut value = intent(name);
        value.kind = kind.into();
        value.expected_absent = kind == "CREATE";
        value.expected_etag = expected_etag;
        value
    }

    async fn publish(state: &FilesState, value: CreateIntent, bytes: &[u8]) -> CommitReceipt {
        let op = state.reserve(value, "epoch-1").await.expect("reserve");
        if op.kind.as_deref() != Some("DELETE") {
            let (file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
            {
                use std::io::Write;
                let mut f = file.try_clone().unwrap();
                f.write_all(bytes).unwrap();
            }
            let digest = format!("{:x}", Sha256::digest(bytes));
            state
                .finish_payload(&op.operation_id, file, digest, bytes.len() as u64)
                .await
                .expect("finish");
        }
        state
            .commit(&op.operation_id, "epoch-1")
            .await
            .expect("commit")
    }

    #[test]
    fn accepts_only_canonical_lowercase_txt_or_json_names() {
        assert!(validate_name("notes.txt").is_ok());
        assert!(validate_name("a-b_c.json").is_ok());
        for name in [
            "../a.txt", "A.txt", "a.sh", ".txt", "a/b.txt", "a..txt", "a.txt/",
        ] {
            assert!(validate_name(name).is_err(), "accepted {name}");
        }
    }

    #[test]
    fn rejects_wrong_profile_epoch_and_workspace_owner() {
        let fixture = Fixture::new();
        assert_eq!(
            FilesConfig::open(
                &fixture.workspace,
                "other",
                "epoch-1",
                &fixture.lock,
                [1; 32],
                "127.0.0.1:0".parse().unwrap()
            )
            .unwrap_err(),
            FilesConfigError::ProfileInvalid
        );
        assert_eq!(
            FilesConfig::open(
                &fixture.workspace,
                FILES_PROFILE,
                "../x",
                &fixture.lock,
                [1; 32],
                "127.0.0.1:0".parse().unwrap()
            )
            .unwrap_err(),
            FilesConfigError::EpochInvalid
        );
        let mut config = fixture.config.clone();
        config.epoch = "epoch-1".into();
        let state = FilesState::new(config).expect("state");
        assert!(state.config.capabilities()["profile"] == FILES_PROFILE);
    }

    #[tokio::test]
    async fn reserve_rejects_non_create_and_active_duplicate() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let mut wrong = intent("a.txt");
        wrong.kind = "DELETE".into();
        assert_eq!(
            state.reserve(wrong, "epoch-1").await.unwrap_err(),
            FilesError::InvalidIntent
        );
        let first = state
            .reserve(intent("a.txt"), "epoch-1")
            .await
            .expect("reserve");
        assert_eq!(first.state, OperationState::Reserved);
        assert_eq!(
            state.reserve(intent("b.txt"), "epoch-1").await.unwrap_err(),
            FilesError::ActiveOperation
        );
    }

    #[tokio::test]
    async fn payload_commit_writes_once_and_never_overwrites() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let op = state
            .reserve(intent("notes.txt"), "epoch-1")
            .await
            .expect("reserve");
        let (file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
        let bytes = b"hello files\n";
        file.set_len(0).unwrap();
        {
            use std::io::Write;
            let mut f = file.try_clone().unwrap();
            f.write_all(bytes).unwrap();
        }
        let digest = format!("{:x}", Sha256::digest(bytes));
        state
            .finish_payload(&op.operation_id, file, digest.clone(), bytes.len() as u64)
            .await
            .expect("finish");
        let receipt = state
            .commit(&op.operation_id, "epoch-1")
            .await
            .expect("commit");
        assert_eq!(receipt.state, OperationState::Committed);
        assert!(receipt.entry.etag.starts_with("\"v1.") && receipt.entry.etag.len() == 69);
        assert!(receipt.entry.etag.ends_with("\""));
        assert_eq!(
            fs::read(fixture.workspace.join("notes.txt")).unwrap(),
            bytes
        );
        assert_eq!(
            state.commit(&op.operation_id, "epoch-1").await.unwrap_err(),
            FilesError::Conflict
        );

        let second = state
            .reserve(intent("notes.txt"), "epoch-1")
            .await
            .expect("reserve2");
        let (file, _) = state
            .begin_payload(&second.operation_id)
            .await
            .expect("begin2");
        {
            let mut f = file.try_clone().unwrap();
            f.write_all(b"overwrite").unwrap();
            f.sync_all().unwrap();
        }
        let d2 = format!("{:x}", Sha256::digest(b"overwrite"));
        state
            .finish_payload(&second.operation_id, file, d2, 9)
            .await
            .expect("finish2");
        assert_eq!(
            state
                .commit(&second.operation_id, "epoch-1")
                .await
                .unwrap_err(),
            FilesError::TargetExists
        );
        assert_eq!(
            fs::read(fixture.workspace.join("notes.txt")).unwrap(),
            bytes
        );
    }

    #[tokio::test]
    async fn seal_rejects_commit_and_epoch_mismatch_is_refused() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let op = state
            .reserve(intent("a.json"), "epoch-1")
            .await
            .expect("reserve");
        assert_eq!(
            state
                .seal(&op.operation_id, "epoch-1")
                .await
                .expect("seal")
                .state,
            OperationState::Sealed
        );
        assert_eq!(
            state.commit(&op.operation_id, "epoch-1").await.unwrap_err(),
            FilesError::Conflict
        );
        let op2 = state
            .reserve(intent("b.json"), "epoch-1")
            .await
            .expect("reserve2");
        assert_eq!(
            state
                .commit(&op2.operation_id, "wrong-epoch")
                .await
                .unwrap_err(),
            FilesError::InvalidEpoch
        );
        assert_eq!(
            state
                .commit(&op2.operation_id, "epoch-1")
                .await
                .unwrap_err(),
            FilesError::Conflict
        );
    }

    #[test]
    fn lock_is_process_lifetime_and_active_restart_is_refused() {
        let fixture = Fixture::new();
        assert_eq!(
            FilesConfig::open(
                &fixture.workspace,
                FILES_PROFILE,
                "epoch-1",
                &fixture.lock,
                [7u8; 32],
                "127.0.0.1:0".parse().unwrap(),
            )
            .unwrap_err(),
            FilesConfigError::LockBusy
        );
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        runtime.block_on(async {
            let state = FilesState::new(fixture.config.clone()).expect("state");
            let _op = state
                .reserve(intent("active.txt"), "epoch-1")
                .await
                .expect("reserve");
        });
        let loaded = load_operations(&fixture.config).expect("active journal loads");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].journal.state, OperationState::Reserved);
    }

    #[tokio::test]
    async fn reserve_is_idempotent_for_same_id_and_refuses_different_intent() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let first = state
            .reserve(intent("a.txt"), "epoch-1")
            .await
            .expect("reserve");
        let mut same = intent("a.txt");
        same.operation_id = first.operation_id.clone().into();
        let again = state.reserve(same, "epoch-1").await.expect("idempotent");
        assert_eq!(first.operation_id, again.operation_id);
        assert_eq!(again.state, OperationState::Reserved);
        let mut conflicting = intent("b.txt");
        conflicting.operation_id = first.operation_id.clone().into();
        assert_eq!(
            state.reserve(conflicting, "epoch-1").await.unwrap_err(),
            FilesError::Conflict
        );
        let mut missing = intent("c.txt");
        missing.operation_id = None;
        assert_eq!(
            state.reserve(missing, "epoch-1").await.unwrap_err(),
            FilesError::InvalidIntent
        );
    }

    #[tokio::test]
    async fn published_file_restart_and_terminal_journal_survive() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let op = state
            .reserve(intent("notes.txt"), "epoch-1")
            .await
            .expect("reserve");
        let (file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
        {
            let mut f = file.try_clone().unwrap();
            f.write_all(b"hello").unwrap();
        }
        let d = format!("{:x}", Sha256::digest(b"hello"));
        state
            .finish_payload(&op.operation_id, file, d, 5)
            .await
            .expect("finish");
        state
            .commit(&op.operation_id, "epoch-1")
            .await
            .expect("commit");
        assert!(fixture.workspace.join("notes.txt").is_file());
        let journal = fixture
            .workspace
            .join(TMP_DIR)
            .join(&op.operation_id)
            .join("journal.json");
        assert!(journal.is_file());
        drop(state);
        let restarted = FilesState::new(fixture.config.clone()).expect("restart after publish");
        assert_eq!(
            restarted
                .status(&op.operation_id)
                .await
                .expect("journal loaded")
                .state,
            OperationState::Committed
        );
        assert!(journal.is_file(), "terminal journal survives restart");
    }

    #[tokio::test]
    async fn rename_no_replace_failure_is_terminal_and_never_publishes() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let op = state
            .reserve(intent("notes.txt"), "epoch-1")
            .await
            .expect("reserve");
        let (file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
        {
            let mut f = file.try_clone().unwrap();
            f.write_all(b"new").unwrap();
        }
        let d = format!("{:x}", Sha256::digest(b"new"));
        state
            .finish_payload(&op.operation_id, file, d, 3)
            .await
            .expect("finish");
        fs::write(fixture.workspace.join("notes.txt"), b"old").unwrap();
        assert_eq!(
            state.commit(&op.operation_id, "epoch-1").await.unwrap_err(),
            FilesError::TargetExists
        );
        assert_eq!(
            state.status(&op.operation_id).await.expect("status").state,
            OperationState::Failed
        );
        assert_eq!(
            fs::read(fixture.workspace.join("notes.txt")).unwrap(),
            b"old"
        );
        assert_eq!(
            state.commit(&op.operation_id, "epoch-1").await.unwrap_err(),
            FilesError::Conflict
        );
        let next = state
            .reserve(intent("other.txt"), "epoch-1")
            .await
            .expect("slot released");
        assert_eq!(next.state, OperationState::Reserved);
    }

    #[tokio::test]
    async fn resealing_old_operation_does_not_release_new_active_slot() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let old = state
            .reserve(intent("old.txt"), "epoch-1")
            .await
            .expect("reserve old");
        state
            .seal(&old.operation_id, "epoch-1")
            .await
            .expect("seal old");
        let current = state
            .reserve(intent("new.txt"), "epoch-1")
            .await
            .expect("reserve new");
        state
            .seal(&old.operation_id, "epoch-1")
            .await
            .expect("reseal old");
        assert_eq!(
            state
                .reserve(intent("third.txt"), "epoch-1")
                .await
                .unwrap_err(),
            FilesError::ActiveOperation
        );
        assert_eq!(
            state
                .status(&current.operation_id)
                .await
                .expect("status")
                .state,
            OperationState::Reserved
        );
    }

    #[tokio::test]
    async fn post_rename_fsync_failure_becomes_ambiguous_and_seal_refuses() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let op = state
            .reserve(intent("notes.txt"), "epoch-1")
            .await
            .expect("reserve");
        let (file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
        {
            let mut f = file.try_clone().unwrap();
            f.write_all(b"hello").unwrap();
        }
        let d = format!("{:x}", Sha256::digest(b"hello"));
        state
            .finish_payload(&op.operation_id, file, d, 5)
            .await
            .expect("finish");
        FAIL_WORKSPACE_FSYNC.with(|flag| flag.set(true));
        assert_eq!(
            state.commit(&op.operation_id, "epoch-1").await.unwrap_err(),
            FilesError::Io
        );
        assert_eq!(
            state.status(&op.operation_id).await.expect("status").state,
            OperationState::Ambiguous
        );
        assert!(fixture.workspace.join("notes.txt").is_file());
        assert_eq!(
            state.seal(&op.operation_id, "epoch-1").await.unwrap_err(),
            FilesError::Conflict
        );
        assert_eq!(
            state
                .reserve(intent("other.txt"), "epoch-1")
                .await
                .unwrap_err(),
            FilesError::ActiveOperation
        );
    }

    #[tokio::test]
    async fn seal_during_stream_is_refused_and_slot_stays_held() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let op = state
            .reserve(intent("notes.txt"), "epoch-1")
            .await
            .expect("reserve");
        let (file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
        assert_eq!(
            state.seal(&op.operation_id, "epoch-1").await.unwrap_err(),
            FilesError::Conflict
        );
        assert_eq!(
            state
                .reserve(intent("other.txt"), "epoch-1")
                .await
                .unwrap_err(),
            FilesError::ActiveOperation
        );
        drop(file);
        state.abort_payload(&op.operation_id, "DISCONNECT").await;
        assert_eq!(
            state
                .status(&op.operation_id)
                .await
                .expect("evidence")
                .state,
            OperationState::Failed
        );
        assert_eq!(
            state
                .reserve(intent("other.txt"), "epoch-1")
                .await
                .expect("slot freed")
                .state,
            OperationState::Reserved
        );
    }

    #[tokio::test]
    async fn elapsed_deadline_does_not_release_active_fence() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let mut short = intent("notes.txt");
        short.deadline_seconds = 1;
        let op = state.reserve(short, "epoch-1").await.expect("reserve");
        tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
        assert_eq!(
            state
                .reserve(intent("other.txt"), "epoch-1")
                .await
                .unwrap_err(),
            FilesError::ActiveOperation
        );
        assert_eq!(
            state
                .status(&op.operation_id)
                .await
                .expect("evidence retained")
                .state,
            OperationState::Reserved
        );
    }

    #[tokio::test]
    async fn byte_identical_reupload_gets_new_generation_and_etag() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let bytes = b"same bytes";
        let d = format!("{:x}", Sha256::digest(bytes));
        let first = state
            .reserve(intent("a.txt"), "epoch-1")
            .await
            .expect("reserve1");
        let (file, _) = state
            .begin_payload(&first.operation_id)
            .await
            .expect("begin1");
        {
            let mut f = file.try_clone().unwrap();
            f.write_all(bytes).unwrap();
        }
        state
            .finish_payload(&first.operation_id, file, d.clone(), bytes.len() as u64)
            .await
            .expect("finish1");
        let r1 = state
            .commit(&first.operation_id, "epoch-1")
            .await
            .expect("commit1");
        let second = state
            .reserve(intent("b.txt"), "epoch-1")
            .await
            .expect("reserve2");
        let (file, _) = state
            .begin_payload(&second.operation_id)
            .await
            .expect("begin2");
        {
            let mut f = file.try_clone().unwrap();
            f.write_all(bytes).unwrap();
        }
        state
            .finish_payload(&second.operation_id, file, d.clone(), bytes.len() as u64)
            .await
            .expect("finish2");
        let r2 = state
            .commit(&second.operation_id, "epoch-1")
            .await
            .expect("commit2");
        assert_ne!(r1.entry.etag, r2.entry.etag);
        assert!(
            r1.entry.etag.starts_with("\"v1.")
                && r1.entry.etag.ends_with('\"')
                && r1.entry.etag.len() == 69
        );
        assert!(r2.entry.etag.starts_with("\"v1.") && r2.entry.etag.len() == 69);
        let path = fixture.workspace.join("a.txt");
        let cpath = std::ffi::CString::new(path.to_string_lossy().as_bytes()).unwrap();
        let cname = std::ffi::CString::new(LOCK_XATTR).unwrap();
        let mut buf = [0u8; 128];
        let len = unsafe {
            libc::getxattr(
                cpath.as_ptr(),
                cname.as_ptr(),
                buf.as_mut_ptr().cast(),
                buf.len(),
            )
        };
        assert!(len > 0);
        let stored = String::from_utf8(buf[..len as usize].to_vec()).unwrap();
        assert!(is_canonical_uuid_v4(&stored));
        assert!(!stored.contains(&d));
        drop(state);
        let restarted = FilesState::new(fixture.config.clone()).expect("restart");
        let view = restarted.status(&first.operation_id).await.expect("status");
        assert_eq!(view.etag.as_deref(), Some(r1.entry.etag.as_str()));
        let base = opaque_etag(1, 2, "a.txt", &stored, &d);
        assert_ne!(base, opaque_etag(1, 2, "b.txt", &stored, &d));
        assert_ne!(
            base,
            opaque_etag(1, 2, "a.txt", "11111111-1111-4111-8111-111111111111", &d)
        );
        assert_ne!(base, opaque_etag(9, 2, "a.txt", &stored, &d));
    }

    #[test]
    fn symlink_fifo_hardlink_and_unknown_entries_are_refused() {
        let fixture = Fixture::new();
        std::os::unix::fs::symlink("/etc/passwd", fixture.workspace.join("evil.txt")).unwrap();
        assert_eq!(
            FilesState::new(fixture.config.clone()).unwrap_err(),
            FilesConfigError::WorkspaceEntryInvalid
        );
        fs::remove_file(fixture.workspace.join("evil.txt")).unwrap();
        let fifo =
            std::ffi::CString::new(fixture.workspace.join("pipe.txt").to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert_eq!(
            FilesState::new(fixture.config.clone()).unwrap_err(),
            FilesConfigError::WorkspaceEntryInvalid
        );
        fs::remove_file(fixture.workspace.join("pipe.txt")).unwrap();
        fs::write(fixture.workspace.join("a.txt"), b"a").unwrap();
        fs::hard_link(
            fixture.workspace.join("a.txt"),
            fixture.workspace.join("b.txt"),
        )
        .unwrap();
        assert_eq!(
            FilesState::new(fixture.config.clone()).unwrap_err(),
            FilesConfigError::WorkspaceEntryInvalid
        );
        fs::remove_file(fixture.workspace.join("b.txt")).unwrap();
        fs::write(fixture.workspace.join(".hidden"), b"x").unwrap();
        assert_eq!(
            FilesState::new(fixture.config.clone()).unwrap_err(),
            FilesConfigError::WorkspaceBoundary
        );
    }

    #[test]
    fn shared_files_protocol_fixture_parses_with_strict_shapes() {
        let raw = include_str!("../tests/fixtures/files-v1.json");
        let value: serde_json::Value = serde_json::from_str(raw).expect("fixture json");
        assert_eq!(value["profile"], FILES_PROFILE);
        let intent: CreateIntent =
            serde_json::from_value(value["createIntent"].clone()).expect("intent");
        assert_eq!(intent.kind, "CREATE");
        assert!(intent.expected_absent);
        validate_name(&intent.name).expect("name");
        let journal: Journal = serde_json::from_value(value["journal"].clone()).expect("journal");
        assert_eq!(journal.state, OperationState::Committed);
        assert_eq!(
            value["capabilities"]["limits"]["maxFileBytes"],
            MAX_FILE_BYTES
        );
        assert_eq!(journal.kind, "CREATE");
        for key in ["replaceIntent", "deleteIntent"] {
            let parsed: CreateIntent =
                serde_json::from_value(value[key].clone()).expect("new intent");
            assert!(parsed.expected_etag.is_some());
            assert!(!parsed.expected_absent);
        }
        let delete_receipt: CommitReceipt =
            serde_json::from_value(value["deleteReceipt"].clone()).expect("delete receipt");
        assert_eq!(
            delete_receipt.evidence.expect("evidence").disposition,
            "trash"
        );
    }

    #[test]
    fn golden_capabilities_shape_is_stable() {
        let fixture = Fixture::new();
        let caps = fixture.config.capabilities();
        assert_eq!(caps["profile"], "files-v1");
        assert_eq!(caps["epoch"], "epoch-1");
        assert_eq!(caps["limits"]["maxFileBytes"], MAX_FILE_BYTES);
        assert_eq!(
            caps["workspace"]["device"],
            fixture.config.workspace_device.to_string()
        );
    }

    #[tokio::test]
    async fn namespace_escape_attempt_is_rejected() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        for bad in ["../escape.txt", "/tmp/escape.txt", "dir/escape.txt"] {
            assert!(state.reserve(intent(bad), "epoch-1").await.is_err());
        }
        let op = state
            .reserve(intent("notes.txt"), "epoch-1")
            .await
            .expect("reserve");
        let (file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
        drop(file);
        let payload = fixture
            .config
            .workspace_path
            .join(".minepanel-tmp")
            .join(&op.operation_id)
            .join("payload");
        let outside = fixture
            .config
            .workspace_path
            .parent()
            .unwrap()
            .join("outside.txt");
        fs::write(&outside, b"outside").expect("outside");
        fs::remove_file(&payload).expect("remove payload");
        std::os::unix::fs::symlink(&outside, &payload).expect("symlink");
        assert!(state.commit(&op.operation_id, "epoch-1").await.is_err());
        assert_eq!(fs::read(&outside).expect("read outside"), b"outside");
        assert!(!fixture.config.workspace_path.join("notes.txt").exists());
    }

    struct StalledBody;
    impl futures_core::Stream for StalledBody {
        type Item = Result<Vec<u8>, std::io::Error>;
        fn poll_next(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Self::Item>> {
            std::task::Poll::Pending
        }
    }

    #[tokio::test]
    async fn stalled_control_body_is_rejected_without_waiting() {
        let started = Instant::now();
        let error = read_control_body(Body::from_stream(StalledBody))
            .await
            .unwrap_err();
        assert_eq!(error, FilesError::InvalidIntent);
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn staged_fifo_commit_fails_fast_and_status_still_answers() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let op = state
            .reserve(intent("notes.txt"), "epoch-1")
            .await
            .expect("reserve");
        let (file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
        drop(file);
        let payload = fixture
            .config
            .workspace_path
            .join(".minepanel-tmp")
            .join(&op.operation_id)
            .join("payload");
        fs::remove_file(&payload).expect("remove payload");
        let c_path = std::ffi::CString::new(payload.to_string_lossy().as_bytes()).expect("cstring");
        assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);
        let commit = tokio::time::timeout(
            Duration::from_millis(500),
            state.commit(&op.operation_id, "epoch-1"),
        )
        .await
        .expect("commit must not block");
        assert!(commit.is_err());
        let status =
            tokio::time::timeout(Duration::from_millis(500), state.status(&op.operation_id))
                .await
                .expect("status must not block");
        assert!(status.is_ok());
    }

    #[tokio::test]
    async fn mismatched_journal_binding_fails_startup_and_keeps_evidence() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let op = state
            .reserve(intent("notes.txt"), "epoch-1")
            .await
            .expect("reserve");
        let (mut file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
        file.write_all(b"hello").expect("write");
        let digest = format!("{:x}", Sha256::digest(b"hello"));
        state
            .finish_payload(&op.operation_id, file, digest, 5)
            .await
            .expect("finish");
        state
            .commit(&op.operation_id, "epoch-1")
            .await
            .expect("commit");
        drop(state);
        let op_dir = fixture
            .config
            .workspace_path
            .join(".minepanel-tmp")
            .join(&op.operation_id);
        let journal_path = op_dir.join("journal.json");
        let text = fs::read_to_string(&journal_path).expect("journal");
        let mutated = text.replace("epoch-1", "other-epoch");
        assert_ne!(text, mutated);
        fs::write(&journal_path, mutated).expect("write");
        assert!(FilesState::new(fixture.config.clone()).is_err());
        assert!(op_dir.exists());
    }

    #[test]
    fn capabilities_nodev_matches_workspace_mount() {
        let fixture = Fixture::new();
        let workspace = File::open(&fixture.config.workspace_path).expect("workspace");
        let mut info: libc::statvfs = unsafe { std::mem::zeroed() };
        assert_eq!(
            unsafe { libc::fstatvfs(workspace.as_raw_fd(), &mut info) },
            0
        );
        let expected = info.f_flag & libc::ST_NODEV != 0;
        assert_eq!(fixture.config.workspace_nodev, expected);
    }

    #[test]
    fn capacity_counts_and_fails_closed_on_unsafe_entries() {
        let fixture = Fixture::new();
        let empty = files_capacity(&fixture.config).expect("capacity");
        assert_eq!(empty.active_files, 0);
        fs::write(fixture.config.workspace_path.join("a.txt"), b"hello").expect("write");
        let counted = files_capacity(&fixture.config).expect("capacity");
        assert_eq!(counted.used_bytes, 5);
        assert_eq!(counted.active_files, 1);
        std::os::unix::fs::symlink(
            fixture.config.workspace_path.join("a.txt"),
            fixture.config.workspace_path.join("link.txt"),
        )
        .expect("symlink");
        assert_eq!(
            files_capacity(&fixture.config).unwrap_err(),
            FilesConfigError::CapacityUnavailable
        );
        fs::remove_file(fixture.config.workspace_path.join("link.txt")).expect("unlink");
        let many = fixture.config.workspace_path.join("many");
        fs::create_dir(&many).expect("dir");
        for i in 0..1025 {
            fs::write(many.join(format!("f{i}.txt")), b"").expect("write");
        }
        assert_eq!(
            files_capacity(&fixture.config).unwrap_err(),
            FilesConfigError::CapacityUnavailable
        );
    }

    #[test]
    fn stale_probe_regular_file_is_replaced_on_startup() {
        let fixture = Fixture::new();
        let tmp = fixture.config.workspace_path.join(".minepanel-tmp");
        fs::create_dir_all(&tmp).expect("tmp");
        fs::write(tmp.join("probe"), b"stale").expect("stale probe");
        let state = FilesState::new(fixture.config.clone());
        let entries: Vec<String> = fs::read_dir(&tmp)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert!(state.is_ok(), "{:?} entries {:?}", state.err(), entries);
        assert!(!tmp.join("probe").exists());
        assert!(!tmp.join("probe2").exists());
    }

    #[test]
    fn unknown_tmp_probe_object_still_fails_closed() {
        let fixture = Fixture::new();
        let tmp = fixture.config.workspace_path.join(".minepanel-tmp");
        fs::create_dir_all(&tmp).expect("tmp");
        fs::create_dir(tmp.join("probe")).expect("probe dir");
        assert_eq!(
            FilesState::new(fixture.config.clone()).err(),
            Some(FilesConfigError::WorkspaceBoundary)
        );
    }

    #[tokio::test]
    async fn abort_payload_releases_inflight_flag_and_slot() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let op = state
            .reserve(intent("notes.txt"), "epoch-1")
            .await
            .expect("reserve");
        let (file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
        drop(file);
        state.abort_payload(&op.operation_id, "IO").await;
        let sealed = state
            .seal(&op.operation_id, "epoch-1")
            .await
            .expect("seal after abort");
        assert_eq!(sealed.state, OperationState::Sealed);
        let view = state.status(&op.operation_id).await.expect("status");
        assert_eq!(view.state, OperationState::Sealed);
    }

    #[test]
    fn strong_etag_grammar_is_strict_for_replace_and_delete() {
        let valid = format!("{}v1.{}{}", '"', "a".repeat(64), '"');
        assert!(is_strong_etag(&valid));
        assert!(!is_strong_etag(&format!("{}v1.short{}", '"', '"')));
        assert!(!is_strong_etag(&format!(
            "{}v1.{}{}",
            '"',
            "A".repeat(64),
            '"'
        )));
        assert!(!is_strong_etag(&format!(
            "W/{}v1.{}{}",
            '"',
            "a".repeat(64),
            '"'
        )));
    }
    #[tokio::test]
    async fn item10_list_entry_content_and_if_match() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let receipt = publish(&state, intent("notes.txt"), b"hello").await;
        let list = state.list_entries("epoch-1").await.expect("list");
        assert_eq!(list["items"].as_array().unwrap().len(), 1);
        assert_eq!(list["items"][0]["name"], "notes.txt");
        assert_eq!(list["items"][0]["sizeBytes"], 5);
        let entry = state
            .read_entry("notes.txt", "epoch-1", None)
            .await
            .expect("entry");
        assert_eq!(entry.etag, receipt.entry.etag);
        assert_eq!(
            state
                .read_entry("notes.txt", "epoch-1", Some("\"v1.bad\""))
                .await
                .unwrap_err(),
            FilesError::TargetStale
        );
        assert!(state
            .read_entry("notes.txt", "epoch-1", Some(&receipt.entry.etag))
            .await
            .is_ok());
        let (bytes, _) = state
            .read_content("notes.txt", "epoch-1", Some(&receipt.entry.etag))
            .await
            .expect("content");
        assert_eq!(bytes, b"hello");
        let active = state
            .reserve(intent("other.txt"), "epoch-1")
            .await
            .expect("reserve");
        assert_eq!(
            state
                .read_entry("notes.txt", "epoch-1", None)
                .await
                .unwrap_err(),
            FilesError::ReadBlocked
        );
        state
            .seal(&active.operation_id, "epoch-1")
            .await
            .expect("seal");
    }

    #[tokio::test]
    async fn item10_replace_exchange_keeps_displaced_payload_and_new_generation() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let first = publish(&state, intent("notes.txt"), b"same").await;
        let op = state
            .reserve(
                kind_intent("REPLACE", "notes.txt", Some(first.entry.etag.clone())),
                "epoch-1",
            )
            .await
            .expect("reserve replace");
        let (file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
        {
            use std::io::Write;
            let mut f = file.try_clone().unwrap();
            f.write_all(b"same").unwrap();
        }
        let digest = format!("{:x}", Sha256::digest(b"same"));
        state
            .finish_payload(&op.operation_id, file, digest, 4)
            .await
            .expect("finish");
        let receipt = state
            .commit(&op.operation_id, "epoch-1")
            .await
            .expect("commit");
        assert_ne!(receipt.entry.etag, first.entry.etag);
        assert_eq!(receipt.entry.etag.len(), 69);
        let evidence = receipt.evidence.expect("evidence");
        assert_eq!(evidence.disposition, "payload");
        assert_eq!(evidence.entry.etag, first.entry.etag);
        assert_eq!(
            fs::read(fixture.workspace.join("notes.txt")).unwrap(),
            b"same"
        );
        let displaced = fixture
            .workspace
            .join(TMP_DIR)
            .join(&op.operation_id)
            .join("payload");
        assert_eq!(fs::read(displaced).unwrap(), b"same");
        let status = state.status(&op.operation_id).await.expect("status");
        assert_eq!(status.kind.as_deref(), Some("REPLACE"));
        assert_eq!(
            status.evidence.expect("status evidence").disposition,
            "payload"
        );
    }

    #[tokio::test]
    async fn item10_replace_refuses_stale_and_absent_without_mutation() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let first = publish(&state, intent("notes.txt"), b"old").await;
        let bogus = format!("\"v1.{}\"", "f".repeat(64));
        let op = state
            .reserve(kind_intent("REPLACE", "notes.txt", Some(bogus)), "epoch-1")
            .await
            .expect("reserve stale");
        let (file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
        {
            use std::io::Write;
            let mut f = file.try_clone().unwrap();
            f.write_all(b"new").unwrap();
        }
        let digest = format!("{:x}", Sha256::digest(b"new"));
        state
            .finish_payload(&op.operation_id, file, digest, 3)
            .await
            .expect("finish");
        assert_eq!(
            state.commit(&op.operation_id, "epoch-1").await.unwrap_err(),
            FilesError::TargetStale
        );
        assert_eq!(
            fs::read(fixture.workspace.join("notes.txt")).unwrap(),
            b"old"
        );
        let absent = state
            .reserve(
                kind_intent("REPLACE", "missing.txt", Some(first.entry.etag.clone())),
                "epoch-1",
            )
            .await
            .expect("reserve absent");
        let (file, _) = state
            .begin_payload(&absent.operation_id)
            .await
            .expect("begin absent");
        {
            use std::io::Write;
            let mut f = file.try_clone().unwrap();
            f.write_all(b"x").unwrap();
        }
        let digest = format!("{:x}", Sha256::digest(b"x"));
        state
            .finish_payload(&absent.operation_id, file, digest, 1)
            .await
            .expect("finish absent");
        assert_eq!(
            state
                .commit(&absent.operation_id, "epoch-1")
                .await
                .unwrap_err(),
            FilesError::TargetAbsent
        );
    }

    #[tokio::test]
    async fn item10_delete_quarantines_to_trash_and_refuses_payload() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let first = publish(&state, intent("gone.txt"), b"trash me").await;
        let op = state
            .reserve(
                kind_intent("DELETE", "gone.txt", Some(first.entry.etag.clone())),
                "epoch-1",
            )
            .await
            .expect("reserve delete");
        assert_eq!(
            state.begin_payload(&op.operation_id).await.unwrap_err(),
            FilesError::InvalidIntent
        );
        let receipt = state
            .commit(&op.operation_id, "epoch-1")
            .await
            .expect("delete");
        assert_eq!(receipt.entry.etag, first.entry.etag);
        assert_eq!(receipt.evidence.expect("evidence").disposition, "trash");
        assert!(!fixture.workspace.join("gone.txt").exists());
        let trash = fixture
            .workspace
            .join(TMP_DIR)
            .join(&op.operation_id)
            .join("trash");
        assert_eq!(fs::read(trash).unwrap(), b"trash me");
        let status = state.status(&op.operation_id).await.expect("status");
        assert_eq!(status.kind.as_deref(), Some("DELETE"));
        assert_eq!(status.evidence.expect("evidence").disposition, "trash");
    }

    #[tokio::test]
    async fn item10_strict_intent_validation_and_list_unsafe_fails_closed() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let mut unknown = intent("notes.txt");
        unknown.kind = "MOVE".into();
        assert_eq!(
            state.reserve(unknown, "epoch-1").await.unwrap_err(),
            FilesError::InvalidIntent
        );
        let weak = kind_intent("DELETE", "notes.txt", Some("W/\"v1.a\"".into()));
        assert_eq!(
            state.reserve(weak, "epoch-1").await.unwrap_err(),
            FilesError::InvalidIntent
        );
        let create_with_tag = kind_intent(
            "CREATE",
            "notes.txt",
            Some(format!("\"v1.{}\"", "a".repeat(64))),
        );
        assert_eq!(
            state.reserve(create_with_tag, "epoch-1").await.unwrap_err(),
            FilesError::InvalidIntent
        );
        fs::write(fixture.workspace.join("bad.sh"), b"x").unwrap();
        assert_eq!(
            state.list_entries("epoch-1").await.unwrap_err(),
            FilesError::EntriesUnavailable
        );
        fs::remove_file(fixture.workspace.join("bad.sh")).unwrap();
        let list = state.list_entries("epoch-1").await.expect("clean list");
        assert_eq!(list["items"].as_array().unwrap().len(), 0);
    }
    #[tokio::test]
    async fn item10_list_bounds_64_raw_and_8k_body_overflow() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        for index in 0..64 {
            fs::write(fixture.workspace.join(format!("a{index}.txt")), b"x").unwrap();
        }
        assert_eq!(
            state.list_entries("epoch-1").await.unwrap_err(),
            FilesError::EntriesUnavailable
        );
        let many: Vec<serde_json::Value> = (0..64)
            .map(|index| {
                serde_json::json!({
                    "name": format!("{index}{}", "a".repeat(190)),
                    "sizeBytes": 4194304,
                })
            })
            .collect();
        assert_eq!(
            bounded_list_body("epoch-1", many).unwrap_err(),
            FilesError::EntriesUnavailable
        );
        let overflow_by_count: Vec<serde_json::Value> = (0..65)
            .map(|index| serde_json::json!({"name": format!("a{index}.txt"), "sizeBytes": 1}))
            .collect();
        assert_eq!(
            bounded_list_body("epoch-1", overflow_by_count).unwrap_err(),
            FilesError::EntriesUnavailable
        );
    }

    #[tokio::test]
    async fn item10_quota_counts_displaced_trash_without_active_credit() {
        let mut fixture = Fixture::new();
        fixture.config.files_quota_bytes = 1024;
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let first = publish(&state, intent("notes.txt"), b"1234567890").await;
        let replaced = publish(
            &state,
            kind_intent("REPLACE", "notes.txt", Some(first.entry.etag.clone())),
            b"abcdefghij",
        )
        .await;
        let _ = replaced;
        let capacity = files_capacity(&fixture.config).expect("capacity");
        assert!(capacity.used_bytes >= 20);
        assert!(capacity.used_bytes > capacity.quota_bytes);
        assert_eq!(capacity.active_files, 1);
        let op = state
            .reserve(
                kind_intent(
                    "DELETE",
                    "notes.txt",
                    Some(replaced_entry_etag(&state, "notes.txt").await),
                ),
                "epoch-1",
            )
            .await
            .expect("delete reserve");
        state
            .commit(&op.operation_id, "epoch-1")
            .await
            .expect("delete commit");
        let after = files_capacity(&fixture.config).expect("capacity after");
        assert!(after.used_bytes >= 20);
        assert_eq!(after.active_files, 0);
    }

    async fn replaced_entry_etag(state: &FilesState, name: &str) -> String {
        state
            .read_entry(name, "epoch-1", None)
            .await
            .expect("entry")
            .etag
    }

    #[tokio::test]
    async fn item10_crash_journal_pre_post_and_mixed_retain_evidence() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let first = publish(&state, intent("notes.txt"), b"old").await;
        let delete_op = state
            .reserve(
                kind_intent("DELETE", "notes.txt", Some(first.entry.etag.clone())),
                "epoch-1",
            )
            .await
            .expect("delete reserve");
        {
            let mut inner = state.inner.lock().await;
            let op = inner.ops.get_mut(&delete_op.operation_id).expect("op");
            op.journal.state = OperationState::PublishIntent;
            op.journal.evidence = Some(EvidenceReceipt {
                entry: op.journal.evidence.clone().map_or_else(
                    || EntryReceipt {
                        name: "notes.txt".into(),
                        size_bytes: 3,
                        etag: first.entry.etag.clone(),
                    },
                    |evidence| evidence.entry,
                ),
                digest: Some(format!("{:x}", Sha256::digest(b"old"))),
                disposition: "trash".into(),
            });
            write_journal(&fixture.config, &op.journal).expect("journal");
        }
        drop(state);
        let reloaded = FilesState::new(fixture.config.clone()).expect("reload pre");
        let status = reloaded
            .status(&delete_op.operation_id)
            .await
            .expect("status pre");
        assert_eq!(status.state, OperationState::PublishIntent);
        assert_eq!(status.evidence.expect("evidence pre").disposition, "trash");
        assert_eq!(
            reloaded
                .seal(&delete_op.operation_id, "epoch-1")
                .await
                .unwrap_err(),
            FilesError::Conflict
        );
        let _ = reloaded;

        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state2");
        let first = publish(&state, intent("notes.txt"), b"old").await;
        let replace_op = state
            .reserve(
                kind_intent("REPLACE", "notes.txt", Some(first.entry.etag.clone())),
                "epoch-1",
            )
            .await
            .expect("reserve replace");
        let (file, _) = state
            .begin_payload(&replace_op.operation_id)
            .await
            .expect("begin");
        {
            use std::io::Write;
            let mut f = file.try_clone().unwrap();
            f.write_all(b"new").unwrap();
        }
        state
            .finish_payload(
                &replace_op.operation_id,
                file,
                format!("{:x}", Sha256::digest(b"new")),
                3,
            )
            .await
            .expect("finish");
        FAIL_WORKSPACE_FSYNC.with(|flag| flag.set(true));
        assert_eq!(
            state
                .commit(&replace_op.operation_id, "epoch-1")
                .await
                .unwrap_err(),
            FilesError::Io
        );
        let status = state
            .status(&replace_op.operation_id)
            .await
            .expect("status post");
        assert_eq!(status.state, OperationState::Ambiguous);
        assert_eq!(
            status.evidence.expect("evidence post").disposition,
            "payload"
        );
        drop(state);
        let reloaded = FilesState::new(fixture.config.clone()).expect("reload post");
        let status = reloaded
            .status(&replace_op.operation_id)
            .await
            .expect("status reload");
        assert_eq!(status.state, OperationState::Ambiguous);
        assert_eq!(
            status.evidence.expect("evidence reload").disposition,
            "payload"
        );
        assert_eq!(
            fs::read(fixture.workspace.join("notes.txt")).unwrap(),
            b"new"
        );
        let displaced = fixture
            .workspace
            .join(TMP_DIR)
            .join(&replace_op.operation_id)
            .join("payload");
        assert_eq!(fs::read(displaced).unwrap(), b"old");
        assert_eq!(
            reloaded
                .seal(&replace_op.operation_id, "epoch-1")
                .await
                .unwrap_err(),
            FilesError::Conflict
        );
        drop(reloaded);

        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state3");
        let first = publish(&state, intent("notes.txt"), b"old").await;
        let delete_op = state
            .reserve(
                kind_intent("DELETE", "notes.txt", Some(first.entry.etag.clone())),
                "epoch-1",
            )
            .await
            .expect("reserve delete2");
        FAIL_WORKSPACE_FSYNC.with(|flag| flag.set(true));
        assert_eq!(
            state
                .commit(&delete_op.operation_id, "epoch-1")
                .await
                .unwrap_err(),
            FilesError::Io
        );
        let status = state
            .status(&delete_op.operation_id)
            .await
            .expect("delete status");
        assert_eq!(status.state, OperationState::Ambiguous);
        assert_eq!(
            status.evidence.expect("delete evidence").disposition,
            "trash"
        );
        assert!(!fixture.workspace.join("notes.txt").exists());
        let trash = fixture
            .workspace
            .join(TMP_DIR)
            .join(&delete_op.operation_id)
            .join("trash");
        assert_eq!(fs::read(trash).unwrap(), b"old");
    }

    #[tokio::test]
    async fn item10_error_and_log_output_never_leaks_names_or_paths() {
        let sensitive = "secret-name.txt";
        assert!(validate_name("secret-name.exe").is_err());
        let response = error_response(FilesError::InvalidName);
        let body = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .expect("body");
        let text = String::from_utf8(body.to_vec()).unwrap_or_default();
        assert!(!text.contains(sensitive));
        assert!(!text.contains('/'));
        assert!(!format!("{:?}", FilesError::EntriesUnavailable).contains(sensitive));
        assert!(!format!("{:?}", FilesError::TargetStale).contains(sensitive));
        assert_eq!(
            FilesError::EntriesUnavailable.status_and_code().1,
            "ENTRIES_UNAVAILABLE"
        );
    }
    #[tokio::test]
    async fn item10_list_refuses_active_mutation_and_symlink_traversal() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let active = state
            .reserve(intent("notes.txt"), "epoch-1")
            .await
            .expect("reserve");
        assert_eq!(
            state.list_entries("epoch-1").await.unwrap_err(),
            FilesError::ReadBlocked
        );
        state
            .seal(&active.operation_id, "epoch-1")
            .await
            .expect("seal");
        std::os::unix::fs::symlink("/etc/passwd", fixture.workspace.join("link.txt")).unwrap();
        assert_eq!(
            state.list_entries("epoch-1").await.unwrap_err(),
            FilesError::EntriesUnavailable
        );
    }

    #[tokio::test]
    async fn item10_streaming_reads_bounded_chunks_and_refuses_oversize() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        let payload = vec![b'x'; 200 * 1024];
        let op = state
            .reserve(intent("big.txt"), "epoch-1")
            .await
            .expect("reserve");
        let (file, _) = state.begin_payload(&op.operation_id).await.expect("begin");
        {
            use std::io::Write;
            let mut f = file.try_clone().unwrap();
            f.write_all(&payload).unwrap();
        }
        let digest = format!("{:x}", Sha256::digest(&payload));
        state
            .finish_payload(&op.operation_id, file, digest, payload.len() as u64)
            .await
            .expect("finish");
        let receipt = state
            .commit(&op.operation_id, "epoch-1")
            .await
            .expect("commit");
        let (mut stream, entry) = state
            .read_content_stream("big.txt", "epoch-1", Some(&receipt.entry.etag))
            .await
            .expect("stream");
        assert_eq!(entry.size_bytes as usize, payload.len());
        let mut collected = Vec::new();
        while let Ok(Some(chunk)) = stream.next_chunk() {
            assert!(chunk.len() <= 64 * 1024);
            collected.extend_from_slice(&chunk);
        }
        assert_eq!(collected, payload);
        let oversized = vec![b'y'; (MAX_FILE_BYTES + 1) as usize];
        fs::write(fixture.workspace.join("huge.txt"), oversized).unwrap();
        assert_eq!(
            state
                .read_content("huge.txt", "epoch-1", None)
                .await
                .unwrap_err(),
            FilesError::EntriesUnavailable
        );
    }
    #[tokio::test]
    async fn item10_repeated_invalid_entries_do_not_leak_dir_fds() {
        let fixture = Fixture::new();
        let state = FilesState::new(fixture.config.clone()).expect("state");
        std::fs::write(fixture.workspace.join("bad.sh"), b"x").unwrap();
        let root = fixture.root.clone();
        let count_fds = || {
            std::fs::read_dir("/proc/self/fd")
                .map(|entries| {
                    entries
                        .filter_map(|entry| entry.ok())
                        .filter_map(|entry| std::fs::read_link(entry.path()).ok())
                        .filter(|target| target.starts_with(&root))
                        .count()
                })
                .unwrap_or(0)
        };
        let before = count_fds();
        for _ in 0..40 {
            assert_eq!(
                state.list_entries("epoch-1").await.unwrap_err(),
                FilesError::EntriesUnavailable
            );
        }
        let after = count_fds();
        assert!(
            after <= before + 2,
            "fd leak: before={before} after={after}"
        );
    }
}
