//! Host custody layout, anchored dirfd intake, sealed off-tree store and
//! bounded v1 journal for Item 14 (design §2.1).
//!
//! One-shot mode (`custody <verb>`): every path is derived from trusted
//! daemon-host roots (environment, validated canonical absolute) plus
//! validated canonical UUIDv4 IDs and a lowercase SHA-256. No request or
//! receipt carries a filesystem path. Every lookup below the roots uses
//! `openat2` with BENEATH | NO_SYMLINKS | NO_MAGICLINKS | NO_XDEV through
//! `crate::paths`; there is no realpath or reopen-by-string fallback. The one
//! exception is the exact approved intake leaf `<inbox-root>/<releaseId>.jar`,
//! which the operator binds read-only as a single file (design §2.1) and is
//! therefore a mount point: only its final component may cross that mount
//! (`open_beneath_with(..., allow_final_mount = true)`; the parent stays
//! `open_beneath` with NO_XDEV and the final `openat` keeps O_NOFOLLOW). A
//! directory bind is never allowed.
//!
//! Layout (design §2.1):
//! - intake inbox leaf: `<inbox-root>/<releaseId>.jar` (operator file)
//! - staging slot: `<state-root>/<serverId>/.minepanel-tmp/<opId>/package.jar`
//! - sealed store: `<state-root>/<serverId>/packages/<packageId>/<sha256>.jar`
//! - journal: `<state-root>/<serverId>/ops/<opId>/journal.json`

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{CStr, CString};
use std::fmt::Write as _;
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::paths::{
    open_beneath, open_beneath_with, rename_exchange, rename_no_replace, rename_replace, PathError,
    RelativePath,
};
use crate::protocol::is_canonical_uuid_v4;

pub const POLICY: &str = "extensions-custody-v1";
pub const MAX_JAR_BYTES: u64 = 32 * 1024 * 1024;
pub const MAX_JOURNAL_BYTES: usize = 4096;
pub const CHUNK_BYTES: usize = 64 * 1024;
pub const DEFAULT_DEADLINE_SECONDS: u64 = 25;
pub const MAX_DEADLINE_SECONDS: u64 = 90;
pub const INBOX_ROOT_DEFAULT: &str = "/inbox";
pub const STATE_ROOT_DEFAULT: &str = "/state";
pub const LIVE_ROOT_DEFAULT: &str = "/loader";
pub const MAX_LIVE_ENTRIES: usize = 256;
pub const MAX_EXPECTED_LIVE: usize = 24;
pub const LIVE_FILE_MODE: u32 = 0o400;
pub const SCRATCH_NAME: &str = ".minepanel-tmp";

const MAX_COMPONENT_BYTES: usize = 255;
const S_IFMT: u32 = 0o170_000;
const S_IFREG: u32 = 0o100_000;
const S_IFDIR: u32 = 0o040_000;

/// Durable operation phase order shared with the backend journal contract.
pub const PHASES: [&str; 8] = [
    "ADMITTED",
    "STAGED",
    "PUBLISH_INTENT",
    "RUNNING",
    "SUCCEEDED",
    "FAILED",
    "AMBIGUOUS",
    "RESOLVED",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CustodyVerb {
    Intake,
    Verify,
    Journal,
    Publish,
}

impl CustodyVerb {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "intake" => Some(Self::Intake),
            "verify" => Some(Self::Verify),
            "journal" => Some(Self::Journal),
            "publish" => Some(Self::Publish),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Intake => "intake",
            Self::Verify => "verify",
            Self::Journal => "journal",
            Self::Publish => "publish",
        }
    }
}

/// Typed operation action for the publish entry point (design §3 table).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublishAction {
    Install,
    Update,
    Enable,
    Disable,
    Remove,
    Rollback,
}

impl PublishAction {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "install" => Some(Self::Install),
            "update" => Some(Self::Update),
            "enable" => Some(Self::Enable),
            "disable" => Some(Self::Disable),
            "remove" => Some(Self::Remove),
            "rollback" => Some(Self::Rollback),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Install => "install",
            Self::Update => "update",
            Self::Enable => "enable",
            Self::Disable => "disable",
            Self::Remove => "remove",
            Self::Rollback => "rollback",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CustodyRefusal {
    InvalidRequest,
    ConfinementUnavailable,
    DeadlineExceeded,
    InboxUnavailable,
    InboxUnsafe,
    InboxSizeMismatch,
    InboxHashMismatch,
    InboxChanged,
    StateRootUnavailable,
    StateRootUnsafe,
    StateDirUnsafe,
    StateDirCreate,
    StageExists,
    StageWrite,
    StoreExists,
    StoreUnavailable,
    StoreUnsafe,
    StoreMissing,
    StoreSizeMismatch,
    StoreHashMismatch,
    StoreChanged,
    PublishFailed,
    JournalTooLarge,
    JournalMalformed,
    JournalSchema,
    JournalSeal,
    JournalIdentityMismatch,
    JournalPhaseRegression,
    JournalIntentRequired,
    JournalWrite,
    LiveRootUnavailable,
    LiveRootUnsafe,
    LiveRootMismatch,
    TargetNotStopped,
    LiveEntryCap,
    ScratchPresent,
    LiveLeafUnexpected,
    LiveLeafMissing,
    LiveLeafUnsafe,
    LiveHashMismatch,
    LiveChanged,
}

impl CustodyRefusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidRequest => "INVALID_REQUEST",
            Self::ConfinementUnavailable => "CONFINEMENT_UNAVAILABLE",
            Self::DeadlineExceeded => "DEADLINE_EXCEEDED",
            Self::InboxUnavailable => "INBOX_UNAVAILABLE",
            Self::InboxUnsafe => "INBOX_UNSAFE",
            Self::InboxSizeMismatch => "INBOX_SIZE_MISMATCH",
            Self::InboxHashMismatch => "INBOX_HASH_MISMATCH",
            Self::InboxChanged => "INBOX_CHANGED",
            Self::StateRootUnavailable => "STATE_ROOT_UNAVAILABLE",
            Self::StateRootUnsafe => "STATE_ROOT_UNSAFE",
            Self::StateDirUnsafe => "STATE_DIR_UNSAFE",
            Self::StateDirCreate => "STATE_DIR_CREATE",
            Self::StageExists => "STAGE_EXISTS",
            Self::StageWrite => "STAGE_WRITE",
            Self::StoreExists => "STORE_EXISTS",
            Self::StoreUnavailable => "STORE_UNAVAILABLE",
            Self::StoreUnsafe => "STORE_UNSAFE",
            Self::StoreMissing => "STORE_MISSING",
            Self::StoreSizeMismatch => "STORE_SIZE_MISMATCH",
            Self::StoreHashMismatch => "STORE_HASH_MISMATCH",
            Self::StoreChanged => "STORE_CHANGED",
            Self::PublishFailed => "PUBLISH_FAILED",
            Self::JournalTooLarge => "JOURNAL_TOO_LARGE",
            Self::JournalMalformed => "JOURNAL_MALFORMED",
            Self::JournalSchema => "JOURNAL_SCHEMA",
            Self::JournalSeal => "JOURNAL_SEAL",
            Self::JournalIdentityMismatch => "JOURNAL_IDENTITY_MISMATCH",
            Self::JournalPhaseRegression => "JOURNAL_PHASE_REGRESSION",
            Self::JournalIntentRequired => "JOURNAL_INTENT_REQUIRED",
            Self::JournalWrite => "JOURNAL_WRITE",
            Self::LiveRootUnavailable => "LIVE_ROOT_UNAVAILABLE",
            Self::LiveRootUnsafe => "LIVE_ROOT_UNSAFE",
            Self::LiveRootMismatch => "LIVE_ROOT_MISMATCH",
            Self::TargetNotStopped => "TARGET_NOT_STOPPED",
            Self::LiveEntryCap => "LIVE_ENTRY_CAP",
            Self::ScratchPresent => "SCRATCH_PRESENT",
            Self::LiveLeafUnexpected => "LIVE_LEAF_UNEXPECTED",
            Self::LiveLeafMissing => "LIVE_LEAF_MISSING",
            Self::LiveLeafUnsafe => "LIVE_LEAF_UNSAFE",
            Self::LiveHashMismatch => "LIVE_HASH_MISMATCH",
            Self::LiveChanged => "LIVE_CHANGED",
        }
    }
}

/// Expected or actual loader orientation recorded in the journal. The live
/// leaf name is always `mp-<package-uuid>.jar` (design §3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustodyFingerprint {
    pub leaf: String,
    pub inode: String,
    pub device: String,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustodyRequest {
    pub verb: CustodyVerb,
    pub policy: String,
    pub server_id: String,
    pub enrollment_id: String,
    pub operation_id: String,
    pub package_id: String,
    pub release_id: String,
    pub sha256: String,
    pub bytes: u64,
    pub phase: String,
    pub expected: Option<CustodyFingerprint>,
    pub actual: Option<CustodyFingerprint>,
    pub inbox_root: PathBuf,
    pub state_root: PathBuf,
    pub deadline_seconds: u64,
    pub action: Option<PublishAction>,
    pub target_enabled: Option<bool>,
    pub previous: Option<CustodyFingerprint>,
    pub expected_live: Vec<ExpectedLiveLeaf>,
    pub live_root: PathBuf,
    pub live_device: String,
    pub live_inode: String,
    pub target_state: String,
}

