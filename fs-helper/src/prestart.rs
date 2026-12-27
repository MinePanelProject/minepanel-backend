//! Bounded stopped-tree prestart scan for Item 14 Gate B (design §3).
//!
//! One-shot mode (`prestart`): opens the trusted loader directory `:ro`,
//! lists at most 256 entries, refuses scratch (`.minepanel-tmp`), unexpected
//! or non-regular entries, executable bits, missing artifacts and digest or
//! size mismatches for every expected enabled live JAR (`mp-<uuid>.jar`),
//! hashing in 64 KiB chunks. It never follows symlinks, never extracts or
//! reads nested files and never writes to the loader tree. Output is one
//! bounded JSON receipt line (or a typed refusal) with no paths.

use std::collections::BTreeMap;
use std::ffi::CStr;
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::os::fd::{AsFd, AsRawFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

use crate::inspect::MAX_JAR_BYTES;
use crate::paths::{open_beneath, PathError, RelativePath};
use crate::protocol::is_canonical_uuid_v4;

pub const POLICY: &str = "extensions-prestart-v1";
pub const LOADER_ROOT_DEFAULT: &str = "/loader";
pub const MAX_LOADER_ENTRIES: usize = 256;
pub const MAX_EXPECTED_ITEMS: usize = 16;
pub const CHUNK_BYTES: usize = 64 * 1024;
pub const DEFAULT_DEADLINE_SECONDS: u64 = 25;
pub const MAX_DEADLINE_SECONDS: u64 = 30;

const SCRATCH_NAME: &str = ".minepanel-tmp";
const S_IFMT: u32 = 0o170_000;
const S_IFREG: u32 = 0o100_000;
const S_IFDIR: u32 = 0o040_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrestartRefusal {
    InvalidRequest,
    ConfinementUnavailable,
    LoaderUnavailable,
    LoaderUnsafe,
    LoaderEntryCap,
    ScratchPresent,
    UnexpectedEntry,
    BadEntry,
    ExecutableEntry,
    MissingArtifact,
    DigestMismatch,
    ReadFailed,
    ScanTimeout,
}

impl PrestartRefusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidRequest => "INVALID_REQUEST",
            Self::ConfinementUnavailable => "CONFINEMENT_UNAVAILABLE",
            Self::LoaderUnavailable => "LOADER_UNAVAILABLE",
            Self::LoaderUnsafe => "LOADER_UNSAFE",
            Self::LoaderEntryCap => "LOADER_ENTRY_CAP",
            Self::ScratchPresent => "SCRATCH_PRESENT",
            Self::UnexpectedEntry => "UNEXPECTED_ENTRY",
            Self::BadEntry => "BAD_ENTRY",
            Self::ExecutableEntry => "EXECUTABLE_ENTRY",
            Self::MissingArtifact => "MISSING_ARTIFACT",
            Self::DigestMismatch => "DIGEST_MISMATCH",
            Self::ReadFailed => "READ_FAILED",
            Self::ScanTimeout => "SCAN_TIMEOUT",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedItem {
    pub leaf: String,
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrestartRequest {
    pub policy: String,
    pub server_id: String,
    pub enrollment_id: String,
    pub loader_root: PathBuf,
    pub expected: Vec<ExpectedItem>,
    pub deadline_seconds: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrestartOutcome {
    pub entries: usize,
    pub root_device: String,
    pub root_inode: String,
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_live_leaf(value: &str) -> bool {
    let Some(inner) = value
        .strip_prefix("mp-")
        .and_then(|rest| rest.strip_suffix(".jar"))
    else {
        return false;
    };
    is_canonical_uuid_v4(inner)
}

fn parse_u64(value: &str) -> Option<u64> {
    if value.is_empty()
        || value.starts_with('0')
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    value.parse::<u64>().ok()
}

fn parse_count(value: &str) -> Option<usize> {
    if value == "0" {
        return Some(0);
    }
    parse_u64(value).and_then(|parsed| {
        usize::try_from(parsed)
            .ok()
            .filter(|count| *count <= MAX_EXPECTED_ITEMS)
    })
}

fn parse_deadline_seconds(raw: Option<String>) -> u64 {
    raw.and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0 && *value <= MAX_DEADLINE_SECONDS)
        .unwrap_or(DEFAULT_DEADLINE_SECONDS)
}

pub fn parse_request(env: &dyn Fn(&str) -> Option<String>) -> Result<PrestartRequest, String> {
    let policy = env("FS_PRESTART_POLICY").unwrap_or_default();
    if policy != POLICY {
        return Err("FS_PRESTART_POLICY is invalid".to_string());
    }
    let server_id = env("FS_PRESTART_SERVER_ID").unwrap_or_default();
    if !is_canonical_uuid_v4(&server_id) {
        return Err("FS_PRESTART_SERVER_ID is invalid".to_string());
    }
    let enrollment_id = env("FS_PRESTART_ENROLLMENT_ID").unwrap_or_default();
    if !is_canonical_uuid_v4(&enrollment_id) {
        return Err("FS_PRESTART_ENROLLMENT_ID is invalid".to_string());
    }
    let root = env("FS_PRESTART_ROOT").unwrap_or_else(|| LOADER_ROOT_DEFAULT.to_string());
    if root.is_empty()
        || !root.starts_with('/')
        || root == "/"
        || root.split('/').any(|part| part == "." || part == "..")
        || root.ends_with('/')
    {
        return Err("FS_PRESTART_ROOT is invalid".to_string());
    }
    let count_raw = env("FS_PRESTART_EXPECTED_COUNT").unwrap_or_default();
    let count = parse_count(&count_raw)
        .ok_or_else(|| "FS_PRESTART_EXPECTED_COUNT is invalid".to_string())?;
    let mut expected = Vec::with_capacity(count);
    let mut seen = BTreeMap::new();
    for index in 0..count {
        let leaf = env(&format!("FS_PRESTART_EXPECTED_{index}_LEAF")).unwrap_or_default();
        if !is_live_leaf(&leaf) {
            return Err("expected leaf is invalid".to_string());
        }
        let sha256 = env(&format!("FS_PRESTART_EXPECTED_{index}_SHA256")).unwrap_or_default();
        if !is_sha256(&sha256) {
            return Err("expected digest is invalid".to_string());
        }
        let bytes_raw = env(&format!("FS_PRESTART_EXPECTED_{index}_BYTES")).unwrap_or_default();
        let bytes = parse_u64(&bytes_raw)
            .filter(|value| *value > 0 && *value <= MAX_JAR_BYTES)
            .ok_or_else(|| "expected size is invalid".to_string())?;
        if seen.insert(leaf.clone(), ()).is_some() {
            return Err("duplicate expected leaf".to_string());
        }
        expected.push(ExpectedItem {
            leaf,
            sha256,
            bytes,
        });
    }
    let deadline_seconds = parse_deadline_seconds(env("FS_PRESTART_DEADLINE_SECONDS"));
    Ok(PrestartRequest {
        policy,
        server_id,
        enrollment_id,
        loader_root: PathBuf::from(root),
        expected,
        deadline_seconds,
    })
}

fn open_loader_root(path: &Path) -> Result<File, PrestartRefusal> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| PrestartRefusal::LoaderUnavailable)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(PrestartRefusal::LoaderUnsafe);
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)
        .map_err(|_| PrestartRefusal::LoaderUnavailable)?;
    let identity = file
        .metadata()
        .map_err(|_| PrestartRefusal::LoaderUnavailable)?;
    if identity.mode() & S_IFMT != S_IFDIR {
        return Err(PrestartRefusal::LoaderUnsafe);
    }
    Ok(file)
}

