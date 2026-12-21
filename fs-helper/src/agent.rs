use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, AsRawFd};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::paths::{rename_exchange, RelativePath};
use crate::protocol::is_canonical_uuid_v4;

pub const SENTINEL_PREFIX: &str = ".minepanel-restore-sentinel-";
pub const MAX_CANDIDATE_BYTES: u64 = 30_000_000_000;
pub const MAX_CANDIDATE_ENTRIES: u64 = 100_000;
pub const MAX_CANDIDATE_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentVerb {
    Prepare,
    Exchange,
    Inspect,
    Rollback,
    CleanupSentinel,
}

impl AgentVerb {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "prepare" => Some(Self::Prepare),
            "exchange" => Some(Self::Exchange),
            "inspect" => Some(Self::Inspect),
            "rollback" => Some(Self::Rollback),
            "cleanup-sentinel" => Some(Self::CleanupSentinel),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Prepare => "prepare",
            Self::Exchange => "exchange",
            Self::Inspect => "inspect",
            Self::Rollback => "rollback",
            Self::CleanupSentinel => "cleanup-sentinel",
        }
    }
}

#[derive(Debug, Clone)]
pub struct AgentRequest {
    pub verb: AgentVerb,
    pub server_id: String,
    pub restore_id: String,
    pub attempt: u64,
    pub data_root: PathBuf,
    pub journal_root: PathBuf,
    pub stage_root: PathBuf,
    pub deadline: Instant,
}