/// One expected sibling leaf of the complete anchored live pre-state supplied
/// by the trusted backend for `publish` (P1-06).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedLiveLeaf {
    pub leaf: String,
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustodyOutcome {
    pub verb: CustodyVerb,
    pub sha256: String,
    pub bytes: u64,
    pub inode: String,
    pub device: String,
    pub store: &'static str,
    pub journal: Option<&'static str>,
    pub phase: Option<String>,
    pub entries: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileIdentity {
    dev: u64,
    ino: u64,
    len: u64,
    mtime: i64,
    mtime_nsec: i64,
    ctime: i64,
    ctime_nsec: i64,
    mode: u32,
    nlink: u64,
    uid: u32,
}

fn same_identity(a: &FileIdentity, b: &FileIdentity) -> bool {
    a.dev == b.dev
        && a.ino == b.ino
        && a.len == b.len
        && a.mtime == b.mtime
        && a.mtime_nsec == b.mtime_nsec
        && a.ctime == b.ctime
        && a.ctime_nsec == b.ctime_nsec
        && a.mode == b.mode
        && a.nlink == b.nlink
        && a.uid == b.uid
}

fn identity_of(fd: BorrowedFd<'_>) -> Result<FileIdentity, CustodyRefusal> {
    let mut stat = unsafe { std::mem::zeroed::<libc::stat>() };
    // SAFETY: fstat writes into the zeroed, correctly sized stat for the valid
    // borrowed descriptor.
    let result = unsafe { libc::fstat(fd.as_raw_fd(), &mut stat) };
    if result != 0 {
        return Err(CustodyRefusal::StageWrite);
    }
    // nlink_t differs by architecture (u64 on x86_64, u32 on aarch64): the
    // widening cast is required on aarch64 and redundant on x86_64.
    #[allow(clippy::unnecessary_cast)]
    let nlink: u64 = stat.st_nlink as u64;
    Ok(FileIdentity {
        dev: stat.st_dev,
        ino: stat.st_ino,
        len: stat.st_size.max(0) as u64,
        mtime: stat.st_mtime,
        mtime_nsec: stat.st_mtime_nsec,
        ctime: stat.st_ctime,
        ctime_nsec: stat.st_ctime_nsec,
        mode: stat.st_mode,
        nlink,
        uid: stat.st_uid,
    })
}

fn euid() -> u32 {
    // SAFETY: geteuid takes no arguments and has no side effects.
    unsafe { libc::geteuid() }
}

fn is_regular(mode: u32) -> bool {
    mode & S_IFMT == S_IFREG
}

fn is_directory(mode: u32) -> bool {
    mode & S_IFMT == S_IFDIR
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut hex = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_decimal(value: &str) -> bool {
    !value.is_empty() && value.len() <= 20 && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn is_phase(value: &str) -> bool {
    PHASES.contains(&value)
}

fn phase_index(value: &str) -> Option<usize> {
    PHASES.iter().position(|candidate| *candidate == value)
}

fn is_terminal_phase(value: &str) -> bool {
    matches!(value, "SUCCEEDED" | "FAILED" | "AMBIGUOUS" | "RESOLVED")
}

fn is_live_leaf(value: &str) -> bool {
    match value
        .strip_prefix("mp-")
        .and_then(|rest| rest.strip_suffix(".jar"))
    {
        Some(uuid) => is_canonical_uuid_v4(uuid),
        None => false,
    }
}

fn parse_root(raw: Option<String>, default: &str) -> Result<PathBuf, String> {
    let value = match raw {
        Some(text) if !text.is_empty() => text,
        _ => default.to_string(),
    };
    if !value.starts_with('/') || value == "/" || value.ends_with('/') {
        return Err(format!("{value} is not a canonical absolute root"));
    }
    if value.len() > 4096 {
        return Err("root path is too long".to_string());
    }
    for component in value.split('/').skip(1) {
        if component.is_empty()
            || component == "."
            || component == ".."
            || component.len() > MAX_COMPONENT_BYTES
        {
            return Err(format!("{value} is not a canonical absolute root"));
        }
    }
    Ok(PathBuf::from(value))
}

fn parse_optional_fingerprint(
    env: &dyn Fn(&str) -> Option<String>,
    prefix: &str,
) -> Result<Option<CustodyFingerprint>, String> {
    let leaf = env(&format!("{prefix}_LEAF")).unwrap_or_default();
    if leaf.is_empty() {
        for suffix in ["LEAF", "INODE", "DEVICE", "BYTES", "SHA256"] {
            let value = env(&format!("{prefix}_{suffix}")).unwrap_or_default();
            if !value.is_empty() {
                return Err(format!("{prefix} orientation is incomplete"));
            }
        }
        return Ok(None);
    }
    if !is_live_leaf(&leaf) {
        return Err(format!("{prefix}_LEAF is invalid"));
    }
    let inode = env(&format!("{prefix}_INODE")).unwrap_or_default();
    let device = env(&format!("{prefix}_DEVICE")).unwrap_or_default();
    let bytes_raw = env(&format!("{prefix}_BYTES")).unwrap_or_default();
    let sha256 = env(&format!("{prefix}_SHA256")).unwrap_or_default();
    if !is_decimal(&inode) || !is_decimal(&device) {
        return Err(format!("{prefix} inode/device is invalid"));
    }
    if bytes_raw.is_empty()
        || (bytes_raw != "0" && bytes_raw.starts_with('0'))
        || !bytes_raw.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(format!("{prefix}_BYTES is invalid"));
    }
    let bytes = bytes_raw
        .parse::<u64>()
        .map_err(|_| format!("{prefix}_BYTES is invalid"))?;
    if bytes == 0 || bytes > MAX_JAR_BYTES {
        return Err(format!("{prefix}_BYTES is invalid"));
    }
    if !is_sha256(&sha256) {
        return Err(format!("{prefix}_SHA256 is invalid"));
    }
    Ok(Some(CustodyFingerprint {
        leaf,
        inode,
        device,
        bytes,
        sha256,
    }))
}

fn required_env(env: &dyn Fn(&str) -> Option<String>, name: &str) -> Result<String, String> {
    match env(name) {
        Some(value) if !value.is_empty() => Ok(value),
        _ => Err(format!("{name} is required")),
    }
}

/// Parses the typed custody request from the container environment. Every
/// field is required and exactly validated; any error is a static message
/// (exit code 2) and no receipt is printed.
pub fn parse_request(
    verb: &str,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<CustodyRequest, String> {
    let verb =
        CustodyVerb::parse(verb).ok_or_else(|| "custody verb is not allowlisted".to_string())?;
    let policy = required_env(env, "FS_CUSTODY_POLICY")?;
    if policy != POLICY {
        return Err("FS_CUSTODY_POLICY is invalid".to_string());
    }
    let read_uuid = |name: &str| -> Result<String, String> {
        let value = required_env(env, name)?;
        if !is_canonical_uuid_v4(&value) {
            return Err(format!("{name} is invalid"));
        }
        Ok(value)
    };
    let server_id = read_uuid("FS_CUSTODY_SERVER_ID")?;
    let enrollment_id = read_uuid("FS_CUSTODY_ENROLLMENT_ID")?;
    let operation_id = read_uuid("FS_CUSTODY_OPERATION_ID")?;
    let package_id = read_uuid("FS_CUSTODY_PACKAGE_ID")?;
    let release_id = read_uuid("FS_CUSTODY_RELEASE_ID")?;
    let sha256 = required_env(env, "FS_CUSTODY_SHA256")?;
    if !is_sha256(&sha256) {
        return Err("FS_CUSTODY_SHA256 is invalid".to_string());
    }
    let bytes_raw = required_env(env, "FS_CUSTODY_BYTES")?;
    if bytes_raw.is_empty()
        || (bytes_raw != "0" && bytes_raw.starts_with('0'))
        || !bytes_raw.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err("FS_CUSTODY_BYTES is invalid".to_string());
    }
    let bytes = bytes_raw
        .parse::<u64>()
        .map_err(|_| "FS_CUSTODY_BYTES is invalid".to_string())?;
    if bytes == 0 || bytes > MAX_JAR_BYTES {
        return Err("FS_CUSTODY_BYTES is invalid".to_string());
    }
    let phase = required_env(env, "FS_CUSTODY_PHASE")?;
    if !is_phase(&phase) {
        return Err("FS_CUSTODY_PHASE is invalid".to_string());
    }
    let expected = parse_optional_fingerprint(env, "FS_CUSTODY_EXPECTED")?;
    let actual = parse_optional_fingerprint(env, "FS_CUSTODY_ACTUAL")?;
    let inbox_root = parse_root(env("FS_CUSTODY_INBOX_ROOT"), INBOX_ROOT_DEFAULT)?;
    let state_root = parse_root(env("FS_CUSTODY_STATE_ROOT"), STATE_ROOT_DEFAULT)?;
    let deadline_seconds = env("FS_CUSTODY_DEADLINE_SECONDS")
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0 && *value <= MAX_DEADLINE_SECONDS)
        .unwrap_or(DEFAULT_DEADLINE_SECONDS);
    let live_root = parse_root(env("FS_CUSTODY_LIVE_ROOT"), LIVE_ROOT_DEFAULT)?;
    let (action, target_enabled, previous, expected_live, live_device, live_inode, target_state) =
        if verb == CustodyVerb::Publish {
            let action_raw = required_env(env, "FS_CUSTODY_ACTION")?;
            let action = PublishAction::parse(&action_raw)
                .ok_or_else(|| "FS_CUSTODY_ACTION is invalid".to_string())?;
            let target_enabled = match required_env(env, "FS_CUSTODY_TARGET_ENABLED")?.as_str() {
                "true" => true,
                "false" => false,
                _ => return Err("FS_CUSTODY_TARGET_ENABLED is invalid".to_string()),
            };
            let target_state = required_env(env, "FS_CUSTODY_TARGET_STATE")?;
            if target_state != "stopped" {
                return Err("FS_CUSTODY_TARGET_STATE is invalid".to_string());
            }
            if phase != "RUNNING" && phase != "SUCCEEDED" {
                return Err("FS_CUSTODY_PHASE is invalid for publish".to_string());
            }
            let live_device = required_env(env, "FS_CUSTODY_LIVE_DEVICE")?;
            let live_inode = required_env(env, "FS_CUSTODY_LIVE_INODE")?;
            if !is_decimal(&live_device) || !is_decimal(&live_inode) {
                return Err("FS_CUSTODY_LIVE_DEVICE/INODE is invalid".to_string());
            }
            let previous = parse_previous_fingerprint(env, &package_id)?;
            let expected_live = parse_expected_live(env, &package_id)?;
            (
                Some(action),
                Some(target_enabled),
                previous,
                expected_live,
                live_device,
                live_inode,
                target_state,
            )
        } else {
            (
                None,
                None,
                None,
                Vec::new(),
                String::new(),
                String::new(),
                String::new(),
            )
        };
    Ok(CustodyRequest {
        verb,
        policy,
        server_id,
        enrollment_id,
        operation_id,
        package_id,
        release_id,
        sha256,
        bytes,
        phase,
        expected,
        actual,
        inbox_root,
        state_root,
        deadline_seconds,
        action,
        target_enabled,
        previous,
        expected_live,
        live_root,
        live_device,
        live_inode,
        target_state,
    })
}

/// Parses the complete expected sibling live leaves supplied by the trusted
/// backend for `publish` (`leaf:sha256:bytes` comma-separated, may be empty).
/// The target leaf must not appear; duplicates, non-live names or malformed
/// values are invalid requests. Missing env is an invalid request: the
/// helper never verifies only the target leaf pre-effect.
fn parse_expected_live(
    env: &dyn Fn(&str) -> Option<String>,
    package_id: &str,
) -> Result<Vec<ExpectedLiveLeaf>, String> {
    let raw = env("FS_CUSTODY_EXPECTED_LIVE")
        .ok_or_else(|| "FS_CUSTODY_EXPECTED_LIVE is required".to_string())?;
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    let target_leaf = format!("mp-{package_id}.jar");
    let mut entries = Vec::new();
    let mut seen = BTreeSet::new();
    for part in raw.split(',') {
        if entries.len() >= MAX_EXPECTED_LIVE {
            return Err("FS_CUSTODY_EXPECTED_LIVE is too large".to_string());
        }
        let mut fields = part.split(':');
        let leaf = fields.next().unwrap_or_default();
        let sha256 = fields.next().unwrap_or_default();
        let bytes_raw = fields.next().unwrap_or_default();
        if fields.next().is_some() {
            return Err("FS_CUSTODY_EXPECTED_LIVE entry is invalid".to_string());
        }
        if !is_live_leaf(leaf) || leaf == target_leaf {
            return Err("FS_CUSTODY_EXPECTED_LIVE leaf is invalid".to_string());
        }
        if !seen.insert(leaf.to_string()) {
            return Err("FS_CUSTODY_EXPECTED_LIVE leaf is duplicated".to_string());
        }
        if !is_sha256(sha256) {
            return Err("FS_CUSTODY_EXPECTED_LIVE sha256 is invalid".to_string());
        }
        if bytes_raw.is_empty()
            || (bytes_raw != "0" && bytes_raw.starts_with('0'))
            || !bytes_raw.bytes().all(|byte| byte.is_ascii_digit())
        {
            return Err("FS_CUSTODY_EXPECTED_LIVE bytes is invalid".to_string());
        }
        let bytes = bytes_raw
            .parse::<u64>()
            .map_err(|_| "FS_CUSTODY_EXPECTED_LIVE bytes is invalid".to_string())?;
        if bytes == 0 || bytes > MAX_JAR_BYTES {
            return Err("FS_CUSTODY_EXPECTED_LIVE bytes is invalid".to_string());
        }
        entries.push(ExpectedLiveLeaf {
            leaf: leaf.to_string(),
            sha256: sha256.to_string(),
            bytes,
        });
    }
    Ok(entries)
}

/// Parses the expected live orientation supplied by the trusted backend for
/// `publish`: the leaf must be the fixed live name of this package; inode and
/// device may be omitted (`0`) because the backend has no host inode evidence.
fn parse_previous_fingerprint(
    env: &dyn Fn(&str) -> Option<String>,
    package_id: &str,
) -> Result<Option<CustodyFingerprint>, String> {
    let prefix = "FS_CUSTODY_PREVIOUS";
    let leaf = env(&format!("{prefix}_LEAF")).unwrap_or_default();
    let sha256 = env(&format!("{prefix}_SHA256")).unwrap_or_default();
    let bytes_raw = env(&format!("{prefix}_BYTES")).unwrap_or_default();
    let inode = env(&format!("{prefix}_INODE")).unwrap_or_default();
    let device = env(&format!("{prefix}_DEVICE")).unwrap_or_default();
    if leaf.is_empty() && sha256.is_empty() && bytes_raw.is_empty() {
        if !inode.is_empty() || !device.is_empty() {
            return Err(format!("{prefix} orientation is incomplete"));
        }
        return Ok(None);
    }
    if leaf != format!("mp-{package_id}.jar") {
        return Err(format!("{prefix}_LEAF is invalid"));
    }
    if !is_sha256(&sha256) {
        return Err(format!("{prefix}_SHA256 is invalid"));
    }
    if bytes_raw.is_empty()
        || (bytes_raw != "0" && bytes_raw.starts_with('0'))
        || !bytes_raw.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(format!("{prefix}_BYTES is invalid"));
    }
    let bytes = bytes_raw
        .parse::<u64>()
        .map_err(|_| format!("{prefix}_BYTES is invalid"))?;
    if bytes == 0 || bytes > MAX_JAR_BYTES {
        return Err(format!("{prefix}_BYTES is invalid"));
    }
    let inode = if inode.is_empty() {
        "0".to_string()
    } else {
        inode
    };
    let device = if device.is_empty() {
        "0".to_string()
    } else {
        device
    };
    if !is_decimal(&inode) || !is_decimal(&device) {
        return Err(format!("{prefix} inode/device is invalid"));
    }
    Ok(Some(CustodyFingerprint {
        leaf,
        inode,
        device,
        bytes,
        sha256,
    }))
}