fn list_dir_names(root: &File) -> Result<Vec<Vec<u8>>, PrestartRefusal> {
    // SAFETY: dup duplicates the valid root dirfd; fdopendir takes ownership of
    // the duplicate and closedir releases it.
    let dup_fd = unsafe { libc::dup(root.as_raw_fd()) };
    if dup_fd < 0 {
        return Err(PrestartRefusal::LoaderUnavailable);
    }
    // SAFETY: dup_fd is a valid open directory descriptor owned by us.
    let dir = unsafe { libc::fdopendir(dup_fd) };
    if dir.is_null() {
        // SAFETY: fdopendir failed, so we still own dup_fd.
        unsafe { libc::close(dup_fd) };
        return Err(PrestartRefusal::LoaderUnavailable);
    }
    let mut names = Vec::new();
    loop {
        // SAFETY: dir is a valid DIR*; readdir returns a pointer valid until the
        // next readdir call and d_name is a NUL-terminated C string.
        let entry = unsafe { libc::readdir(dir) };
        if entry.is_null() {
            break;
        }
        // SAFETY: entry is non-null and d_name is NUL-terminated.
        let bytes = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) }
            .to_bytes()
            .to_vec();
        if bytes == b"." || bytes == b".." {
            continue;
        }
        if names.len() >= MAX_LOADER_ENTRIES {
            // SAFETY: dir is still owned; closedir releases the dup descriptor.
            unsafe { libc::closedir(dir) };
            return Err(PrestartRefusal::LoaderEntryCap);
        }
        names.push(bytes);
    }
    // SAFETY: dir is a valid DIR* and is released exactly once here.
    unsafe { libc::closedir(dir) };
    Ok(names)
}

struct ExpectedPlan {
    sha256: String,
    bytes: u64,
}