#[derive(Debug, Serialize)]
pub struct AgentReceipt {
    pub version: u8,
    pub verb: &'static str,
    pub server_id: String,
    pub restore_id: String,
    pub status: &'static str,
    pub phase: String,
    pub attempt: u64,
    pub live_device: u64,
    pub live_inode: u64,
    pub candidate_device: u64,
    pub candidate_inode: u64,
    pub live_sentinel: String,
    pub candidate_sentinel: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Journal {
    version: u8,
    server_id: String,
    restore_id: String,
    attempt: u64,
    phase: String,
    live_device: u64,
    live_inode: u64,
    candidate_device: u64,
    candidate_inode: u64,
    live_sentinel: String,
    candidate_sentinel: String,
    live_sentinel_inode: u64,
    candidate_sentinel_inode: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentError {
    ArgsInvalid,
    IdsInvalid,
    IdentityInvalid,
    DataRootMissing,
    ServerMissing,
    StageMissing,
    StageUnsafe,
    JournalMissing,
    JournalInvalid,
    JournalLocked,
    CandidateExists,
    CandidateUnsafe,
    CandidateLimit,
    SourceUnsafe,
    SymlinkRejected,
    NotPrepared,
    NotExchanged,
    OrientationUnknown,
    SentinelMissing,
    SentinelMismatch,
    ExchangeFailed,
    IoFailed,
}

impl AgentError {
    pub fn code(self) -> &'static str {
        match self {
            Self::ArgsInvalid => "ARGS_INVALID",
            Self::IdsInvalid => "IDS_INVALID",
            Self::IdentityInvalid => "IDENTITY_INVALID",
            Self::DataRootMissing => "DATA_ROOT_MISSING",
            Self::ServerMissing => "SERVER_MISSING",
            Self::StageMissing => "STAGE_MISSING",
            Self::StageUnsafe => "STAGE_UNSAFE",
            Self::JournalMissing => "JOURNAL_MISSING",
            Self::JournalInvalid => "JOURNAL_INVALID",
            Self::JournalLocked => "JOURNAL_LOCKED",
            Self::CandidateExists => "CANDIDATE_EXISTS",
            Self::CandidateUnsafe => "CANDIDATE_UNSAFE",
            Self::CandidateLimit => "CANDIDATE_LIMIT",
            Self::SourceUnsafe => "SOURCE_UNSAFE",
            Self::SymlinkRejected => "SYMLINK_REJECTED",
            Self::NotPrepared => "NOT_PREPARED",
            Self::NotExchanged => "NOT_EXCHANGED",
            Self::OrientationUnknown => "ORIENTATION_UNKNOWN",
            Self::SentinelMissing => "SENTINEL_MISSING",
            Self::SentinelMismatch => "SENTINEL_MISMATCH",
            Self::ExchangeFailed => "EXCHANGE_FAILED",
            Self::IoFailed => "IO_FAILED",
        }
    }
}

pub fn run(request: &AgentRequest) -> Result<AgentReceipt, AgentError> {
    request
        .deadline
        .checked_duration_since(Instant::now())
        .ok_or(AgentError::IoFailed)?;
    if !is_canonical_uuid_v4(&request.server_id)
        || !is_canonical_uuid_v4(&request.restore_id)
        || request.attempt == 0
    {
        return Err(AgentError::IdsInvalid);
    }
    let data_root = open_dir(&request.data_root).map_err(|_| AgentError::DataRootMissing)?;
    let server = request.data_root.join(&request.server_id);
    ensure_real_dir(&server).map_err(|_| AgentError::ServerMissing)?;
    ensure_real_dir(&request.journal_root).map_err(|_| AgentError::JournalMissing)?;
    let restore_dir = request.journal_root.join("restore");
    fs::create_dir_all(&restore_dir).map_err(|_| AgentError::JournalMissing)?;
    fs::set_permissions(&restore_dir, fs::Permissions::from_mode(0o700))
        .map_err(|_| AgentError::JournalMissing)?;
    let journal_dir = restore_dir.join(&request.restore_id);
    fs::create_dir_all(&journal_dir).map_err(|_| AgentError::JournalMissing)?;
    fs::set_permissions(&journal_dir, fs::Permissions::from_mode(0o700))
        .map_err(|_| AgentError::JournalMissing)?;
    ensure_real_dir(&journal_dir).map_err(|_| AgentError::JournalMissing)?;
    let lock_path = journal_dir.join("agent.lock");
    let _lock = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|_| AgentError::JournalMissing)?;
    // SAFETY: the journal lock file is an owned regular file and flock only
    // changes its advisory lock state.
    if unsafe { libc::flock(_lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(AgentError::JournalLocked);
    }
    let journal_path = journal_dir.join("journal.json");
    match request.verb {
        AgentVerb::Prepare => prepare(request, &data_root, &server, &journal_dir, &journal_path),
        AgentVerb::Exchange => exchange(request, &data_root, &journal_path),
        AgentVerb::Inspect => inspect(request, &data_root, &journal_path),
        AgentVerb::Rollback => rollback(request, &data_root, &journal_path),
        AgentVerb::CleanupSentinel => cleanup_sentinel(request, &server, &journal_path),
    }
}

fn prepare(
    request: &AgentRequest,
    _data_root: &File,
    server: &Path,
    journal_dir: &Path,
    journal_path: &Path,
) -> Result<AgentReceipt, AgentError> {
    if journal_path.exists() {
        let journal = read_journal(journal_path)?;
        if journal.phase == "PREPARED" || journal.phase == "EXCHANGED" {
            let status = if journal.phase == "EXCHANGED" {
                "EXCHANGED"
            } else {
                "PREPARED"
            };
            return Ok(receipt(request, &journal, status, "prepare"));
        }
        return Err(AgentError::CandidateExists);
    }
    let live = fs::symlink_metadata(server).map_err(|_| AgentError::ServerMissing)?;
    if live.file_type().is_symlink() || !live.is_dir() {
        return Err(AgentError::SourceUnsafe);
    }
    let candidate_dir = candidate_dir(request)?;
    if candidate_dir.exists() {
        return Err(AgentError::CandidateExists);
    }
    fs::create_dir_all(&candidate_dir).map_err(|_| AgentError::IoFailed)?;
    let mut counter = CopyCounter::default();
    copy_tree(
        server,
        &candidate_dir,
        true,
        true,
        0,
        &mut counter,
        request.deadline,
    )?;
    let stage_world = request.stage_root.join("world");
    copy_tree(
        &stage_world,
        &candidate_dir.join("world"),
        false,
        false,
        0,
        &mut counter,
        request.deadline,
    )
    .map_err(|_| AgentError::StageMissing)?;
    let source_datapacks = server.join("world").join("datapacks");
    if source_datapacks.is_dir() {
        copy_tree(
            &source_datapacks,
            &candidate_dir.join("world").join("datapacks"),
            false,
            false,
            0,
            &mut counter,
            request.deadline,
        )?;
    }
    if !candidate_dir.join("world").join("level.dat").is_file() {
        return Err(AgentError::StageUnsafe);
    }
    let live_sentinel = format!(
        "{SENTINEL_PREFIX}{}",
        derived_uuid(&format!("{}:{}:live", request.restore_id, request.attempt))
    );
    let candidate_sentinel = format!("{SENTINEL_PREFIX}{}", request.restore_id);
    create_sentinel(&server.join(&live_sentinel))?;
    create_sentinel(&candidate_dir.join(&candidate_sentinel))?;
    let live_meta = fs::symlink_metadata(server).map_err(|_| AgentError::IoFailed)?;
    let candidate_meta = fs::symlink_metadata(&candidate_dir).map_err(|_| AgentError::IoFailed)?;
    let live_sentinel_meta =
        fs::symlink_metadata(server.join(&live_sentinel)).map_err(|_| AgentError::IoFailed)?;
    let candidate_sentinel_meta = fs::symlink_metadata(candidate_dir.join(&candidate_sentinel))
        .map_err(|_| AgentError::IoFailed)?;
    let journal = Journal {
        version: 1,
        server_id: request.server_id.clone(),
        restore_id: request.restore_id.clone(),
        attempt: request.attempt,
        phase: "PREPARED".into(),
        live_device: live_meta.dev(),
        live_inode: live_meta.ino(),
        candidate_device: candidate_meta.dev(),
        candidate_inode: candidate_meta.ino(),
        live_sentinel,
        candidate_sentinel,
        live_sentinel_inode: live_sentinel_meta.ino(),
        candidate_sentinel_inode: candidate_sentinel_meta.ino(),
    };
    write_journal(journal_dir, &journal)?;
    Ok(receipt(request, &journal, "PREPARED", "prepare"))
}

fn exchange(
    request: &AgentRequest,
    data_root: &File,
    journal_path: &Path,
) -> Result<AgentReceipt, AgentError> {
    let mut journal = read_journal(journal_path)?;
    let server = request.data_root.join(&request.server_id);
    let candidate = candidate_dir(request)?;
    let state = orientation(&journal, &server, &candidate)?;
    if state == "EXCHANGED" {
        if journal.phase != "EXCHANGED" {
            journal.phase = "EXCHANGED".into();
            write_journal(
                journal_path.parent().ok_or(AgentError::JournalMissing)?,
                &journal,
            )?;
        }
        return Ok(receipt(request, &journal, "EXCHANGED", "exchange"));
    }
    if state != "PREPARED" || journal.phase != "PREPARED" {
        return Err(AgentError::NotPrepared);
    }
    let server_relative =
        RelativePath::parse(&request.server_id).map_err(|_| AgentError::IdsInvalid)?;
    let candidate_relative = RelativePath::parse(&format!(
        ".minepanel-ops/restore/{}/candidate",
        request.restore_id
    ))
    .map_err(|_| AgentError::CandidateUnsafe)?;
    rename_exchange(data_root.as_fd(), &server_relative, &candidate_relative)
        .map_err(|_| AgentError::ExchangeFailed)?;
    fsync_parent(data_root, &server_relative)?;
    fsync_parent(data_root, &candidate_relative)?;
    if orientation(&journal, &server, &candidate)? != "EXCHANGED" {
        return Err(AgentError::OrientationUnknown);
    }
    journal.phase = "EXCHANGED".into();
    write_journal(
        journal_path.parent().ok_or(AgentError::JournalMissing)?,
        &journal,
    )?;
    Ok(receipt(request, &journal, "SWAPPED", "exchange"))
}

fn inspect(
    request: &AgentRequest,
    _data_root: &File,
    journal_path: &Path,
) -> Result<AgentReceipt, AgentError> {
    let journal = read_journal(journal_path)?;
    let server = request.data_root.join(&request.server_id);
    let candidate = candidate_dir(request)?;
    let phase = orientation(&journal, &server, &candidate)?;
    let mut view = journal;
    view.phase = phase.into();
    Ok(receipt(request, &view, phase, "inspect"))
}

fn orientation(
    journal: &Journal,
    server: &Path,
    candidate: &Path,
) -> Result<&'static str, AgentError> {
    let live = fs::symlink_metadata(server).map_err(|_| AgentError::ServerMissing)?;
    let candidate = fs::symlink_metadata(candidate).map_err(|_| AgentError::CandidateUnsafe)?;
    if live.dev() == journal.live_device
        && live.ino() == journal.live_inode
        && candidate.dev() == journal.candidate_device
        && candidate.ino() == journal.candidate_inode
    {
        Ok("PREPARED")
    } else if live.dev() == journal.candidate_device
        && live.ino() == journal.candidate_inode
        && candidate.dev() == journal.live_device
        && candidate.ino() == journal.live_inode
    {
        Ok("EXCHANGED")
    } else {
        Err(AgentError::OrientationUnknown)
    }
}