fn relative(parts: &[&str]) -> Result<RelativePath, CustodyRefusal> {
    RelativePath::parse(&parts.join("/")).map_err(|_| CustodyRefusal::StateDirUnsafe)
}

fn map_open(error: PathError, missing: CustodyRefusal, unsafe_: CustodyRefusal) -> CustodyRefusal {
    match error {
        PathError::Unsupported => CustodyRefusal::ConfinementUnavailable,
        PathError::Io(std::io::ErrorKind::NotFound) => missing,
        _ => unsafe_,
    }
}

fn open_root(
    path: &Path,
    missing: CustodyRefusal,
    unsafe_: CustodyRefusal,
) -> Result<File, CustodyRefusal> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| missing)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(unsafe_);
    }
    let file = File::open(path).map_err(|_| missing)?;
    let identity = identity_of(file.as_fd()).map_err(|_| missing)?;
    if !is_directory(identity.mode) {
        return Err(unsafe_);
    }
    Ok(file)
}

fn validate_private_dir(fd: BorrowedFd<'_>) -> Result<(), CustodyRefusal> {
    let identity = identity_of(fd).map_err(|_| CustodyRefusal::StateDirUnsafe)?;
    if !is_directory(identity.mode) || identity.uid != euid() || identity.mode & 0o7777 != 0o700 {
        return Err(CustodyRefusal::StateDirUnsafe);
    }
    Ok(())
}

/// Ensures every component of `relative` exists as a real directory beneath
/// `root` (one `mkdirat` per missing component under its confined parent fd)
/// with exact mode `0700` owned by the effective uid. Existing entries are
/// re-verified through `open_beneath`; symlinks and foreign modes refuse.
fn ensure_private_dir(root: &File, relative_path: &RelativePath) -> Result<(), CustodyRefusal> {
    let joined = relative_path.joined();
    let mut current = String::new();
    let mut parent_fd: Option<OwnedFd> = None;
    for part in joined.split('/') {
        if !current.is_empty() {
            current.push('/');
        }
        current.push_str(part);
        let rel = RelativePath::parse(&current).map_err(|_| CustodyRefusal::StateDirUnsafe)?;
        match open_beneath(root.as_fd(), &rel, libc::O_RDONLY | libc::O_DIRECTORY, 0) {
            Ok(fd) => {
                validate_private_dir(fd.as_fd())?;
                parent_fd = Some(fd);
            }
            Err(PathError::Io(std::io::ErrorKind::NotFound)) => {
                let name = CString::new(part).map_err(|_| CustodyRefusal::StateDirUnsafe)?;
                let base = parent_fd
                    .as_ref()
                    .map_or_else(|| root.as_raw_fd(), |fd| fd.as_raw_fd());
                // SAFETY: mkdirat receives a confined parent dirfd and a single
                // NUL-terminated component; it never follows a final symlink.
                let result = unsafe { libc::mkdirat(base, name.as_ptr(), 0o700) };
                if result != 0 {
                    let error = std::io::Error::last_os_error();
                    if error.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(match error.raw_os_error() {
                            Some(libc::EXDEV) | Some(libc::ELOOP) => CustodyRefusal::StateDirUnsafe,
                            _ => CustodyRefusal::StateDirCreate,
                        });
                    }
                }
                let fd = open_beneath(root.as_fd(), &rel, libc::O_RDONLY | libc::O_DIRECTORY, 0)
                    .map_err(|error| {
                        map_open(
                            error,
                            CustodyRefusal::StateDirCreate,
                            CustodyRefusal::StateDirUnsafe,
                        )
                    })?;
                validate_private_dir(fd.as_fd())?;
                parent_fd = Some(fd);
            }
            Err(error) => {
                return Err(map_open(
                    error,
                    CustodyRefusal::StateDirCreate,
                    CustodyRefusal::StateDirUnsafe,
                ));
            }
        }
    }
    Ok(())
}

fn fsync_dir(root: &File, relative_path: &RelativePath) -> Result<(), CustodyRefusal> {
    let fd = open_beneath(
        root.as_fd(),
        relative_path,
        libc::O_RDONLY | libc::O_DIRECTORY,
        0,
    )
    .map_err(|_| CustodyRefusal::StageWrite)?;
    File::from(fd)
        .sync_all()
        .map_err(|_| CustodyRefusal::StageWrite)
}

fn unlink_beneath(root: &File, relative_path: &RelativePath) -> Result<(), PathError> {
    let joined = relative_path.joined();
    let (parent, name) = match joined.rsplit_once('/') {
        Some((parent, name)) => (Some(parent), name),
        None => (None, joined.as_str()),
    };
    let parent_fd = match parent {
        Some(parent) => Some(open_beneath(
            root.as_fd(),
            &RelativePath::parse(parent).map_err(|_| PathError::Empty)?,
            libc::O_RDONLY | libc::O_DIRECTORY,
            0,
        )?),
        None => None,
    };
    let c_name = CString::new(name).map_err(|_| PathError::Nul)?;
    let base = parent_fd
        .as_ref()
        .map_or_else(|| root.as_raw_fd(), |fd| fd.as_raw_fd());
    // SAFETY: unlinkat receives a confined parent dirfd and a single
    // NUL-terminated component, never a path string.
    let result = unsafe { libc::unlinkat(base, c_name.as_ptr(), 0) };
    if result != 0 {
        let error = std::io::Error::last_os_error();
        return Err(match error.raw_os_error() {
            Some(libc::ENOSYS) | Some(libc::EINVAL) => PathError::Unsupported,
            Some(libc::EDQUOT) => PathError::QuotaExceeded,
            _ => PathError::Io(error.kind()),
        });
    }
    Ok(())
}

fn fchmod(file: &File, mode: u32) -> Result<(), CustodyRefusal> {
    // SAFETY: fchmod changes permissions on the owned regular file descriptor.
    let result = unsafe { libc::fchmod(file.as_raw_fd(), mode as libc::mode_t) };
    if result != 0 {
        return Err(CustodyRefusal::StageWrite);
    }
    Ok(())
}

fn validate_inbox_source(
    identity: &FileIdentity,
    expected_bytes: u64,
) -> Result<(), CustodyRefusal> {
    if !is_regular(identity.mode) || identity.nlink != 1 || identity.mode & 0o022 != 0 {
        return Err(CustodyRefusal::InboxUnsafe);
    }
    if identity.len != expected_bytes {
        return Err(CustodyRefusal::InboxSizeMismatch);
    }
    Ok(())
}