fn hash_entry(
    root: &File,
    leaf: &str,
    plan: &ExpectedPlan,
    deadline: Instant,
) -> Result<(), PrestartRefusal> {
    if Instant::now() > deadline {
        return Err(PrestartRefusal::ScanTimeout);
    }
    let relative = RelativePath::parse(leaf).map_err(|_| PrestartRefusal::BadEntry)?;
    let fd = open_beneath(
        root.as_fd(),
        &relative,
        libc::O_RDONLY | libc::O_NOFOLLOW,
        0,
    )
    .map_err(|error| match error {
        PathError::Unsupported => PrestartRefusal::ConfinementUnavailable,
        PathError::Io(std::io::ErrorKind::NotFound) => PrestartRefusal::MissingArtifact,
        _ => PrestartRefusal::BadEntry,
    })?;
    // SAFETY: open_beneath returned an owned regular-file descriptor confined
    // beneath the loader root.
    let mut file = File::from(fd);
    let before = file.metadata().map_err(|_| PrestartRefusal::ReadFailed)?;
    if before.mode() & S_IFMT != S_IFREG || before.nlink() != 1 {
        return Err(PrestartRefusal::BadEntry);
    }
    if before.mode() & 0o111 != 0 {
        return Err(PrestartRefusal::ExecutableEntry);
    }
    if before.len() == 0 || before.len() > MAX_JAR_BYTES {
        return Err(PrestartRefusal::BadEntry);
    }
    if before.len() != plan.bytes {
        return Err(PrestartRefusal::DigestMismatch);
    }
    let mut hash = Sha256::new();
    let mut buffer = [0_u8; CHUNK_BYTES];
    let mut total = 0_u64;
    loop {
        if Instant::now() > deadline {
            return Err(PrestartRefusal::ScanTimeout);
        }
        let read = file
            .read(&mut buffer)
            .map_err(|_| PrestartRefusal::ReadFailed)?;
        if read == 0 {
            break;
        }
        total += read as u64;
        if total > plan.bytes || total > MAX_JAR_BYTES {
            return Err(PrestartRefusal::DigestMismatch);
        }
        hash.update(&buffer[..read]);
    }
    let after = file.metadata().map_err(|_| PrestartRefusal::ReadFailed)?;
    if total != plan.bytes
        || before.dev() != after.dev()
        || before.ino() != after.ino()
        || before.len() != after.len()
        || before.mtime() != after.mtime()
        || before.mtime_nsec() != after.mtime_nsec()
        || before.ctime() != after.ctime()
        || before.ctime_nsec() != after.ctime_nsec()
    {
        return Err(PrestartRefusal::BadEntry);
    }
    let digest: String =
        hash.finalize()
            .iter()
            .fold(String::with_capacity(64), |mut output, byte| {
                use std::fmt::Write as _;
                let _ = write!(output, "{byte:02x}");
                output
            });
    if digest != plan.sha256 {
        return Err(PrestartRefusal::DigestMismatch);
    }
    Ok(())
}

pub fn run(request: &PrestartRequest) -> Result<PrestartOutcome, PrestartRefusal> {
    if request.policy != POLICY
        || request.deadline_seconds == 0
        || request.expected.len() > MAX_EXPECTED_ITEMS
    {
        return Err(PrestartRefusal::InvalidRequest);
    }
    let deadline = Instant::now() + Duration::from_secs(request.deadline_seconds);
    let root = open_loader_root(&request.loader_root)?;
    let root_meta = root
        .metadata()
        .map_err(|_| PrestartRefusal::LoaderUnavailable)?;
    let names = list_dir_names(&root)?;
    let mut plans: BTreeMap<String, ExpectedPlan> = BTreeMap::new();
    for item in &request.expected {
        if !is_live_leaf(&item.leaf) || !is_sha256(&item.sha256) {
            return Err(PrestartRefusal::InvalidRequest);
        }
        plans.insert(
            item.leaf.clone(),
            ExpectedPlan {
                sha256: item.sha256.clone(),
                bytes: item.bytes,
            },
        );
    }
    let mut seen: BTreeMap<String, ()> = BTreeMap::new();
    for raw_name in &names {
        let name = std::str::from_utf8(raw_name).map_err(|_| PrestartRefusal::BadEntry)?;
        if name == SCRATCH_NAME {
            return Err(PrestartRefusal::ScratchPresent);
        }
        let plan = plans.get(name).ok_or(PrestartRefusal::UnexpectedEntry)?;
        hash_entry(&root, name, plan, deadline)?;
        seen.insert(name.to_string(), ());
    }
    for leaf in plans.keys() {
        if !seen.contains_key(leaf) {
            return Err(PrestartRefusal::MissingArtifact);
        }
    }
    Ok(PrestartOutcome {
        entries: names.len(),
        root_device: root_meta.dev().to_string(),
        root_inode: root_meta.ino().to_string(),
    })
}

pub fn receipt_ok_json(
    request: &PrestartRequest,
    outcome: &PrestartOutcome,
) -> Result<String, String> {
    serde_json::to_string(&serde_json::json!({
        "version": 1,
        "status": "OK",
        "policy": request.policy,
        "serverId": request.server_id,
        "enrollmentId": request.enrollment_id,
        "entries": outcome.entries,
        "rootDevice": outcome.root_device,
        "rootInode": outcome.root_inode,
    }))
    .map_err(|_| "prestart receipt serialization failed".to_string())
}

pub fn refusal_json(reason: PrestartRefusal) -> String {
    format!(
        "{{\"version\":1,\"status\":\"REFUSED\",\"reason\":\"{}\"}}",
        reason.code()
    )
}