fn rollback(
    request: &AgentRequest,
    data_root: &File,
    journal_path: &Path,
) -> Result<AgentReceipt, AgentError> {
    let mut journal = read_journal(journal_path)?;
    if journal.phase == "ROLLED_BACK" {
        return Ok(receipt(request, &journal, "ROLLED_BACK", "rollback"));
    }
    let server = request.data_root.join(&request.server_id);
    let candidate = candidate_dir(request)?;
    let state = orientation(&journal, &server, &candidate)?;
    if state == "PREPARED" {
        journal.phase = "ROLLED_BACK".into();
        write_journal(
            journal_path.parent().ok_or(AgentError::JournalMissing)?,
            &journal,
        )?;
        return Ok(receipt(request, &journal, "ROLLED_BACK", "rollback"));
    }
    if state != "EXCHANGED" {
        return Err(AgentError::OrientationUnknown);
    }
    let server_relative =
        RelativePath::parse(&request.server_id).map_err(|_| AgentError::IdsInvalid)?;
    let candidate_relative = RelativePath::parse(&format!(
        ".minepanel-ops/restore/{}/candidate",
        request.restore_id
    ))
    .map_err(|_| AgentError::CandidateUnsafe)?;
    rename_exchange(data_root.as_fd(), &server_relative, &candidate_relative)
        .map_err(|_| AgentError::ExchangeFailed)?;
    fsync_parent(data_root, &server_relative)?;
    fsync_parent(data_root, &candidate_relative)?;
    if orientation(&journal, &server, &candidate)? != "PREPARED" {
        return Err(AgentError::OrientationUnknown);
    }
    journal.phase = "ROLLED_BACK".into();
    write_journal(
        journal_path.parent().ok_or(AgentError::JournalMissing)?,
        &journal,
    )?;
    Ok(receipt(request, &journal, "ROLLED_BACK", "rollback"))
}