fn hash_stream(
    file: &mut File,
    expected_bytes: u64,
    deadline: Instant,
    size_error: CustodyRefusal,
    read_error: CustodyRefusal,
) -> Result<(u64, String), CustodyRefusal> {
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; CHUNK_BYTES];
    let mut total: u64 = 0;
    loop {
        if Instant::now() > deadline {
            return Err(CustodyRefusal::DeadlineExceeded);
        }
        let read = file.read(&mut buffer).map_err(|_| read_error)?;
        if read == 0 {
            break;
        }
        total += read as u64;
        if total > expected_bytes {
            return Err(size_error);
        }
        hasher.update(&buffer[..read]);
    }
    Ok((total, hex_encode(&hasher.finalize()[..])))
}

fn store_path_for(
    server_id: &str,
    package_id: &str,
    sha256: &str,
) -> Result<RelativePath, CustodyRefusal> {
    relative(&[server_id, "packages", package_id, &format!("{sha256}.jar")])
}

fn store_path(request: &CustodyRequest) -> Result<RelativePath, CustodyRefusal> {
    store_path_for(&request.server_id, &request.package_id, &request.sha256)
}

/// Verifies a sealed off-tree store leaf: regular, one link, exact `0400`
/// owned by the helper uid, exact length and SHA-256, stable before/after
/// identity. Never falls back to the inbox or another path.
fn verify_store_copy(
    state_root: &File,
    server_id: &str,
    package_id: &str,
    sha256: &str,
    bytes: u64,
    deadline: Instant,
) -> Result<(String, String), CustodyRefusal> {
    let path = store_path_for(server_id, package_id, sha256)?;
    let fd = open_beneath(state_root.as_fd(), &path, libc::O_RDONLY, 0).map_err(|error| {
        map_open(
            error,
            CustodyRefusal::StoreMissing,
            CustodyRefusal::StoreUnsafe,
        )
    })?;
    let mut file = File::from(fd);
    let before = identity_of(file.as_fd()).map_err(|_| CustodyRefusal::StoreUnavailable)?;
    if !is_regular(before.mode)
        || before.nlink != 1
        || before.mode & 0o7777 != 0o400
        || before.uid != euid()
    {
        return Err(CustodyRefusal::StoreUnsafe);
    }
    if before.len != bytes {
        return Err(CustodyRefusal::StoreSizeMismatch);
    }
    let (total, digest) = hash_stream(
        &mut file,
        bytes,
        deadline,
        CustodyRefusal::StoreSizeMismatch,
        CustodyRefusal::StoreUnavailable,
    )?;
    if total != bytes {
        return Err(CustodyRefusal::StoreSizeMismatch);
    }
    if digest != sha256 {
        return Err(CustodyRefusal::StoreHashMismatch);
    }
    let after = identity_of(file.as_fd()).map_err(|_| CustodyRefusal::StoreUnavailable)?;
    if !same_identity(&before, &after) {
        return Err(CustodyRefusal::StoreChanged);
    }
    Ok((after.ino.to_string(), after.dev.to_string()))
}

fn verify_store_leaf(
    state_root: &File,
    request: &CustodyRequest,
    deadline: Instant,
) -> Result<(String, String), CustodyRefusal> {
    verify_store_copy(
        state_root,
        &request.server_id,
        &request.package_id,
        &request.sha256,
        request.bytes,
        deadline,
    )
}