fn cleanup_sentinel(
    request: &AgentRequest,
    server: &Path,
    journal_path: &Path,
) -> Result<AgentReceipt, AgentError> {
    let journal = read_journal(journal_path)?;
    let (name, inode) = if journal.phase == "ROLLED_BACK" {
        (&journal.live_sentinel, journal.live_sentinel_inode)
    } else {
        (
            &journal.candidate_sentinel,
            journal.candidate_sentinel_inode,
        )
    };
    let sentinel = server.join(name);
    let meta = fs::symlink_metadata(&sentinel).map_err(|_| AgentError::SentinelMissing)?;
    if meta.file_type().is_symlink() || meta.ino() != inode {
        return Err(AgentError::SentinelMismatch);
    }
    let receipt_path = journal_path
        .parent()
        .ok_or(AgentError::JournalMissing)?
        .join("cleanup.json");
    write_receipt(&receipt_path, &journal, "CLEANED", "cleanup-sentinel")?;
    fs::remove_file(&sentinel).map_err(|_| AgentError::IoFailed)?;
    Ok(receipt(request, &journal, "CLEANED", "cleanup-sentinel"))
}

fn candidate_dir(request: &AgentRequest) -> Result<PathBuf, AgentError> {
    Ok(request
        .data_root
        .join(".minepanel-ops")
        .join("restore")
        .join(&request.restore_id)
        .join("candidate"))
}