struct JournalFields {
    server_id: String,
    enrollment_id: String,
    operation_id: String,
    phase: String,
    expected: Option<CustodyFingerprint>,
    actual: Option<CustodyFingerprint>,
    sealed: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawFingerprint {
    leaf: String,
    inode: String,
    device: String,
    bytes: u64,
    sha256: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawOrientation {
    expected: Option<RawFingerprint>,
    actual: Option<RawFingerprint>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawJournal {
    version: u8,
    #[serde(rename = "serverId")]
    server_id: String,
    #[serde(rename = "enrollmentId")]
    enrollment_id: String,
    #[serde(rename = "operationId")]
    operation_id: String,
    phase: String,
    orientation: RawOrientation,
    sealed: bool,
    seal: String,
}

fn fingerprint_json(fingerprint: &CustodyFingerprint) -> String {
    format!(
        "{{\"leaf\":\"{}\",\"inode\":\"{}\",\"device\":\"{}\",\"bytes\":{},\"sha256\":\"{}\"}}",
        fingerprint.leaf,
        fingerprint.inode,
        fingerprint.device,
        fingerprint.bytes,
        fingerprint.sha256
    )
}

fn orientation_field(fingerprint: &Option<CustodyFingerprint>) -> String {
    match fingerprint {
        Some(value) => fingerprint_json(value),
        None => "null".to_string(),
    }
}

/// Seal payload identical to the backend `journalSeal` helper:
/// `JSON.stringify([1, serverId, enrollmentId, operationId, phase, expected, actual, sealed])`.
fn journal_seal(fields: &JournalFields) -> String {
    let payload = format!(
        "[1,\"{}\",\"{}\",\"{}\",\"{}\",{},{},{}]",
        fields.server_id,
        fields.enrollment_id,
        fields.operation_id,
        fields.phase,
        orientation_field(&fields.expected),
        orientation_field(&fields.actual),
        if fields.sealed { "true" } else { "false" }
    );
    hex_encode(&Sha256::digest(payload.as_bytes())[..])
}

fn render_journal_with_seal(fields: &JournalFields, seal: &str) -> String {
    format!(
        "{{\"version\":1,\"serverId\":\"{}\",\"enrollmentId\":\"{}\",\"operationId\":\"{}\",\"phase\":\"{}\",\"orientation\":{{\"expected\":{},\"actual\":{}}},\"sealed\":{},\"seal\":\"{}\"}}",
        fields.server_id,
        fields.enrollment_id,
        fields.operation_id,
        fields.phase,
        orientation_field(&fields.expected),
        orientation_field(&fields.actual),
        if fields.sealed { "true" } else { "false" },
        seal
    )
}

fn render_journal(fields: &JournalFields) -> String {
    let seal = journal_seal(fields);
    render_journal_with_seal(fields, &seal)
}

fn validate_fingerprint(raw: RawFingerprint) -> Result<CustodyFingerprint, CustodyRefusal> {
    if !is_live_leaf(&raw.leaf)
        || !is_decimal(&raw.inode)
        || !is_decimal(&raw.device)
        || raw.bytes == 0
        || raw.bytes > MAX_JAR_BYTES
        || !is_sha256(&raw.sha256)
    {
        return Err(CustodyRefusal::JournalSchema);
    }
    Ok(CustodyFingerprint {
        leaf: raw.leaf,
        inode: raw.inode,
        device: raw.device,
        bytes: raw.bytes,
        sha256: raw.sha256,
    })
}

fn parse_journal_text(text: &str) -> Result<JournalFields, CustodyRefusal> {
    if text.len() > MAX_JOURNAL_BYTES {
        return Err(CustodyRefusal::JournalTooLarge);
    }
    let raw: RawJournal =
        serde_json::from_str(text).map_err(|_| CustodyRefusal::JournalMalformed)?;
    if raw.version != 1
        || !is_canonical_uuid_v4(&raw.server_id)
        || !is_canonical_uuid_v4(&raw.enrollment_id)
        || !is_canonical_uuid_v4(&raw.operation_id)
        || !is_phase(&raw.phase)
        || !is_sha256(&raw.seal)
    {
        return Err(CustodyRefusal::JournalSchema);
    }
    let expected = match raw.orientation.expected {
        Some(value) => Some(validate_fingerprint(value)?),
        None => None,
    };
    let actual = match raw.orientation.actual {
        Some(value) => Some(validate_fingerprint(value)?),
        None => None,
    };
    let fields = JournalFields {
        server_id: raw.server_id,
        enrollment_id: raw.enrollment_id,
        operation_id: raw.operation_id,
        phase: raw.phase,
        expected,
        actual,
        sealed: raw.sealed,
    };
    if render_journal_with_seal(&fields, &raw.seal) != text {
        return Err(CustodyRefusal::JournalMalformed);
    }
    if journal_seal(&fields) != raw.seal {
        return Err(CustodyRefusal::JournalSeal);
    }
    Ok(fields)
}

fn journal_path(request: &CustodyRequest) -> Result<RelativePath, CustodyRefusal> {
    relative(&[
        &request.server_id,
        "ops",
        &request.operation_id,
        "journal.json",
    ])
}

fn read_existing_journal(
    state_root: &File,
    request: &CustodyRequest,
) -> Result<Option<JournalFields>, CustodyRefusal> {
    let path = journal_path(request)?;
    let fd = match open_beneath(state_root.as_fd(), &path, libc::O_RDONLY, 0) {
        Ok(fd) => fd,
        Err(PathError::Io(std::io::ErrorKind::NotFound)) => return Ok(None),
        Err(PathError::Unsupported) => return Err(CustodyRefusal::ConfinementUnavailable),
        Err(_) => return Err(CustodyRefusal::JournalSchema),
    };
    let mut file = File::from(fd);
    let before = identity_of(file.as_fd()).map_err(|_| CustodyRefusal::JournalSchema)?;
    if !is_regular(before.mode)
        || before.nlink != 1
        || before.uid != euid()
        || before.mode & 0o7777 != 0o600
    {
        return Err(CustodyRefusal::JournalSchema);
    }
    if before.len > MAX_JOURNAL_BYTES as u64 {
        return Err(CustodyRefusal::JournalTooLarge);
    }
    let mut bytes = Vec::new();
    Read::take(&mut file, MAX_JOURNAL_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| CustodyRefusal::JournalMalformed)?;
    if bytes.len() > MAX_JOURNAL_BYTES {
        return Err(CustodyRefusal::JournalTooLarge);
    }
    let after = identity_of(file.as_fd()).map_err(|_| CustodyRefusal::JournalSchema)?;
    if !same_identity(&before, &after) {
        return Err(CustodyRefusal::JournalSchema);
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| CustodyRefusal::JournalMalformed)?;
    let fields = parse_journal_text(text)?;
    if fields.server_id != request.server_id
        || fields.enrollment_id != request.enrollment_id
        || fields.operation_id != request.operation_id
    {
        return Err(CustodyRefusal::JournalIdentityMismatch);
    }
    Ok(Some(fields))
}

fn write_journal(
    state_root: &File,
    request: &CustodyRequest,
    deadline: Instant,
) -> Result<&'static str, CustodyRefusal> {
    write_journal_fields(
        state_root,
        request,
        &request.phase,
        &request.expected,
        &request.actual,
        deadline,
    )
}

fn write_journal_fields(
    state_root: &File,
    request: &CustodyRequest,
    phase: &str,
    expected: &Option<CustodyFingerprint>,
    actual: &Option<CustodyFingerprint>,
    deadline: Instant,
) -> Result<&'static str, CustodyRefusal> {
    if Instant::now() > deadline {
        return Err(CustodyRefusal::DeadlineExceeded);
    }
    ensure_private_dir(state_root, &relative(&[&request.server_id])?)?;
    ensure_private_dir(state_root, &relative(&[&request.server_id, "ops"])?)?;
    ensure_private_dir(
        state_root,
        &relative(&[&request.server_id, "ops", &request.operation_id])?,
    )?;
    let existing = read_existing_journal(state_root, request)?;
    let fields = JournalFields {
        server_id: request.server_id.clone(),
        enrollment_id: request.enrollment_id.clone(),
        operation_id: request.operation_id.clone(),
        phase: phase.to_string(),
        expected: expected.clone(),
        actual: actual.clone(),
        sealed: true,
    };
    if let Some(current) = existing {
        if current.phase == fields.phase
            && current.expected == fields.expected
            && current.actual == fields.actual
            && current.sealed == fields.sealed
        {
            return Ok("verified");
        }
        let current_index = phase_index(&current.phase).ok_or(CustodyRefusal::JournalSchema)?;
        let next_index = phase_index(&fields.phase).ok_or(CustodyRefusal::JournalSchema)?;
        if is_terminal_phase(&current.phase) || next_index <= current_index {
            return Err(CustodyRefusal::JournalPhaseRegression);
        }
    }
    let text = render_journal(&fields);
    if text.len() > MAX_JOURNAL_BYTES {
        return Err(CustodyRefusal::JournalTooLarge);
    }
    let tmp_path = relative(&[
        &request.server_id,
        "ops",
        &request.operation_id,
        "journal.json.tmp",
    ])?;
    if let Ok(stale) = open_beneath(state_root.as_fd(), &tmp_path, libc::O_RDONLY, 0) {
        let stale_file = File::from(stale);
        let meta = identity_of(stale_file.as_fd()).map_err(|_| CustodyRefusal::JournalWrite)?;
        if is_regular(meta.mode)
            && meta.nlink == 1
            && meta.uid == euid()
            && meta.mode & 0o7777 == 0o600
        {
            drop(stale_file);
            unlink_beneath(state_root, &tmp_path).map_err(|_| CustodyRefusal::JournalWrite)?;
        } else {
            return Err(CustodyRefusal::JournalWrite);
        }
    }
    let tmp_fd = open_beneath(
        state_root.as_fd(),
        &tmp_path,
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW,
        0o600,
    )
    .map_err(|error| {
        map_open(
            error,
            CustodyRefusal::JournalWrite,
            CustodyRefusal::JournalWrite,
        )
    })?;
    let mut tmp_file = File::from(tmp_fd);
    let written = tmp_file
        .write_all(text.as_bytes())
        .and_then(|_| tmp_file.sync_all());
    drop(tmp_file);
    if written.is_err() {
        let _ = unlink_beneath(state_root, &tmp_path);
        return Err(CustodyRefusal::JournalWrite);
    }
    let final_path = journal_path(request)?;
    if rename_replace(state_root.as_fd(), &tmp_path, &final_path).is_err() {
        let _ = unlink_beneath(state_root, &tmp_path);
        return Err(CustodyRefusal::JournalWrite);
    }
    fsync_dir(
        state_root,
        &relative(&[&request.server_id, "ops", &request.operation_id])?,
    )?;
    fsync_dir(state_root, &relative(&[&request.server_id, "ops"])?)?;
    let readback =
        read_existing_journal(state_root, request)?.ok_or(CustodyRefusal::JournalWrite)?;
    if readback.phase != fields.phase
        || readback.expected != fields.expected
        || readback.actual != fields.actual
        || readback.sealed != fields.sealed
    {
        return Err(CustodyRefusal::JournalWrite);
    }
    Ok("written")
}

fn intake(request: &CustodyRequest, deadline: Instant) -> Result<CustodyOutcome, CustodyRefusal> {
    let inbox_root = open_root(
        &request.inbox_root,
        CustodyRefusal::InboxUnavailable,
        CustodyRefusal::InboxUnsafe,
    )?;
    let inbox_rel = relative(&[&format!("{}.jar", request.release_id)])?;
    // The operator binds the single approved file read-only at this exact leaf
    // (design §2.1), so the final component is a mount point. Only that leaf
    // may cross a mount (`allow_final_mount`); the parent stays under
    // `open_beneath` with NO_XDEV and the final openat keeps O_NOFOLLOW. Every
    // fstat check below (regular, one link, not group/other writable, exact
    // length, before/after identity) is unchanged.
    let source_fd = open_beneath_with(inbox_root.as_fd(), &inbox_rel, libc::O_RDONLY, 0, true)
        .map_err(|error| {
            map_open(
                error,
                CustodyRefusal::InboxUnavailable,
                CustodyRefusal::InboxUnsafe,
            )
        })?;
    let mut source = File::from(source_fd);
    let source_before =
        identity_of(source.as_fd()).map_err(|_| CustodyRefusal::InboxUnavailable)?;
    validate_inbox_source(&source_before, request.bytes)?;
    let state_root = open_root(
        &request.state_root,
        CustodyRefusal::StateRootUnavailable,
        CustodyRefusal::StateRootUnsafe,
    )?;
    ensure_private_dir(&state_root, &relative(&[&request.server_id])?)?;
    ensure_private_dir(&state_root, &relative(&[&request.server_id, "packages"])?)?;
    ensure_private_dir(
        &state_root,
        &relative(&[&request.server_id, "packages", &request.package_id])?,
    )?;
    ensure_private_dir(&state_root, &relative(&[&request.server_id, "ops"])?)?;
    ensure_private_dir(
        &state_root,
        &relative(&[&request.server_id, "ops", &request.operation_id])?,
    )?;
    ensure_private_dir(
        &state_root,
        &relative(&[&request.server_id, ".minepanel-tmp"])?,
    )?;
    ensure_private_dir(
        &state_root,
        &relative(&[&request.server_id, ".minepanel-tmp", &request.operation_id])?,
    )?;
    let tmp_rel = relative(&[
        &request.server_id,
        ".minepanel-tmp",
        &request.operation_id,
        "package.jar",
    ])?;
    let tmp_fd = open_beneath(
        state_root.as_fd(),
        &tmp_rel,
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW,
        0o600,
    )
    .map_err(|error| match error {
        PathError::Unsupported => CustodyRefusal::ConfinementUnavailable,
        PathError::Io(std::io::ErrorKind::AlreadyExists) => CustodyRefusal::StageExists,
        _ => CustodyRefusal::StageWrite,
    })?;
    let mut destination = File::from(tmp_fd);
    let copied = (|| -> Result<(), CustodyRefusal> {
        let mut hasher = Sha256::new();
        let mut buffer = vec![0u8; CHUNK_BYTES];
        let mut total: u64 = 0;
        loop {
            if Instant::now() > deadline {
                return Err(CustodyRefusal::DeadlineExceeded);
            }
            let read = source
                .read(&mut buffer)
                .map_err(|_| CustodyRefusal::InboxUnavailable)?;
            if read == 0 {
                break;
            }
            total += read as u64;
            if total > request.bytes {
                return Err(CustodyRefusal::InboxSizeMismatch);
            }
            hasher.update(&buffer[..read]);
            destination
                .write_all(&buffer[..read])
                .map_err(|_| CustodyRefusal::StageWrite)?;
        }
        if total != request.bytes {
            return Err(CustodyRefusal::InboxSizeMismatch);
        }
        if hex_encode(&hasher.finalize()[..]) != request.sha256 {
            return Err(CustodyRefusal::InboxHashMismatch);
        }
        let source_after =
            identity_of(source.as_fd()).map_err(|_| CustodyRefusal::InboxUnavailable)?;
        if !same_identity(&source_before, &source_after) {
            return Err(CustodyRefusal::InboxChanged);
        }
        destination
            .sync_all()
            .map_err(|_| CustodyRefusal::StageWrite)?;
        fchmod(&destination, 0o400)?;
        destination
            .sync_all()
            .map_err(|_| CustodyRefusal::StageWrite)?;
        let staged = identity_of(destination.as_fd()).map_err(|_| CustodyRefusal::StageWrite)?;
        if !is_regular(staged.mode)
            || staged.nlink != 1
            || staged.uid != euid()
            || staged.mode & 0o7777 != 0o400
        {
            return Err(CustodyRefusal::StageWrite);
        }
        Ok(())
    })();
    drop(destination);
    drop(source);
    if let Err(error) = copied {
        let _ = unlink_beneath(&state_root, &tmp_rel);
        return Err(error);
    }
    let target = store_path(request)?;
    let mut store = "created";
    let mut verified_leaf: Option<(String, String)> = None;
    match rename_no_replace(state_root.as_fd(), &tmp_rel, &target) {
        Ok(()) => {
            fsync_dir(
                &state_root,
                &relative(&[&request.server_id, "packages", &request.package_id])?,
            )?;
            fsync_dir(&state_root, &relative(&[&request.server_id, "packages"])?)?;
        }
        Err(PathError::Io(std::io::ErrorKind::AlreadyExists)) => {
            // Content-addressed store leaves are never overwritten. A repeat
            // intake of an already stored digest (rollback, re-apply, retry
            // after a failed publish) drops the staged copy and accepts the
            // existing leaf only when it proves the exact sealed bytes; any
            // mismatched, tampered or foreign leaf still refuses STORE_EXISTS.
            let _ = unlink_beneath(&state_root, &tmp_rel);
            fsync_dir(
                &state_root,
                &relative(&[&request.server_id, ".minepanel-tmp", &request.operation_id])?,
            )?;
            verified_leaf = Some(
                verify_store_leaf(&state_root, request, deadline)
                    .map_err(|_| CustodyRefusal::StoreExists)?,
            );
            store = "verified";
        }
        Err(PathError::Unsupported) => {
            let _ = unlink_beneath(&state_root, &tmp_rel);
            return Err(CustodyRefusal::ConfinementUnavailable);
        }
        Err(_) => {
            let _ = unlink_beneath(&state_root, &tmp_rel);
            return Err(CustodyRefusal::PublishFailed);
        }
    }
    fsync_dir(
        &state_root,
        &relative(&[&request.server_id, ".minepanel-tmp", &request.operation_id])?,
    )?;
    let (inode, device) = match verified_leaf {
        Some(pair) => pair,
        None => verify_store_leaf(&state_root, request, deadline)?,
    };
    let journal = write_journal(&state_root, request, deadline)?;
    Ok(CustodyOutcome {
        verb: CustodyVerb::Intake,
        sha256: request.sha256.clone(),
        bytes: request.bytes,
        inode,
        device,
        store,
        journal: Some(journal),
        phase: Some(request.phase.clone()),
        entries: None,
    })
}

fn verify(request: &CustodyRequest, deadline: Instant) -> Result<CustodyOutcome, CustodyRefusal> {
    let state_root = open_root(
        &request.state_root,
        CustodyRefusal::StateRootUnavailable,
        CustodyRefusal::StateRootUnsafe,
    )?;
    let (inode, device) = verify_store_leaf(&state_root, request, deadline)?;
    Ok(CustodyOutcome {
        verb: CustodyVerb::Verify,
        sha256: request.sha256.clone(),
        bytes: request.bytes,
        inode,
        device,
        store: "verified",
        journal: None,
        phase: None,
        entries: None,
    })
}

fn journal(request: &CustodyRequest, deadline: Instant) -> Result<CustodyOutcome, CustodyRefusal> {
    let state_root = open_root(
        &request.state_root,
        CustodyRefusal::StateRootUnavailable,
        CustodyRefusal::StateRootUnsafe,
    )?;
    let journal_state = write_journal(&state_root, request, deadline)?;
    Ok(CustodyOutcome {
        verb: CustodyVerb::Journal,
        sha256: request.sha256.clone(),
        bytes: request.bytes,
        inode: String::new(),
        device: String::new(),
        store: "unchanged",
        journal: Some(journal_state),
        phase: Some(request.phase.clone()),
        entries: None,
    })
}

fn live_leaf_for(package_id: &str) -> String {
    format!("mp-{package_id}.jar")
}

fn sync_dir(file: &File) -> Result<(), CustodyRefusal> {
    file.sync_all().map_err(|_| CustodyRefusal::PublishFailed)
}

fn validate_private_dir_soft(file: &File) -> bool {
    match identity_of(file.as_fd()) {
        Ok(identity) => {
            is_directory(identity.mode) && identity.uid == euid() && identity.mode & 0o7777 == 0o700
        }
        Err(_) => false,
    }
}

fn rmdir_beneath(root: &File, relative_path: &RelativePath) -> Result<(), PathError> {
    let joined = relative_path.joined();
    let (parent, name) = match joined.rsplit_once('/') {
        Some((parent, name)) => (Some(parent), name),
        None => (None, joined.as_str()),
    };
    let parent_fd = match parent {
        Some(parent) => Some(open_beneath(
            root.as_fd(),
            &RelativePath::parse(parent).map_err(|_| PathError::Empty)?,
            libc::O_RDONLY | libc::O_DIRECTORY,
            0,
        )?),
        None => None,
    };
    let c_name = CString::new(name).map_err(|_| PathError::Nul)?;
    let base = parent_fd
        .as_ref()
        .map_or_else(|| root.as_raw_fd(), |fd| fd.as_raw_fd());
    // SAFETY: unlinkat receives a confined parent dirfd, a single NUL-terminated
    // component and AT_REMOVEDIR; it never follows a final symlink.
    let result = unsafe { libc::unlinkat(base, c_name.as_ptr(), libc::AT_REMOVEDIR) };
    if result != 0 {
        let error = std::io::Error::last_os_error();
        return Err(match error.raw_os_error() {
            Some(libc::ENOSYS) | Some(libc::EINVAL) => PathError::Unsupported,
            Some(libc::EDQUOT) => PathError::QuotaExceeded,
            _ => PathError::Io(error.kind()),
        });
    }
    Ok(())
}

fn list_live_names(root: &File) -> Result<Vec<Vec<u8>>, CustodyRefusal> {
    // Open an independent directory description for "." beneath the confined
    // root so repeated scans never share a consumed readdir offset.
    let dot = CString::new(".").map_err(|_| CustodyRefusal::LiveRootUnavailable)?;
    // SAFETY: openat receives the confined root dirfd, a fixed "." component and
    // O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC; it cannot escape the root.
    let fresh_fd = unsafe {
        libc::openat(
            root.as_raw_fd(),
            dot.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fresh_fd < 0 {
        return Err(CustodyRefusal::LiveRootUnavailable);
    }
    // SAFETY: fresh_fd is a valid open directory descriptor owned by us.
    let dir = unsafe { libc::fdopendir(fresh_fd) };
    if dir.is_null() {
        // SAFETY: fdopendir failed, so we still own fresh_fd.
        unsafe { libc::close(fresh_fd) };
        return Err(CustodyRefusal::LiveRootUnavailable);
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
        if names.len() >= MAX_LIVE_ENTRIES {
            // SAFETY: dir is still owned; closedir releases the dup descriptor.
            unsafe { libc::closedir(dir) };
            return Err(CustodyRefusal::LiveEntryCap);
        }
        names.push(bytes);
    }
    // SAFETY: dir is a valid DIR* and is released exactly once here.
    unsafe { libc::closedir(dir) };
    Ok(names)
}

/// Opens the trusted loader root and proves it is the enrolled loader bind:
/// real directory, helper-owned, not group/other writable, and the exact
/// device+inode attested by the trusted host record.
fn open_live_root(request: &CustodyRequest) -> Result<File, CustodyRefusal> {
    let root = open_root(
        &request.live_root,
        CustodyRefusal::LiveRootUnavailable,
        CustodyRefusal::LiveRootUnsafe,
    )?;
    let identity = identity_of(root.as_fd()).map_err(|_| CustodyRefusal::LiveRootUnavailable)?;
    if !is_directory(identity.mode)
        || identity.uid != euid()
        || identity.mode & 0o200 == 0
        || identity.mode & 0o022 != 0
    {
        return Err(CustodyRefusal::LiveRootUnsafe);
    }
    if identity.dev.to_string() != request.live_device
        || identity.ino.to_string() != request.live_inode
    {
        return Err(CustodyRefusal::LiveRootMismatch);
    }
    Ok(root)
}

/// Hashes and identity-checks one regular leaf beneath the live root (fixed
/// `0400`, one link, helper-owned, stable before/after). `missing` selects the
/// refusal code when the leaf is absent.
fn verify_live_leaf(
    live_root: &File,
    leaf: &str,
    expected_sha256: &str,
    expected_bytes: u64,
    deadline: Instant,
    missing: CustodyRefusal,
) -> Result<CustodyFingerprint, CustodyRefusal> {
    let relative_path = RelativePath::parse(leaf).map_err(|_| CustodyRefusal::LiveLeafUnsafe)?;
    let fd = open_beneath(
        live_root.as_fd(),
        &relative_path,
        libc::O_RDONLY | libc::O_NOFOLLOW,
        0,
    )
    .map_err(|error| map_open(error, missing, CustodyRefusal::LiveLeafUnsafe))?;
    let mut file = File::from(fd);
    let before = identity_of(file.as_fd()).map_err(|_| CustodyRefusal::LiveLeafUnsafe)?;
    if !is_regular(before.mode)
        || before.nlink != 1
        || before.uid != euid()
        || before.mode & 0o7777 != LIVE_FILE_MODE
    {
        return Err(CustodyRefusal::LiveLeafUnsafe);
    }
    if before.len != expected_bytes {
        return Err(CustodyRefusal::LiveHashMismatch);
    }
    let (total, digest) = hash_stream(
        &mut file,
        expected_bytes,
        deadline,
        CustodyRefusal::LiveHashMismatch,
        CustodyRefusal::LiveLeafUnsafe,
    )?;
    if total != expected_bytes || digest != expected_sha256 {
        return Err(CustodyRefusal::LiveHashMismatch);
    }
    let after = identity_of(file.as_fd()).map_err(|_| CustodyRefusal::LiveLeafUnsafe)?;
    if !same_identity(&before, &after) {
        return Err(CustodyRefusal::LiveChanged);
    }
    Ok(CustodyFingerprint {
        leaf: leaf.to_string(),
        inode: after.ino.to_string(),
        device: after.dev.to_string(),
        bytes: after.len,
        sha256: digest,
    })
}

fn validate_publish(request: &CustodyRequest) -> Result<(), CustodyRefusal> {
    let action = request.action.ok_or(CustodyRefusal::InvalidRequest)?;
    let enabled = request
        .target_enabled
        .ok_or(CustodyRefusal::InvalidRequest)?;
    if request.target_state != "stopped" {
        return Err(CustodyRefusal::TargetNotStopped);
    }
    if request.phase != "SUCCEEDED" {
        return Err(CustodyRefusal::InvalidRequest);
    }
    if !is_decimal(&request.live_device) || !is_decimal(&request.live_inode) {
        return Err(CustodyRefusal::InvalidRequest);
    }
    let leaf = live_leaf_for(&request.package_id);
    if let Some(previous) = &request.previous {
        if previous.leaf != leaf {
            return Err(CustodyRefusal::InvalidRequest);
        }
    }
    match action {
        PublishAction::Install => {
            if enabled || request.previous.is_some() {
                return Err(CustodyRefusal::InvalidRequest);
            }
        }
        PublishAction::Enable => {
            if !enabled || request.previous.is_some() {
                return Err(CustodyRefusal::InvalidRequest);
            }
        }
        PublishAction::Disable => {
            if enabled || request.previous.is_none() {
                return Err(CustodyRefusal::InvalidRequest);
            }
        }
        PublishAction::Update => {
            if enabled != request.previous.is_some() {
                return Err(CustodyRefusal::InvalidRequest);
            }
        }
        PublishAction::Remove | PublishAction::Rollback => {}
    }
    Ok(())
}

fn create_scratch(live_root: &File, operation_id: &str) -> Result<(), CustodyRefusal> {
    let tmp_rel = RelativePath::parse(SCRATCH_NAME).map_err(|_| CustodyRefusal::InvalidRequest)?;
    match open_beneath(
        live_root.as_fd(),
        &tmp_rel,
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
        0,
    ) {
        Ok(_) => return Err(CustodyRefusal::ScratchPresent),
        Err(PathError::Io(std::io::ErrorKind::NotFound)) => {}
        Err(PathError::Unsupported) => return Err(CustodyRefusal::ConfinementUnavailable),
        Err(_) => return Err(CustodyRefusal::LiveRootUnsafe),
    }
    let tmp_name = CString::new(SCRATCH_NAME).map_err(|_| CustodyRefusal::InvalidRequest)?;
    // SAFETY: mkdirat receives the confined live root dirfd and a fixed single
    // component name.
    let result = unsafe { libc::mkdirat(live_root.as_raw_fd(), tmp_name.as_ptr(), 0o700) };
    if result != 0 {
        return Err(CustodyRefusal::LiveRootUnsafe);
    }
    sync_dir(live_root).map_err(|_| CustodyRefusal::LiveRootUnsafe)?;
    let tmp_fd = open_beneath(
        live_root.as_fd(),
        &tmp_rel,
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
        0,
    )
    .map_err(|_| CustodyRefusal::LiveRootUnsafe)?;
    let tmp_dir = File::from(tmp_fd);
    if !validate_private_dir_soft(&tmp_dir) {
        return Err(CustodyRefusal::LiveRootUnsafe);
    }
    let op_name = CString::new(operation_id).map_err(|_| CustodyRefusal::InvalidRequest)?;
    // SAFETY: mkdirat receives the confined scratch dirfd and a validated UUID
    // component.
    let result = unsafe { libc::mkdirat(tmp_dir.as_raw_fd(), op_name.as_ptr(), 0o700) };
    if result != 0 {
        return Err(CustodyRefusal::ScratchPresent);
    }
    sync_dir(&tmp_dir).map_err(|_| CustodyRefusal::LiveRootUnsafe)?;
    Ok(())
}

/// Removes the per-op scratch directory and the fixed scratch parent if they
/// are empty; never follows a link and never touches anything else.
fn cleanup_scratch(live_root: &File, operation_id: &str) -> Result<(), PathError> {
    let op_rel = RelativePath::parse(&format!("{SCRATCH_NAME}/{operation_id}"))
        .map_err(|_| PathError::Empty)?;
    let tmp_rel = RelativePath::parse(SCRATCH_NAME).map_err(|_| PathError::Empty)?;
    if let Ok(fd) = open_beneath(
        live_root.as_fd(),
        &op_rel,
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
        0,
    ) {
        let dir = File::from(fd);
        if !validate_private_dir_soft(&dir) {
            return Err(PathError::Io(std::io::ErrorKind::Other));
        }
        for name in ["package.jar", "displaced.jar"] {
            let rel = RelativePath::parse(&format!("{SCRATCH_NAME}/{operation_id}/{name}"))
                .map_err(|_| PathError::Empty)?;
            if let Ok(entry) = open_beneath(
                live_root.as_fd(),
                &rel,
                libc::O_RDONLY | libc::O_NOFOLLOW,
                0,
            ) {
                let file = File::from(entry);
                let meta = identity_of(file.as_fd())
                    .map_err(|_| PathError::Io(std::io::ErrorKind::Other))?;
                drop(file);
                if !is_regular(meta.mode)
                    || meta.nlink != 1
                    || meta.uid != euid()
                    || meta.mode & 0o7777 != LIVE_FILE_MODE
                {
                    return Err(PathError::Io(std::io::ErrorKind::Other));
                }
                unlink_beneath(live_root, &rel)?;
            }
        }
        rmdir_beneath(live_root, &op_rel)?;
    }
    if open_beneath(
        live_root.as_fd(),
        &tmp_rel,
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
        0,
    )
    .is_ok()
    {
        rmdir_beneath(live_root, &tmp_rel)?;
    }
    live_root
        .sync_all()
        .map_err(|_| PathError::Io(std::io::ErrorKind::Other))
}

/// Copies the verified sealed store copy into the loader scratch slot with a
/// counting bounded stream, fsync and exact `0400`; the copy is hashed and
/// compared to the trusted digest. Anything else refuses before the live tree
/// is touched.
fn stage_scratch_copy(
    live_root: &File,
    state_root: &File,
    request: &CustodyRequest,
    scratch_rel: &RelativePath,
    deadline: Instant,
) -> Result<(), CustodyRefusal> {
    let store_rel = store_path(request)?;
    let store_fd =
        open_beneath(state_root.as_fd(), &store_rel, libc::O_RDONLY, 0).map_err(|error| {
            map_open(
                error,
                CustodyRefusal::StoreMissing,
                CustodyRefusal::StoreUnsafe,
            )
        })?;
    let mut source = File::from(store_fd);
    let source_before =
        identity_of(source.as_fd()).map_err(|_| CustodyRefusal::StoreUnavailable)?;
    if !is_regular(source_before.mode)
        || source_before.nlink != 1
        || source_before.uid != euid()
        || source_before.mode & 0o7777 != LIVE_FILE_MODE
        || source_before.len != request.bytes
    {
        return Err(CustodyRefusal::StoreUnsafe);
    }
    let fd = open_beneath(
        live_root.as_fd(),
        scratch_rel,
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW,
        0o600,
    )
    .map_err(|error| match error {
        PathError::Unsupported => CustodyRefusal::ConfinementUnavailable,
        _ => CustodyRefusal::PublishFailed,
    })?;
    let mut destination = File::from(fd);
    let copied = (|| -> Result<(), CustodyRefusal> {
        let mut hasher = Sha256::new();
        let mut buffer = vec![0u8; CHUNK_BYTES];
        let mut total: u64 = 0;
        loop {
            if Instant::now() > deadline {
                return Err(CustodyRefusal::DeadlineExceeded);
            }
            let read = source
                .read(&mut buffer)
                .map_err(|_| CustodyRefusal::StoreUnavailable)?;
            if read == 0 {
                break;
            }
            total += read as u64;
            if total > request.bytes {
                return Err(CustodyRefusal::StoreHashMismatch);
            }
            hasher.update(&buffer[..read]);
            destination
                .write_all(&buffer[..read])
                .map_err(|_| CustodyRefusal::PublishFailed)?;
        }
        if total != request.bytes {
            return Err(CustodyRefusal::StoreSizeMismatch);
        }
        if hex_encode(&hasher.finalize()[..]) != request.sha256 {
            return Err(CustodyRefusal::StoreHashMismatch);
        }
        let source_after =
            identity_of(source.as_fd()).map_err(|_| CustodyRefusal::StoreUnavailable)?;
        if !same_identity(&source_before, &source_after) {
            return Err(CustodyRefusal::StoreChanged);
        }
        destination
            .sync_all()
            .map_err(|_| CustodyRefusal::PublishFailed)?;
        fchmod(&destination, LIVE_FILE_MODE).map_err(|_| CustodyRefusal::PublishFailed)?;
        destination
            .sync_all()
            .map_err(|_| CustodyRefusal::PublishFailed)?;
        let staged = identity_of(destination.as_fd()).map_err(|_| CustodyRefusal::PublishFailed)?;
        if !is_regular(staged.mode)
            || staged.nlink != 1
            || staged.uid != euid()
            || staged.mode & 0o7777 != LIVE_FILE_MODE
            || staged.len != request.bytes
        {
            return Err(CustodyRefusal::PublishFailed);
        }
        Ok(())
    })();
    drop(destination);
    drop(source);
    if let Err(error) = copied {
        let _ = unlink_beneath(live_root, scratch_rel);
        return Err(error);
    }
    Ok(())
}

/// Host effect boundary for publish/rollback (design §3 action table).
///
/// Preconditions (journal non-terminal, live root identity/ownership, exact
/// live entry layout, expected previous orientation, verified off-tree bytes)
/// refuse with typed codes before any live change. After the durable RUNNING
/// journal and the single rename/exchange, any failure is `PUBLISH_FAILED`
/// (uncertain outcome) so the backend fences rather than claiming no change.
fn publish(request: &CustodyRequest, deadline: Instant) -> Result<CustodyOutcome, CustodyRefusal> {
    validate_publish(request)?;
    let enabled = request.target_enabled.unwrap_or(false);
    let leaf = live_leaf_for(&request.package_id);
    let live_rel = RelativePath::parse(&leaf).map_err(|_| CustodyRefusal::InvalidRequest)?;
    let state_root = open_root(
        &request.state_root,
        CustodyRefusal::StateRootUnavailable,
        CustodyRefusal::StateRootUnsafe,
    )?;
    let current = match read_existing_journal(&state_root, request)? {
        Some(current) => current,
        None => return Err(CustodyRefusal::JournalIntentRequired),
    };
    let running_index = phase_index("RUNNING").ok_or(CustodyRefusal::JournalSchema)?;
    if is_terminal_phase(&current.phase)
        || phase_index(&current.phase).ok_or(CustodyRefusal::JournalSchema)? >= running_index
    {
        return Err(CustodyRefusal::JournalPhaseRegression);
    }
    if current.phase != "PUBLISH_INTENT" {
        return Err(CustodyRefusal::JournalIntentRequired);
    }
    let live_root = open_live_root(request)?;
    let names = list_live_names(&live_root)?;
    let expected_map: BTreeMap<&str, &ExpectedLiveLeaf> = request
        .expected_live
        .iter()
        .map(|entry| (entry.leaf.as_str(), entry))
        .collect();
    let mut leaf_present = false;
    let mut seen_expected: BTreeSet<&str> = BTreeSet::new();
    for raw in &names {
        let name = std::str::from_utf8(raw).map_err(|_| CustodyRefusal::LiveLeafUnexpected)?;
        if name == SCRATCH_NAME {
            return Err(CustodyRefusal::ScratchPresent);
        }
        if name == leaf {
            leaf_present = true;
            continue;
        }
        if expected_map.contains_key(name) {
            if !seen_expected.insert(name) {
                return Err(CustodyRefusal::LiveLeafUnexpected);
            }
            continue;
        }
        // Any unexpected name — including a managed-looking `mp-<uuid>.jar`
        // not in the complete expected pre-state — refuses before mutation.
        return Err(CustodyRefusal::LiveLeafUnexpected);
    }
    // Verify the complete anchored sibling pre-state (identity, mode, link
    // count, exact length and byte hash) before any live change.
    for expected in &request.expected_live {
        if !seen_expected.contains(expected.leaf.as_str()) {
            return Err(CustodyRefusal::LiveLeafMissing);
        }
        verify_live_leaf(
            &live_root,
            &expected.leaf,
            &expected.sha256,
            expected.bytes,
            deadline,
            CustodyRefusal::LiveLeafMissing,
        )?;
    }
    match &request.previous {
        Some(previous) => {
            if !leaf_present {
                return Err(CustodyRefusal::LiveLeafMissing);
            }
            let observed = verify_live_leaf(
                &live_root,
                &leaf,
                &previous.sha256,
                previous.bytes,
                deadline,
                CustodyRefusal::LiveLeafMissing,
            )?;
            if (previous.inode != "0" && observed.inode != previous.inode)
                || (previous.device != "0" && observed.device != previous.device)
            {
                return Err(CustodyRefusal::LiveChanged);
            }
        }
        None => {
            if leaf_present {
                return Err(CustodyRefusal::LiveLeafUnexpected);
            }
        }
    }
    // Reverify the trusted off-tree bytes (and the predecessor checkpoint when
    // it differs) before any use: no fallback to inbox, archives or another
    // release.
    verify_store_leaf(&state_root, request, deadline)?;
    if let Some(previous) = &request.previous {
        if previous.sha256 != request.sha256 {
            verify_store_copy(
                &state_root,
                &request.server_id,
                &request.package_id,
                &previous.sha256,
                previous.bytes,
                deadline,
            )?;
        }
    }

    let op_prefix = format!("{SCRATCH_NAME}/{}", request.operation_id);
    let scratch_jar_rel = RelativePath::parse(&format!("{op_prefix}/package.jar"))
        .map_err(|_| CustodyRefusal::InvalidRequest)?;
    let scratch_displaced_rel = RelativePath::parse(&format!("{op_prefix}/displaced.jar"))
        .map_err(|_| CustodyRefusal::InvalidRequest)?;

    create_scratch(&live_root, &request.operation_id)?;
    if enabled {
        if let Err(error) =
            stage_scratch_copy(&live_root, &state_root, request, &scratch_jar_rel, deadline)
        {
            let _ = cleanup_scratch(&live_root, &request.operation_id);
            return Err(error);
        }
    }
    if write_journal_fields(
        &state_root,
        request,
        "RUNNING",
        &request.previous,
        &None,
        deadline,
    )
    .is_err()
    {
        let _ = cleanup_scratch(&live_root, &request.operation_id);
        return Err(CustodyRefusal::JournalWrite);
    }

    let mutation = (|| -> Result<Option<CustodyFingerprint>, CustodyRefusal> {
        if enabled {
            match &request.previous {
                Some(previous) => {
                    rename_exchange(live_root.as_fd(), &scratch_jar_rel, &live_rel)
                        .map_err(|_| CustodyRefusal::PublishFailed)?;
                    sync_dir(&live_root)?;
                    let displaced = verify_live_leaf(
                        &live_root,
                        &format!("{op_prefix}/package.jar"),
                        &previous.sha256,
                        previous.bytes,
                        deadline,
                        CustodyRefusal::PublishFailed,
                    )
                    .map_err(|_| CustodyRefusal::PublishFailed)?;
                    if (previous.inode != "0" && displaced.inode != previous.inode)
                        || (previous.device != "0" && displaced.device != previous.device)
                    {
                        return Err(CustodyRefusal::PublishFailed);
                    }
                    // Proved redundant: the exact displaced digest is durable
                    // in the verified store copy. Delete the displaced bytes.
                    unlink_beneath(&live_root, &scratch_jar_rel)
                        .map_err(|_| CustodyRefusal::PublishFailed)?;
                }
                None => match rename_no_replace(live_root.as_fd(), &scratch_jar_rel, &live_rel) {
                    Ok(()) => {}
                    Err(PathError::Io(std::io::ErrorKind::AlreadyExists)) => {
                        return Err(CustodyRefusal::LiveLeafUnexpected);
                    }
                    Err(_) => return Err(CustodyRefusal::PublishFailed),
                },
            }
            sync_dir(&live_root)?;
            let actual = verify_live_leaf(
                &live_root,
                &leaf,
                &request.sha256,
                request.bytes,
                deadline,
                CustodyRefusal::PublishFailed,
            )
            .map_err(|_| CustodyRefusal::PublishFailed)?;
            Ok(Some(actual))
        } else {
            if let Some(previous) = &request.previous {
                rename_no_replace(live_root.as_fd(), &live_rel, &scratch_displaced_rel)
                    .map_err(|_| CustodyRefusal::PublishFailed)?;
                sync_dir(&live_root)?;
                let displaced = verify_live_leaf(
                    &live_root,
                    &format!("{op_prefix}/displaced.jar"),
                    &previous.sha256,
                    previous.bytes,
                    deadline,
                    CustodyRefusal::PublishFailed,
                )
                .map_err(|_| CustodyRefusal::PublishFailed)?;
                if (previous.inode != "0" && displaced.inode != previous.inode)
                    || (previous.device != "0" && displaced.device != previous.device)
                {
                    return Err(CustodyRefusal::PublishFailed);
                }
                unlink_beneath(&live_root, &scratch_displaced_rel)
                    .map_err(|_| CustodyRefusal::PublishFailed)?;
                sync_dir(&live_root)?;
            }
            match open_beneath(
                live_root.as_fd(),
                &live_rel,
                libc::O_RDONLY | libc::O_NOFOLLOW,
                0,
            ) {
                Err(PathError::Io(std::io::ErrorKind::NotFound)) => Ok(None),
                _ => Err(CustodyRefusal::PublishFailed),
            }
        }
    })();
    let actual = mutation?;
    cleanup_scratch(&live_root, &request.operation_id)
        .map_err(|_| CustodyRefusal::PublishFailed)?;
    let final_names = list_live_names(&live_root).map_err(|_| CustodyRefusal::PublishFailed)?;
    if final_names.len() > MAX_LIVE_ENTRIES {
        return Err(CustodyRefusal::PublishFailed);
    }
    for raw in &final_names {
        let name = std::str::from_utf8(raw).map_err(|_| CustodyRefusal::PublishFailed)?;
        if name == SCRATCH_NAME {
            return Err(CustodyRefusal::PublishFailed);
        }
        if name != leaf && !is_live_leaf(name) {
            return Err(CustodyRefusal::PublishFailed);
        }
    }
    if enabled != actual.is_some() {
        return Err(CustodyRefusal::PublishFailed);
    }
    if write_journal_fields(
        &state_root,
        request,
        "SUCCEEDED",
        &request.previous,
        &actual,
        deadline,
    )
    .is_err()
    {
        return Err(CustodyRefusal::PublishFailed);
    }
    let (inode, device) = match &actual {
        Some(fingerprint) => (fingerprint.inode.clone(), fingerprint.device.clone()),
        None => (String::new(), String::new()),
    };
    Ok(CustodyOutcome {
        verb: CustodyVerb::Publish,
        sha256: request.sha256.clone(),
        bytes: request.bytes,
        inode,
        device,
        store: "verified",
        journal: Some("written"),
        phase: Some("SUCCEEDED".to_string()),
        entries: Some(final_names.len()),
    })
}

/// Runs the requested custody verb against the trusted roots with the typed
/// request. Any refusal is final; there is no fallback path.
pub fn run(request: &CustodyRequest) -> Result<CustodyOutcome, CustodyRefusal> {
    if !is_canonical_uuid_v4(&request.server_id)
        || !is_canonical_uuid_v4(&request.enrollment_id)
        || !is_canonical_uuid_v4(&request.operation_id)
        || !is_canonical_uuid_v4(&request.package_id)
        || !is_canonical_uuid_v4(&request.release_id)
        || !is_sha256(&request.sha256)
        || request.bytes == 0
        || request.bytes > MAX_JAR_BYTES
        || !is_phase(&request.phase)
        || request.policy != POLICY
        || request.deadline_seconds == 0
    {
        return Err(CustodyRefusal::InvalidRequest);
    }
    let deadline = Instant::now() + Duration::from_secs(request.deadline_seconds);
    match request.verb {
        CustodyVerb::Intake => intake(request, deadline),
        CustodyVerb::Verify => verify(request, deadline),
        CustodyVerb::Journal => journal(request, deadline),
        CustodyVerb::Publish => publish(request, deadline),
    }
}

/// Bounded typed receipt (no filesystem paths). Field set depends on the verb.
pub fn receipt_ok_json(
    request: &CustodyRequest,
    outcome: &CustodyOutcome,
) -> Result<String, String> {
    let value = match outcome.verb {
        CustodyVerb::Intake => serde_json::json!({
            "version": 1,
            "status": "OK",
            "verb": outcome.verb.as_str(),
            "policy": request.policy,
            "serverId": request.server_id,
            "enrollmentId": request.enrollment_id,
            "operationId": request.operation_id,
            "packageId": request.package_id,
            "sha256": outcome.sha256,
            "bytes": outcome.bytes,
            "inode": outcome.inode,
            "device": outcome.device,
            "store": outcome.store,
            "journal": outcome.journal.unwrap_or(""),
            "phase": outcome.phase.clone().unwrap_or_default(),
        }),
        CustodyVerb::Verify => serde_json::json!({
            "version": 1,
            "status": "OK",
            "verb": outcome.verb.as_str(),
            "policy": request.policy,
            "serverId": request.server_id,
            "enrollmentId": request.enrollment_id,
            "operationId": request.operation_id,
            "packageId": request.package_id,
            "sha256": outcome.sha256,
            "bytes": outcome.bytes,
            "inode": outcome.inode,
            "device": outcome.device,
            "store": outcome.store,
        }),
        CustodyVerb::Journal => serde_json::json!({
            "version": 1,
            "status": "OK",
            "verb": outcome.verb.as_str(),
            "policy": request.policy,
            "serverId": request.server_id,
            "enrollmentId": request.enrollment_id,
            "operationId": request.operation_id,
            "packageId": request.package_id,
            "phase": outcome.phase.clone().unwrap_or_default(),
            "journal": outcome.journal.unwrap_or(""),
        }),
        CustodyVerb::Publish => serde_json::json!({
            "version": 1,
            "status": "OK",
            "verb": outcome.verb.as_str(),
            "policy": request.policy,
            "serverId": request.server_id,
            "enrollmentId": request.enrollment_id,
            "operationId": request.operation_id,
            "packageId": request.package_id,
            "sha256": outcome.sha256,
            "bytes": outcome.bytes,
            "inode": outcome.inode,
            "device": outcome.device,
            "entries": outcome.entries.unwrap_or(0),
            "journal": outcome.journal.unwrap_or(""),
            "phase": outcome.phase.clone().unwrap_or_default(),
        }),
    };
    serde_json::to_string(&value).map_err(|_| "receipt serialization failed".to_string())
}

pub fn refusal_json(reason: CustodyRefusal) -> String {
    format!(
        "{{\"version\":1,\"status\":\"REFUSED\",\"reason\":\"{}\"}}",
        reason.code()
    )
}

pub fn parse_deadline_seconds(raw: Option<String>) -> u64 {
    raw.and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0 && *value <= MAX_DEADLINE_SECONDS)
        .unwrap_or(DEFAULT_DEADLINE_SECONDS)
}

/// Exposes the canonical journal text for a request (used by the shared
/// fixture test that locks the Rust writer to the backend parser).
pub fn render_request_journal(request: &CustodyRequest) -> String {
    render_journal(&JournalFields {
        server_id: request.server_id.clone(),
        enrollment_id: request.enrollment_id.clone(),
        operation_id: request.operation_id.clone(),
        phase: request.phase.clone(),
        expected: request.expected.clone(),
        actual: request.actual.clone(),
        sealed: true,
    })
}

/// Validates a canonical journal text with the same strictness as the writer
/// (canonical byte-exact round-trip + seal + schema).
pub fn validate_journal_text(text: &str) -> Result<(), CustodyRefusal> {
    parse_journal_text(text).map(|_| ())
}

/// Opens a relative path beneath a root with the same confinement wrapper used
/// by every custody lookup. Exposed for the cross-mount/XDEV refusal test.
pub fn open_confined(
    root: BorrowedFd<'_>,
    relative_path: &str,
    flags: i32,
    mode: u32,
) -> Result<OwnedFd, PathError> {
    let path = RelativePath::parse(relative_path)?;
    open_beneath(root, &path, flags, mode)
}