fn receipt(
    request: &AgentRequest,
    journal: &Journal,
    status: &'static str,
    verb: &'static str,
) -> AgentReceipt {
    AgentReceipt {
        version: 1,
        verb,
        server_id: journal.server_id.clone(),
        restore_id: journal.restore_id.clone(),
        status,
        phase: journal.phase.clone(),
        attempt: request.attempt,
        live_device: journal.live_device,
        live_inode: journal.live_inode,
        candidate_device: journal.candidate_device,
        candidate_inode: journal.candidate_inode,
        live_sentinel: journal.live_sentinel.clone(),
        candidate_sentinel: journal.candidate_sentinel.clone(),
    }
}

#[derive(Default)]
struct CopyCounter {
    bytes: u64,
    entries: u64,
}

fn copy_tree(
    source: &Path,
    destination: &Path,
    skip_world: bool,
    skip_live_transients: bool,
    depth: usize,
    counter: &mut CopyCounter,
    deadline: Instant,
) -> Result<(), AgentError> {
    if Instant::now() >= deadline {
        return Err(AgentError::IoFailed);
    }
    let meta = fs::symlink_metadata(source).map_err(|_| AgentError::SourceUnsafe)?;
    if meta.file_type().is_symlink() {
        return Err(AgentError::SymlinkRejected);
    }
    if meta.is_dir() {
        fs::create_dir_all(destination).map_err(|_| AgentError::IoFailed)?;
        for entry in fs::read_dir(source).map_err(|_| AgentError::IoFailed)? {
            let entry = entry.map_err(|_| AgentError::IoFailed)?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if skip_live_transients && depth == 0 && name.starts_with(SENTINEL_PREFIX) {
                continue;
            }
            if skip_world && depth == 0 && name == "world" {
                continue;
            }
            if skip_live_transients
                && depth == 0
                && (name == "session.lock" || name == "journal.json" || name == "cleanup.json")
            {
                continue;
            }
            copy_tree(
                &entry.path(),
                &destination.join(&name),
                skip_world,
                skip_live_transients,
                depth + 1,
                counter,
                deadline,
            )?;
        }
        return Ok(());
    }
    if !meta.is_file() {
        return Err(AgentError::SourceUnsafe);
    }
    if meta.len() > MAX_CANDIDATE_FILE_BYTES {
        return Err(AgentError::CandidateLimit);
    }
    counter.bytes = counter.bytes.saturating_add(meta.len());
    counter.entries = counter.entries.saturating_add(1);
    if counter.bytes > MAX_CANDIDATE_BYTES || counter.entries > MAX_CANDIDATE_ENTRIES {
        return Err(AgentError::CandidateLimit);
    }
    let mut input = File::open(source).map_err(|_| AgentError::IoFailed)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(destination)
        .map_err(|_| AgentError::IoFailed)?;
    io::copy(&mut input, &mut output).map_err(|_| AgentError::IoFailed)?;
    output.sync_all().map_err(|_| AgentError::IoFailed)?;
    Ok(())
}

fn create_sentinel(path: &Path) -> Result<(), AgentError> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| AgentError::CandidateExists)?;
    file.write_all(b"minepanel restore sentinel\n")
        .map_err(|_| AgentError::IoFailed)?;
    file.sync_all().map_err(|_| AgentError::IoFailed)?;
    Ok(())
}

fn ensure_real_dir(path: &Path) -> Result<(), AgentError> {
    let meta = fs::symlink_metadata(path).map_err(|_| AgentError::IoFailed)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(AgentError::SourceUnsafe);
    }
    Ok(())
}

fn open_dir(path: &Path) -> io::Result<File> {
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a directory",
        ));
    }
    File::open(path)
}

fn read_journal(path: &Path) -> Result<Journal, AgentError> {
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(16 * 1024).read_to_end(&mut bytes))
        .map_err(|_| AgentError::JournalMissing)?;
    let journal: Journal =
        serde_json::from_slice(&bytes).map_err(|_| AgentError::JournalInvalid)?;
    if journal.version != 1
        || !is_canonical_uuid_v4(&journal.server_id)
        || !is_canonical_uuid_v4(&journal.restore_id)
        || journal.attempt == 0
    {
        return Err(AgentError::JournalInvalid);
    }
    Ok(journal)
}

fn write_journal(directory: &Path, journal: &Journal) -> Result<(), AgentError> {
    write_atomic(&directory.join("journal.json"), journal)
}

fn write_receipt(
    path: &Path,
    journal: &Journal,
    status: &str,
    verb: &str,
) -> Result<(), AgentError> {
    #[derive(Serialize)]
    struct Receipt<'a> {
        version: u8,
        status: &'a str,
        verb: &'a str,
        restore_id: &'a str,
        attempt: u64,
        live_inode: u64,
        candidate_inode: u64,
    }
    write_atomic(
        path,
        &Receipt {
            version: 1,
            status,
            verb,
            restore_id: &journal.restore_id,
            attempt: journal.attempt,
            live_inode: journal.live_inode,
            candidate_inode: journal.candidate_inode,
        },
    )
}

fn write_atomic(path: &Path, value: &impl Serialize) -> Result<(), AgentError> {
    let bytes = serde_json::to_vec(value).map_err(|_| AgentError::JournalInvalid)?;
    if bytes.len() > 16 * 1024 {
        return Err(AgentError::JournalInvalid);
    }
    let temp = path.with_extension("tmp");
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&temp)
        .map_err(|_| AgentError::IoFailed)?;
    file.write_all(&bytes).map_err(|_| AgentError::IoFailed)?;
    file.sync_all().map_err(|_| AgentError::IoFailed)?;
    fs::rename(&temp, path).map_err(|_| AgentError::IoFailed)?;
    let parent = path.parent().ok_or(AgentError::IoFailed)?;
    File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|_| AgentError::IoFailed)?;
    Ok(())
}

fn derived_uuid(seed: &str) -> String {
    let digest = Sha256::digest(seed.as_bytes());
    let hex = format!("{:x}", digest);
    format!(
        "{}-{}-4{}-8{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[13..16],
        &hex[17..20],
        &hex[20..32]
    )
}

fn fsync_parent(root: &File, relative: &RelativePath) -> Result<(), AgentError> {
    let joined = relative.joined();
    if let Some((parent, _)) = joined.rsplit_once('/') {
        let parent = RelativePath::parse(parent).map_err(|_| AgentError::IoFailed)?;
        let fd = crate::paths::open_beneath(
            root.as_fd(),
            &parent,
            libc::O_RDONLY | libc::O_DIRECTORY,
            0,
        )
        .map_err(|_| AgentError::IoFailed)?;
        File::from(fd)
            .sync_all()
            .map_err(|_| AgentError::IoFailed)?;
    } else {
        root.sync_all().map_err(|_| AgentError::IoFailed)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    struct Fixture {
        root: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let root =
                std::env::temp_dir().join(format!("fs-helper-agent-{}-{id}", std::process::id()));
            fs::create_dir_all(root.join("data")).expect("data");
            fs::create_dir_all(root.join("journal")).expect("journal");
            fs::create_dir_all(root.join("stage")).expect("stage");
            Self { root }
        }

        fn request(&self, verb: AgentVerb) -> AgentRequest {
            AgentRequest {
                verb,
                server_id: "11111111-1111-4111-8111-111111111111".into(),
                restore_id: "22222222-2222-4222-8222-222222222222".into(),
                attempt: 1,
                data_root: self.root.join("data"),
                journal_root: self.root.join("journal"),
                stage_root: self
                    .root
                    .join("stage/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"),
                deadline: Instant::now() + std::time::Duration::from_secs(30),
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn seed(fixture: &Fixture) {
        let server = fixture
            .root
            .join("data/11111111-1111-4111-8111-111111111111");
        fs::create_dir_all(server.join("world/datapacks")).expect("world");
        fs::write(server.join("world/level.dat"), b"old").expect("level");
        fs::write(server.join("server.properties"), b"props").expect("props");
        fs::write(server.join("world/session.lock"), b"lock").expect("lock");
        let stage = fixture.root.join(
            "stage/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/world",
        );
        fs::create_dir_all(&stage).expect("stage world");
        fs::write(stage.join("level.dat"), b"new").expect("new level");
        fs::create_dir_all(stage.join("nested")).expect("nested");
        fs::write(
            stage.join("nested/.minepanel-restore-sentinel-user-data"),
            b"nested data",
        )
        .expect("nested sentinel data");
        fs::create_dir_all(fixture.root.join("journal")).expect("journal slice");
    }

    #[test]
    fn prepare_exchange_inspect_rollback_and_cleanup_are_one_shot() {
        let fixture = Fixture::new();
        seed(&fixture);
        let prepared = run(&fixture.request(AgentVerb::Prepare)).expect("prepare");
        assert_eq!(prepared.status, "PREPARED");
        let server = fixture
            .root
            .join("data/11111111-1111-4111-8111-111111111111");
        let candidate = fixture
            .root
            .join("data/.minepanel-ops/restore/22222222-2222-4222-8222-222222222222/candidate");
        assert!(server.join(&prepared.live_sentinel).is_file());
        assert!(candidate.join(&prepared.candidate_sentinel).is_file());
        assert_eq!(fs::read(server.join("world/level.dat")).unwrap(), b"old");
        assert_eq!(fs::read(candidate.join("world/level.dat")).unwrap(), b"new");
        assert_eq!(
            fs::read(candidate.join("world/nested/.minepanel-restore-sentinel-user-data")).unwrap(),
            b"nested data"
        );
        assert_eq!(
            fs::read_dir(candidate.join("world/datapacks"))
                .unwrap()
                .count(),
            0
        );

        let first = run(&fixture.request(AgentVerb::Exchange)).expect("exchange");
        assert_eq!(first.status, "SWAPPED");
        assert_eq!(fs::read(server.join("world/level.dat")).unwrap(), b"new");
        assert_eq!(fs::read(candidate.join("world/level.dat")).unwrap(), b"old");
        let again = run(&fixture.request(AgentVerb::Exchange)).expect("idempotent exchange");
        assert_eq!(again.status, "EXCHANGED");
        let inspected = run(&fixture.request(AgentVerb::Inspect)).expect("inspect");
        assert_eq!(inspected.phase, "EXCHANGED");

        let rollback = run(&fixture.request(AgentVerb::Rollback)).expect("rollback");
        assert_eq!(rollback.status, "ROLLED_BACK");
        assert_eq!(fs::read(server.join("world/level.dat")).unwrap(), b"old");
        assert_eq!(fs::read(candidate.join("world/level.dat")).unwrap(), b"new");
        let second = run(&fixture.request(AgentVerb::Rollback)).expect("idempotent rollback");
        assert_eq!(second.status, "ROLLED_BACK");
        let cleanup = run(&fixture.request(AgentVerb::CleanupSentinel)).expect("cleanup");
        assert_eq!(cleanup.status, "CLEANED");
        assert!(!server.join(&prepared.live_sentinel).exists());
    }

    #[test]
    fn prepare_copies_non_world_data_and_retains_datapacks() {
        let fixture = Fixture::new();
        seed(&fixture);
        let server = fixture
            .root
            .join("data/11111111-1111-4111-8111-111111111111");
        fs::write(server.join("world/datapacks/keep.zip"), b"datapack").expect("datapack");
        run(&fixture.request(AgentVerb::Prepare)).expect("prepare");
        let candidate = fixture
            .root
            .join("data/.minepanel-ops/restore/22222222-2222-4222-8222-222222222222/candidate");
        assert_eq!(
            fs::read(candidate.join("server.properties")).unwrap(),
            b"props"
        );
        assert_eq!(
            fs::read(candidate.join("world/datapacks/keep.zip")).unwrap(),
            b"datapack"
        );
        assert!(!candidate.join("world/session.lock").exists());
    }

    #[test]
    fn rollback_reconciles_a_prepared_tree_without_reversing_anything() {
        let fixture = Fixture::new();
        seed(&fixture);
        run(&fixture.request(AgentVerb::Prepare)).expect("prepare");
        let server = fixture
            .root
            .join("data/11111111-1111-4111-8111-111111111111");
        let rolled = run(&fixture.request(AgentVerb::Rollback)).expect("rollback prepared");
        assert_eq!(rolled.status, "ROLLED_BACK");
        assert_eq!(fs::read(server.join("world/level.dat")).unwrap(), b"old");
    }

    #[test]
    fn exchange_reconciles_a_journal_left_before_the_phase_write() {
        let fixture = Fixture::new();
        seed(&fixture);
        run(&fixture.request(AgentVerb::Prepare)).expect("prepare");
        run(&fixture.request(AgentVerb::Exchange)).expect("exchange");
        let journal_path = fixture
            .root
            .join("journal/restore/22222222-2222-4222-8222-222222222222/journal.json");
        let mut journal: serde_json::Value =
            serde_json::from_slice(&fs::read(&journal_path).expect("journal")).expect("json");
        journal["phase"] = serde_json::Value::from("PREPARED");
        fs::write(&journal_path, serde_json::to_vec(&journal).expect("json")).expect("journal");
        let reconciled = run(&fixture.request(AgentVerb::Exchange)).expect("reconcile");
        assert_eq!(reconciled.status, "EXCHANGED");
        let server = fixture
            .root
            .join("data/11111111-1111-4111-8111-111111111111");
        assert_eq!(fs::read(server.join("world/level.dat")).unwrap(), b"new");
    }

    #[test]
    fn exchange_refuses_an_unknown_inode_orientation() {
        let fixture = Fixture::new();
        seed(&fixture);
        run(&fixture.request(AgentVerb::Prepare)).expect("prepare");
        let journal_path = fixture
            .root
            .join("journal/restore/22222222-2222-4222-8222-222222222222/journal.json");
        let mut journal: serde_json::Value =
            serde_json::from_slice(&fs::read(&journal_path).expect("journal")).expect("json");
        journal["candidate_inode"] = serde_json::Value::from(1_u64);
        fs::write(&journal_path, serde_json::to_vec(&journal).expect("json")).expect("journal");
        assert_eq!(
            run(&fixture.request(AgentVerb::Exchange)).unwrap_err(),
            AgentError::OrientationUnknown
        );
    }
}
