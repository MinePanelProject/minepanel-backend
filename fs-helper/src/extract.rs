use std::collections::HashMap;
use std::ffi::CString;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::fd::{AsFd, AsRawFd};
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::time::Instant;

use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};

use crate::manifest::{parse_manifest_bytes, ManifestV1, EXCLUSION_POLICY, MANIFEST_VERSION};
use crate::paths::{open_beneath, open_beneath_with, PathError, RelativePath};
use crate::protocol::{is_canonical_uuid_v4, HARD_ARCHIVE_BYTES, HARD_ENTRIES, HARD_FILE_BYTES};
use crate::stage::{self, StageError};
use crate::verify::MANIFEST_MAX_BYTES;

pub const MAX_RAW_BYTES: u64 = 31_000_000_000;
pub const MAX_HEADERS: u64 = 200_000;
pub const MAX_PATH_BYTES: usize = 2_048;
pub const MAX_COMPONENTS: usize = 64;
pub const MAX_LONG_NAME_BYTES: usize = 2_049;
pub const MAX_EXTENSION_PAYLOAD: u64 = 8 * 1024 * 1024 * 1024;
pub const DEFAULT_DEADLINE_SECONDS: u64 = 1_800;

const BLOCK_BYTES: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtractError {
    IdsInvalid,
    ReceiptInvalid,
    ArchiveMissing,
    ManifestMissing,
    ArchiveNotRegular,
    ManifestNotRegular,
    ArchiveChanged,
    ManifestChanged,
    ArchiveOversize,
    ManifestOversize,
    ArchiveHashMismatch,
    ManifestHashMismatch,
    ManifestInvalid,
    ManifestMismatch,
    RawOversize,
    PayloadOversize,
    EntryLimit,
    HeaderLimit,
    FileOversize,
    PathInvalid,
    DuplicatePath,
    ParentConflict,
    UnsupportedEntry,
    LongNameInvalid,
    LongNameMissing,
    ArchiveTruncated,
    ArchiveTrailingData,
    HeaderInvalid,
    MissingLevelDat,
    DeadlineExceeded,
    QuotaProfileUnavailable,
    QuotaExceeded,
    Stage(StageError),
    IoFailed,
    CleanupFailed,
}

impl ExtractError {
    pub fn code(self) -> &'static str {
        match self {
            Self::IdsInvalid => "IDS_INVALID",
            Self::ReceiptInvalid => "RECEIPT_INVALID",
            Self::ArchiveMissing => "ARCHIVE_MISSING",
            Self::ManifestMissing => "MANIFEST_MISSING",
            Self::ArchiveNotRegular => "ARCHIVE_NOT_REGULAR",
            Self::ManifestNotRegular => "MANIFEST_NOT_REGULAR",
            Self::ArchiveChanged => "ARCHIVE_CHANGED",
            Self::ManifestChanged => "MANIFEST_CHANGED",
            Self::ArchiveOversize => "ARCHIVE_OVERSIZE",
            Self::ManifestOversize => "MANIFEST_OVERSIZE",
            Self::ArchiveHashMismatch => "ARCHIVE_HASH_MISMATCH",
            Self::ManifestHashMismatch => "MANIFEST_HASH_MISMATCH",
            Self::ManifestInvalid => "MANIFEST_INVALID",
            Self::ManifestMismatch => "MANIFEST_MISMATCH",
            Self::RawOversize => "RAW_OVERSIZE",
            Self::PayloadOversize => "PAYLOAD_OVERSIZE",
            Self::EntryLimit => "ENTRY_LIMIT",
            Self::HeaderLimit => "HEADER_LIMIT",
            Self::FileOversize => "FILE_OVERSIZE",
            Self::PathInvalid => "PATH_INVALID",
            Self::DuplicatePath => "DUPLICATE_PATH",
            Self::ParentConflict => "PARENT_CONFLICT",
            Self::UnsupportedEntry => "UNSUPPORTED_ENTRY",
            Self::LongNameInvalid => "LONG_NAME_INVALID",
            Self::LongNameMissing => "LONG_NAME_MISSING",
            Self::ArchiveTruncated => "ARCHIVE_TRUNCATED",
            Self::ArchiveTrailingData => "ARCHIVE_TRAILING_DATA",
            Self::HeaderInvalid => "HEADER_INVALID",
            Self::MissingLevelDat => "MISSING_LEVEL_DAT",
            Self::DeadlineExceeded => "DEADLINE_EXCEEDED",
            Self::QuotaProfileUnavailable => "QUOTA_PROFILE_UNAVAILABLE",
            Self::QuotaExceeded => "QUOTA_EXCEEDED",
            Self::Stage(error) => error.code(),
            Self::IoFailed => "IO_FAILED",
            Self::CleanupFailed => "CLEANUP_FAILED",
        }
    }
}

impl From<StageError> for ExtractError {
    fn from(error: StageError) -> Self {
        Self::Stage(error)
    }
}

#[derive(Debug, Clone)]
pub struct TrustedExtract {
    pub server_id: String,
    pub backup_id: String,
    pub restore_id: String,
    pub archive_sha256: String,
    pub manifest_sha256: String,
    pub archive_bytes: u64,
    pub source_bytes: u64,
    pub largest_file_bytes: u64,
    pub entries: u64,
    pub minecraft_version: String,
}

impl TrustedExtract {
    pub fn validate(&self) -> Result<(), ExtractError> {
        if !is_canonical_uuid_v4(&self.server_id)
            || !is_canonical_uuid_v4(&self.backup_id)
            || !is_canonical_uuid_v4(&self.restore_id)
        {
            return Err(ExtractError::IdsInvalid);
        }
        if !is_sha256(&self.archive_sha256)
            || !is_sha256(&self.manifest_sha256)
            || self.minecraft_version.is_empty()
            || self.minecraft_version.len() > 32
        {
            return Err(ExtractError::ReceiptInvalid);
        }
        if self.archive_bytes == 0
            || self.archive_bytes > HARD_ARCHIVE_BYTES
            || self.source_bytes > 30_000_000_000
            || self.largest_file_bytes > HARD_FILE_BYTES
            || self.entries == 0
            || self.entries > HARD_ENTRIES
        {
            return Err(ExtractError::ReceiptInvalid);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ExtractOutcome {
    pub files: u64,
    pub directories: u64,
    pub entries: u64,
    pub payload_bytes: u64,
    pub headers: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct EntryMeta {
    path: String,
    kind: EntryKind,
    size: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EntryKind {
    File,
    Directory,
}

#[derive(Debug, Default)]
struct ScanOutcome {
    files: u64,
    directories: u64,
    entries: u64,
    payload_bytes: u64,
    headers: u64,
    largest_file_bytes: u64,
    level_dat: bool,
    paths: HashMap<String, EntryKind>,
    extensions: HashMap<String, u64>,
}

struct CountingReader<R> {
    inner: R,
    count: u64,
}

impl<R: Read> CountingReader<R> {
    fn new(inner: R) -> Self {
        Self { inner, count: 0 }
    }
}

impl<R: Read> Read for CountingReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let read = self.inner.read(buffer)?;
        self.count = self.count.saturating_add(read as u64);
        if self.count > MAX_RAW_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "raw archive stream cap exceeded",
            ));
        }
        Ok(read)
    }
}

pub fn extract_pair(
    backup_root: &File,
    stage_root: &File,
    stage_root_path: &Path,
    trusted: &TrustedExtract,
    deadline: Instant,
) -> Result<ExtractOutcome, ExtractError> {
    trusted.validate()?;
    check_deadline(deadline)?;
    let stage_relative = slot_relative(&trusted.server_id, &trusted.restore_id)?;
    let min_bytes = trusted
        .source_bytes
        .saturating_add(trusted.source_bytes / 20)
        .saturating_add(1024 * 1024);
    let min_inodes = trusted.entries.saturating_add(1024);
    let profile = stage::inspect_stage(
        stage_root_path,
        stage_root,
        &stage_relative,
        min_bytes,
        min_inodes,
    )?;
    let pair = open_pair(backup_root, &trusted.server_id, &trusted.backup_id)?;
    let archive_stat = pair.0.metadata().map_err(|_| ExtractError::IoFailed)?;
    if !archive_stat.is_file() || archive_stat.nlink() != 1 {
        return Err(ExtractError::ArchiveNotRegular);
    }
    if archive_stat.len() != trusted.archive_bytes {
        return Err(ExtractError::ArchiveHashMismatch);
    }
    if archive_stat.len() > HARD_ARCHIVE_BYTES {
        return Err(ExtractError::ArchiveOversize);
    }
    let manifest = read_manifest(&pair.1)?;
    let manifest_hash = format!("{:x}", Sha256::digest(&manifest.0));
    if manifest_hash != trusted.manifest_sha256 {
        return Err(ExtractError::ManifestHashMismatch);
    }
    validate_manifest(&manifest.1, trusted)?;
    let mut archive_reader = pair.0.try_clone().map_err(|_| ExtractError::IoFailed)?;
    let archive_hash = hash_file(&mut archive_reader)?;
    if archive_hash != trusted.archive_sha256 {
        return Err(ExtractError::ArchiveHashMismatch);
    }

    let first = scan_archive(reader_from(&pair.0)?, trusted, deadline, |entry, _data| {
        validate_entry(entry, trusted)
    })?;
    if !first.level_dat {
        return Err(ExtractError::MissingLevelDat);
    }
    check_deadline(deadline)?;

    let stage_fd = open_beneath_with(
        stage_root.as_fd(),
        &stage_relative,
        libc::O_RDONLY | libc::O_DIRECTORY,
        0,
        true,
    )
    .map_err(|_| ExtractError::Stage(StageError::IoFailed))?;
    let stage_slot = File::from(stage_fd);
    let mut wrote = false;
    let second = scan_archive(reader_from(&pair.0)?, trusted, deadline, |entry, data| {
        wrote = true;
        write_entry(&stage_slot, entry, data)
    });
    let second = match second {
        Ok(value) => value,
        Err(error) => {
            if wrote {
                let cleanup =
                    stage::cleanup_stage(stage_root_path, &stage_relative, profile.identity);
                if cleanup.is_err() {
                    return Err(ExtractError::CleanupFailed);
                }
            }
            return Err(error);
        }
    };
    if first.entries != second.entries
        || first.payload_bytes != second.payload_bytes
        || first.headers != second.headers
        || first.level_dat != second.level_dat
    {
        let cleanup = stage::cleanup_stage(stage_root_path, &stage_relative, profile.identity);
        if cleanup.is_err() {
            return Err(ExtractError::CleanupFailed);
        }
        return Err(ExtractError::ArchiveChanged);
    }
    if !second.level_dat {
        return Err(ExtractError::MissingLevelDat);
    }
    if let Err(error) = stage::recheck_identity(stage_root_path, &stage_relative, profile.identity)
    {
        let cleanup = stage::cleanup_stage(stage_root_path, &stage_relative, profile.identity);
        if cleanup.is_err() {
            return Err(ExtractError::CleanupFailed);
        }
        return Err(error.into());
    }
    Ok(ExtractOutcome {
        files: second.files,
        directories: second.directories,
        entries: second.entries,
        payload_bytes: second.payload_bytes,
        headers: second.headers,
    })
}

fn slot_relative(server_id: &str, restore_id: &str) -> Result<RelativePath, ExtractError> {
    RelativePath::parse(&format!("{server_id}/{restore_id}")).map_err(|_| ExtractError::IdsInvalid)
}

fn open_pair(
    backup_root: &File,
    server_id: &str,
    backup_id: &str,
) -> Result<(File, File), ExtractError> {
    let base = format!("v1/{server_id}/{backup_id}");
    let pair = open_beneath_with(
        backup_root.as_fd(),
        &RelativePath::parse(&base).map_err(|_| ExtractError::ArchiveMissing)?,
        libc::O_RDONLY | libc::O_DIRECTORY,
        0,
        true,
    )
    .map_err(map_pair_error)?;
    let archive = open_beneath(
        pair.as_fd(),
        &RelativePath::parse("archive.tar.gz").map_err(|_| ExtractError::ArchiveMissing)?,
        libc::O_RDONLY,
        0,
    )
    .map_err(map_pair_error)?;
    let manifest = open_beneath(
        pair.as_fd(),
        &RelativePath::parse("manifest.json").map_err(|_| ExtractError::ManifestMissing)?,
        libc::O_RDONLY,
        0,
    )
    .map_err(map_pair_error)?;
    Ok((File::from(archive), File::from(manifest)))
}

fn map_pair_error(error: PathError) -> ExtractError {
    match error {
        PathError::Io(io::ErrorKind::NotFound) => ExtractError::ArchiveMissing,
        _ => ExtractError::ArchiveMissing,
    }
}

fn read_manifest(file: &File) -> Result<(Vec<u8>, ManifestV1), ExtractError> {
    let before = file.metadata().map_err(|_| ExtractError::IoFailed)?;
    if !before.is_file() || before.nlink() != 1 || before.len() > MANIFEST_MAX_BYTES {
        return Err(ExtractError::ManifestOversize);
    }
    let mut bytes = Vec::with_capacity(before.len() as usize);
    let reader = file;
    reader
        .take(MANIFEST_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ExtractError::IoFailed)?;
    let after = file.metadata().map_err(|_| ExtractError::IoFailed)?;
    if before.dev() != after.dev() || before.ino() != after.ino() || before.len() != after.len() {
        return Err(ExtractError::ManifestChanged);
    }
    if bytes.len() as u64 > MANIFEST_MAX_BYTES {
        return Err(ExtractError::ManifestOversize);
    }
    let manifest = parse_manifest_bytes(&bytes).map_err(|_| ExtractError::ManifestInvalid)?;
    Ok((bytes, manifest))
}

fn validate_manifest(manifest: &ManifestV1, trusted: &TrustedExtract) -> Result<(), ExtractError> {
    if manifest.manifest_version != MANIFEST_VERSION
        || manifest.backup_id != trusted.backup_id
        || manifest.server_id != trusted.server_id
        || manifest.version != trusted.minecraft_version
        || manifest.format != "tar.gz"
        || manifest.exclusion_policy != EXCLUSION_POLICY
        || manifest.archive_bytes != trusted.archive_bytes
        || manifest.source_bytes != trusted.source_bytes
        || manifest.largest_file_bytes != trusted.largest_file_bytes
        || manifest.entries != trusted.entries
        || manifest.sha256 != trusted.archive_sha256
    {
        return Err(ExtractError::ManifestMismatch);
    }
    Ok(())
}

fn hash_file(file: &mut File) -> Result<String, ExtractError> {
    let before = file.metadata().map_err(|_| ExtractError::IoFailed)?;
    file.seek(SeekFrom::Start(0))
        .map_err(|_| ExtractError::IoFailed)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    let mut total = 0_u64;
    loop {
        let read = file.read(&mut buffer).map_err(|_| ExtractError::IoFailed)?;
        if read == 0 {
            break;
        }
        total = total.saturating_add(read as u64);
        if total > HARD_ARCHIVE_BYTES {
            return Err(ExtractError::ArchiveOversize);
        }
        hasher.update(&buffer[..read]);
    }
    let after = file.metadata().map_err(|_| ExtractError::IoFailed)?;
    if before.dev() != after.dev()
        || before.ino() != after.ino()
        || before.len() != after.len()
        || before.mtime() != after.mtime()
        || before.mtime_nsec() != after.mtime_nsec()
    {
        return Err(ExtractError::ArchiveChanged);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn reader_from(file: &File) -> Result<GzDecoder<File>, ExtractError> {
    let mut clone = file.try_clone().map_err(|_| ExtractError::IoFailed)?;
    clone
        .seek(SeekFrom::Start(0))
        .map_err(|_| ExtractError::IoFailed)?;
    Ok(GzDecoder::new(clone))
}

fn validate_entry(entry: &EntryMeta, trusted: &TrustedExtract) -> Result<(), ExtractError> {
    if entry.size > trusted.largest_file_bytes.max(HARD_FILE_BYTES) {
        return Err(ExtractError::FileOversize);
    }
    Ok(())
}

fn scan_archive<R: Read>(
    reader: R,
    _trusted: &TrustedExtract,
    deadline: Instant,
    mut visit: impl FnMut(&EntryMeta, &mut dyn Read) -> Result<(), ExtractError>,
) -> Result<ScanOutcome, ExtractError> {
    let mut reader = CountingReader::new(reader);
    let mut outcome = ScanOutcome::default();
    let mut pending_long_name: Option<String> = None;
    loop {
        check_deadline(deadline)?;
        let Some(header) = read_block(&mut reader)? else {
            return Err(ExtractError::ArchiveTruncated);
        };
        if header.iter().all(|byte| *byte == 0) {
            let mut second = [0_u8; BLOCK_BYTES];
            let mut read = 0;
            while read < BLOCK_BYTES {
                let count = reader
                    .read(&mut second[read..])
                    .map_err(|_| ExtractError::IoFailed)?;
                if count == 0 {
                    return Err(ExtractError::ArchiveTruncated);
                }
                read += count;
            }
            if !second.iter().all(|byte| *byte == 0) {
                return Err(ExtractError::ArchiveTrailingData);
            }
            let mut trailing = [0_u8; 4096];
            loop {
                let count = reader
                    .read(&mut trailing)
                    .map_err(|_| ExtractError::IoFailed)?;
                if count == 0 {
                    break;
                }
                if trailing[..count].iter().any(|byte| *byte != 0) {
                    return Err(ExtractError::ArchiveTrailingData);
                }
            }
            if pending_long_name.is_some() {
                return Err(ExtractError::LongNameMissing);
            }
            if !outcome.level_dat {
                return Err(ExtractError::MissingLevelDat);
            }
            return Ok(outcome);
        }
        outcome.headers = outcome.headers.saturating_add(1);
        if outcome.headers > MAX_HEADERS {
            return Err(ExtractError::HeaderLimit);
        }
        let parsed = parse_header(&header)?;
        if parsed.entry_type == b'L' {
            if pending_long_name.is_some() || parsed.name != "././@LongLink" {
                return Err(ExtractError::LongNameInvalid);
            }
            if parsed.size == 0 || parsed.size > MAX_LONG_NAME_BYTES as u64 {
                return Err(ExtractError::LongNameInvalid);
            }
            let mut bytes = vec![0_u8; parsed.size as usize];
            read_exact_counted(&mut reader, &mut bytes)?;
            skip_padding(&mut reader, parsed.size)?;
            if bytes.last() != Some(&0) || bytes[..bytes.len() - 1].contains(&0) {
                return Err(ExtractError::LongNameInvalid);
            }
            let name = std::str::from_utf8(&bytes[..bytes.len() - 1])
                .map_err(|_| ExtractError::LongNameInvalid)?;
            pending_long_name = Some(normalize_path(name)?);
            continue;
        }
        if pending_long_name.is_some() && parsed.entry_type == b'L' {
            return Err(ExtractError::LongNameInvalid);
        }
        let path = if let Some(long) = pending_long_name.take() {
            long
        } else {
            normalize_path(&parsed.name)?
        };
        let kind = match parsed.entry_type {
            b'0' | 0 => EntryKind::File,
            b'5' => EntryKind::Directory,
            b'K' | b'x' | b'g' | b'1' | b'2' | b'3' | b'4' | b'6' | b'7' => {
                return Err(ExtractError::UnsupportedEntry)
            }
            _ => return Err(ExtractError::UnsupportedEntry),
        };
        if kind == EntryKind::Directory && parsed.size != 0 {
            return Err(ExtractError::UnsupportedEntry);
        }
        if kind == EntryKind::File && parsed.size > HARD_FILE_BYTES {
            return Err(ExtractError::FileOversize);
        }
        outcome.entries = outcome.entries.saturating_add(1);
        if outcome.entries > HARD_ENTRIES {
            return Err(ExtractError::EntryLimit);
        }
        match kind {
            EntryKind::Directory => {
                outcome.directories = outcome.directories.saturating_add(1);
            }
            EntryKind::File => {
                outcome.files = outcome.files.saturating_add(1);
                outcome.payload_bytes = outcome.payload_bytes.saturating_add(parsed.size);
                if outcome.payload_bytes > 30_000_000_000 {
                    return Err(ExtractError::PayloadOversize);
                }
                outcome.largest_file_bytes = outcome.largest_file_bytes.max(parsed.size);
                let extension = extension(path.as_str());
                let payload = outcome.extensions.entry(extension).or_insert(0);
                *payload = payload.saturating_add(parsed.size);
                if *payload > MAX_EXTENSION_PAYLOAD {
                    return Err(ExtractError::PayloadOversize);
                }
                if path == "world/level.dat" {
                    outcome.level_dat = true;
                }
            }
        }
        if outcome.paths.insert(path.clone(), kind).is_some() {
            return Err(ExtractError::DuplicatePath);
        }
        for ancestor in ancestors(&path) {
            if outcome.paths.get(ancestor) == Some(&EntryKind::File) {
                return Err(ExtractError::ParentConflict);
            }
        }
        let meta = EntryMeta {
            path,
            kind,
            size: parsed.size,
        };
        let mut data = (&mut reader).take(parsed.size);
        visit(&meta, &mut data)?;
        io::copy(&mut data, &mut io::sink()).map_err(|_| ExtractError::IoFailed)?;
        skip_padding(&mut reader, parsed.size)?;
        check_deadline(deadline)?;
    }
}

fn read_block<R: Read>(reader: &mut R) -> Result<Option<[u8; BLOCK_BYTES]>, ExtractError> {
    let mut block = [0_u8; BLOCK_BYTES];
    let mut first = [0_u8; 1];
    let count = reader.read(&mut first).map_err(map_read_error)?;
    if count == 0 {
        return Ok(None);
    }
    block[0] = first[0];
    reader
        .read_exact(&mut block[1..])
        .map_err(|_| ExtractError::ArchiveTruncated)?;
    Ok(Some(block))
}

fn read_exact_counted<R: Read>(reader: &mut R, bytes: &mut [u8]) -> Result<(), ExtractError> {
    reader
        .read_exact(bytes)
        .map_err(|_| ExtractError::ArchiveTruncated)
}

fn map_read_error(error: io::Error) -> ExtractError {
    if error.kind() == io::ErrorKind::InvalidData {
        ExtractError::RawOversize
    } else {
        ExtractError::IoFailed
    }
}

fn skip_padding<R: Read>(reader: &mut R, size: u64) -> Result<(), ExtractError> {
    let padding = (BLOCK_BYTES as u64 - (size % BLOCK_BYTES as u64)) % BLOCK_BYTES as u64;
    let mut bytes = [0_u8; BLOCK_BYTES];
    if padding > 0 {
        read_exact_counted(reader, &mut bytes[..padding as usize])?;
    }
    Ok(())
}

struct ParsedHeader {
    name: String,
    entry_type: u8,
    size: u64,
}

fn parse_header(header: &[u8; BLOCK_BYTES]) -> Result<ParsedHeader, ExtractError> {
    let entry_type = header[156];
    if entry_type == b'K' {
        return Err(ExtractError::UnsupportedEntry);
    }
    let ustar = &header[257..263] == b"ustar\0" && &header[263..265] == b"00";
    let gnu_long_name =
        entry_type == b'L' && &header[257..263] == b"ustar " && &header[263..265] == b" \0";
    if !ustar && !gnu_long_name {
        return Err(ExtractError::UnsupportedEntry);
    }
    let stored = parse_octal(&header[148..156]).ok_or(ExtractError::HeaderInvalid)?;
    let sum = header[..148]
        .iter()
        .chain(header[156..].iter())
        .fold(8 * 32, |total, byte| total + u64::from(*byte));
    if stored != sum {
        return Err(ExtractError::HeaderInvalid);
    }
    let name = header_string(&header[0..100])?;
    let prefix = header_string(&header[345..500])?;
    let full_name = if prefix.is_empty() {
        name
    } else {
        format!("{prefix}/{name}")
    };
    let link = header_string(&header[157..257])?;
    if header[156] != b'L' && !link.is_empty() {
        return Err(ExtractError::UnsupportedEntry);
    }
    let size = match header[156] {
        b'0' | 0 | b'5' | b'L' => {
            parse_octal(&header[124..136]).ok_or(ExtractError::HeaderInvalid)?
        }
        _ => 0,
    };
    Ok(ParsedHeader {
        name: full_name,
        entry_type: header[156],
        size,
    })
}

fn parse_octal(field: &[u8]) -> Option<u64> {
    let mut value = 0_u64;
    let mut digits = 0;
    for byte in field {
        if *byte == 0 || *byte == b' ' {
            break;
        }
        if !(b'0'..=b'7').contains(byte) {
            return None;
        }
        value = value.checked_mul(8)?.checked_add(u64::from(byte - b'0'))?;
        digits += 1;
    }
    if digits == 0 {
        Some(0)
    } else {
        Some(value)
    }
}

fn header_string(field: &[u8]) -> Result<String, ExtractError> {
    let end = field
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(field.len());
    String::from_utf8(field[..end].to_vec()).map_err(|_| ExtractError::PathInvalid)
}

fn normalize_path(path: &str) -> Result<String, ExtractError> {
    if path.is_empty() || path.len() > MAX_PATH_BYTES || path.starts_with('/') {
        return Err(ExtractError::PathInvalid);
    }
    if path.bytes().any(|byte| byte == 0 || byte == b'\\') {
        return Err(ExtractError::PathInvalid);
    }
    let components: Vec<&str> = path.split('/').collect();
    if components.len() > MAX_COMPONENTS {
        return Err(ExtractError::PathInvalid);
    }
    for component in &components {
        if component.is_empty() || *component == "." || *component == ".." || component.len() > 255
        {
            return Err(ExtractError::PathInvalid);
        }
    }
    Ok(components.join("/"))
}

fn ancestors(path: &str) -> Vec<&str> {
    let mut result = Vec::new();
    let mut end = path.len();
    while let Some(index) = path[..end].rfind('/') {
        result.push(&path[..index]);
        end = index;
    }
    result
}

fn extension(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    let extension = name.rsplit_once('.').map(|(_, ext)| ext).unwrap_or("");
    extension.to_ascii_lowercase()
}

fn extractable(path: &str) -> bool {
    path == "world"
        || (path.starts_with("world/")
            && path != "world/datapacks"
            && !path.starts_with("world/datapacks/"))
}

fn write_entry(
    stage_slot: &File,
    entry: &EntryMeta,
    data: &mut dyn Read,
) -> Result<(), ExtractError> {
    if !extractable(&entry.path) {
        return Ok(());
    }
    let relative = RelativePath::parse(&entry.path).map_err(|_| ExtractError::PathInvalid)?;
    if entry.kind == EntryKind::Directory {
        ensure_directories(stage_slot, &relative)?;
        return Ok(());
    }
    let components: Vec<String> = relative.joined().split('/').map(str::to_string).collect();
    let parent = if components.len() > 1 {
        Some(
            RelativePath::parse(&components[..components.len() - 1].join("/"))
                .map_err(|_| ExtractError::PathInvalid)?,
        )
    } else {
        None
    };
    if let Some(parent) = parent {
        ensure_directories(stage_slot, &parent)?;
    }
    let fd = open_beneath(
        stage_slot.as_fd(),
        &relative,
        libc::O_CREAT | libc::O_EXCL | libc::O_WRONLY,
        0o644,
    )
    .map_err(map_path_write_error)?;
    let mut file = File::from(fd);
    let mut remaining = entry.size;
    let mut buffer = [0_u8; 64 * 1024];
    while remaining > 0 {
        let read = data.read(&mut buffer).map_err(|_| ExtractError::IoFailed)?;
        if read == 0 {
            return Err(ExtractError::ArchiveTruncated);
        }
        let write = usize::try_from(remaining.min(read as u64)).unwrap_or(read);
        file.write_all(&buffer[..write])
            .map_err(map_io_write_error)?;
        remaining -= write as u64;
    }
    file.sync_all().map_err(map_io_write_error)?;
    Ok(())
}

fn ensure_directories(root: &File, relative: &RelativePath) -> Result<(), ExtractError> {
    let mut current = root.try_clone().map_err(|_| ExtractError::IoFailed)?;
    for component in relative.joined().split('/') {
        let one = RelativePath::parse(component).map_err(|_| ExtractError::PathInvalid)?;
        match open_beneath(current.as_fd(), &one, libc::O_PATH | libc::O_DIRECTORY, 0) {
            Ok(fd) => current = File::from(fd),
            Err(PathError::Io(io::ErrorKind::NotFound)) => {
                mkdirat(&current, component)?;
                let fd = open_beneath(current.as_fd(), &one, libc::O_PATH | libc::O_DIRECTORY, 0)
                    .map_err(|_| ExtractError::IoFailed)?;
                current = File::from(fd);
            }
            Err(_) => return Err(ExtractError::PathInvalid),
        }
    }
    Ok(())
}

fn mkdirat(parent: &File, component: &str) -> Result<(), ExtractError> {
    let name = CString::new(component).map_err(|_| ExtractError::PathInvalid)?;
    // SAFETY: parent is an opened directory fd and name is a single NUL-free
    // component; mkdirat does not follow a final symlink.
    let result = unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o755) };
    if result != 0 {
        return Err(map_io_write_error(io::Error::last_os_error()));
    }
    Ok(())
}

fn map_io_write_error(error: io::Error) -> ExtractError {
    if error.raw_os_error() == Some(libc::EDQUOT) {
        ExtractError::QuotaExceeded
    } else {
        ExtractError::IoFailed
    }
}

fn map_path_write_error(error: PathError) -> ExtractError {
    match error {
        PathError::QuotaExceeded => ExtractError::QuotaExceeded,
        _ => ExtractError::IoFailed,
    }
}

fn check_deadline(deadline: Instant) -> Result<(), ExtractError> {
    if Instant::now() >= deadline {
        return Err(ExtractError::DeadlineExceeded);
    }
    Ok(())
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    fn trusted() -> TrustedExtract {
        TrustedExtract {
            server_id: "11111111-1111-4111-8111-111111111111".into(),
            backup_id: "22222222-2222-4222-8222-222222222222".into(),
            restore_id: "33333333-3333-4333-8333-333333333333".into(),
            archive_sha256: "a".repeat(64),
            manifest_sha256: "b".repeat(64),
            archive_bytes: 1,
            source_bytes: 1,
            largest_file_bytes: 1,
            entries: 1,
            minecraft_version: "1.21.1".into(),
        }
    }

    #[derive(Clone, Copy)]
    enum RawKind {
        File,
        Directory,
        LongName,
        Symlink,
        Hardlink,
        Pax,
        LongLink,
    }

    fn octal(value: u64, width: usize) -> Vec<u8> {
        let text = format!("{value:0width$o}\0", width = width - 1);
        let mut bytes = text.into_bytes();
        bytes.truncate(width);
        while bytes.len() < width {
            bytes.insert(0, b'0');
        }
        bytes
    }

    fn header(name: &str, kind: RawKind, size: u64, link: &str) -> [u8; 512] {
        let mut block = [0_u8; 512];
        let name_bytes = name.as_bytes();
        block[..name_bytes.len()].copy_from_slice(name_bytes);
        block[100..108].copy_from_slice(&octal(0o644, 8));
        block[108..116].copy_from_slice(&octal(0, 8));
        block[116..124].copy_from_slice(&octal(0, 8));
        block[124..136].copy_from_slice(&octal(size, 12));
        block[136..148].copy_from_slice(&octal(0, 12));
        block[148..156].fill(b' ');
        block[156] = match kind {
            RawKind::File => b'0',
            RawKind::Directory => b'5',
            RawKind::LongName => b'L',
            RawKind::Symlink => b'2',
            RawKind::Hardlink => b'1',
            RawKind::Pax => b'x',
            RawKind::LongLink => b'K',
        };
        let link_bytes = link.as_bytes();
        block[157..157 + link_bytes.len()].copy_from_slice(link_bytes);
        block[257..263].copy_from_slice(b"ustar\0");
        block[263..265].copy_from_slice(b"00");
        let sum = block.iter().map(|byte| u64::from(*byte)).sum();
        block[148..156].copy_from_slice(&octal(sum, 8));
        block
    }

    fn tar_bytes(entries: &[(&str, RawKind, u64, &str, &[u8])]) -> Vec<u8> {
        let mut output = Vec::new();
        for (name, kind, size, link, data) in entries {
            output.extend_from_slice(&header(name, *kind, *size, link));
            output.extend_from_slice(data);
            let padding = (512 - (data.len() % 512)) % 512;
            output.extend(std::iter::repeat_n(0_u8, padding));
        }
        output.extend(std::iter::repeat_n(0_u8, 1024));
        output
    }

    fn scan(entries: &[(&str, RawKind, u64, &str, &[u8])]) -> Result<ScanOutcome, ExtractError> {
        scan_archive(
            Cursor::new(tar_bytes(entries)),
            &trusted(),
            Instant::now() + std::time::Duration::from_secs(30),
            |_, _| Ok(()),
        )
    }

    #[test]
    fn accepts_a_world_archive_and_ignores_non_world_payload() {
        let outcome = scan(&[
            ("world", RawKind::Directory, 0, "", b""),
            ("world/level.dat", RawKind::File, 3, "", b"abc"),
            ("server.properties", RawKind::File, 2, "", b"ok"),
        ])
        .expect("valid archive");
        assert_eq!(outcome.entries, 3);
        assert_eq!(outcome.payload_bytes, 5);
        assert!(outcome.level_dat);
    }

    #[test]
    fn rejects_traversal_absolute_and_special_entries() {
        assert_eq!(
            scan(&[("../evil", RawKind::File, 1, "", b"x")]).unwrap_err(),
            ExtractError::PathInvalid
        );
        assert_eq!(
            scan(&[("/evil", RawKind::File, 1, "", b"x")]).unwrap_err(),
            ExtractError::PathInvalid
        );
        assert_eq!(
            scan(&[("world/link", RawKind::Symlink, 0, "../outside", b"")]).unwrap_err(),
            ExtractError::UnsupportedEntry
        );
        assert_eq!(
            scan(&[("world/hard", RawKind::Hardlink, 0, "world/level.dat", b"")]).unwrap_err(),
            ExtractError::UnsupportedEntry
        );
        assert_eq!(
            scan(&[("world/pax", RawKind::Pax, 0, "", b"")]).unwrap_err(),
            ExtractError::UnsupportedEntry
        );
    }

    #[test]
    fn rejects_duplicates_parent_conflicts_and_missing_level_dat() {
        assert_eq!(
            scan(&[
                ("world/level.dat", RawKind::File, 1, "", b"a"),
                ("world/level.dat", RawKind::File, 1, "", b"b"),
            ])
            .unwrap_err(),
            ExtractError::DuplicatePath
        );
        assert_eq!(
            scan(&[
                ("world/level.dat", RawKind::File, 1, "", b"a"),
                ("world/level.dat/child", RawKind::File, 1, "", b"b"),
            ])
            .unwrap_err(),
            ExtractError::ParentConflict
        );
        assert_eq!(
            scan(&[("world/data", RawKind::File, 1, "", b"a")]).unwrap_err(),
            ExtractError::MissingLevelDat
        );
    }

    #[test]
    fn accepts_one_gnu_long_name_and_rejects_a_long_link() {
        let long_name = format!("world/{}/level.dat", "a".repeat(120));
        let payload = format!("{long_name}\0").into_bytes();
        let accepted = scan(&[
            (
                "././@LongLink",
                RawKind::LongName,
                payload.len() as u64,
                "",
                &payload,
            ),
            ("placeholder", RawKind::File, 1, "", b"x"),
            ("world/level.dat", RawKind::File, 1, "", b"y"),
        ])
        .expect("long name");
        assert_eq!(accepted.entries, 2);
        assert!(accepted.level_dat);
        let rejected = scan(&[
            ("././@LongLink", RawKind::LongLink, 1, "../evil", b"\0"),
            ("placeholder", RawKind::File, 1, "", b"x"),
        ]);
        assert_eq!(rejected.unwrap_err(), ExtractError::UnsupportedEntry);
    }

    #[test]
    fn rejects_truncated_and_trailing_payload() {
        let mut valid = tar_bytes(&[
            ("world", RawKind::Directory, 0, "", b""),
            ("world/level.dat", RawKind::File, 1, "", b"x"),
        ]);
        valid.truncate(valid.len() - 100);
        assert!(scan_archive(
            Cursor::new(valid),
            &trusted(),
            Instant::now() + std::time::Duration::from_secs(30),
            |_, _| Ok(()),
        )
        .is_err());
        let mut trailing = tar_bytes(&[("world/level.dat", RawKind::File, 1, "", b"x")]);
        trailing.extend_from_slice(b"not-zero");
        assert_eq!(
            scan_archive(
                Cursor::new(trailing),
                &trusted(),
                Instant::now() + std::time::Duration::from_secs(30),
                |_, _| Ok(()),
            )
            .unwrap_err(),
            ExtractError::ArchiveTrailingData
        );
    }

    #[test]
    fn accepts_the_archive_layout_written_by_the_slice1_writer() {
        use crate::archive::{write_server_archive, ArchiveLimits};
        use std::sync::atomic::AtomicBool;

        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "fs-helper-extract-writer-{}-{id}",
            std::process::id()
        ));
        let data_root_path = root.join("data");
        let server_id = "11111111-1111-4111-8111-111111111111";
        let world = data_root_path.join(server_id).join("world");
        std::fs::create_dir_all(&world).expect("world");
        std::fs::write(world.join("level.dat"), b"level").expect("level");
        std::fs::write(
            world.join(format!("{}-region.mca", "a".repeat(120))),
            b"region",
        )
        .expect("long name");
        let archive_path = root.join("archive.tar.gz");
        let data_root = File::open(&data_root_path).expect("data root");
        let output = File::create(&archive_path).expect("archive");
        let outcome = write_server_archive(
            &data_root,
            server_id,
            ArchiveLimits {
                archive_bytes: 1_000_000,
                source_bytes: 1_000_000,
                entries: 10_000,
                file_bytes: HARD_FILE_BYTES,
                duration: std::time::Duration::from_secs(30),
            },
            1_000_000,
            output,
            &AtomicBool::new(false),
        )
        .expect("writer");
        assert!(outcome.archive_bytes > 0);
        let archive = File::open(&archive_path).expect("archive read");
        let scanned = scan_archive(
            GzDecoder::new(archive),
            &trusted(),
            Instant::now() + std::time::Duration::from_secs(30),
            |_, _| Ok(()),
        )
        .expect("writer archive scans");
        assert!(scanned.level_dat);
        assert!(scanned.entries >= 2);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn extraction_fails_closed_without_a_project_quota_profile() {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "fs-helper-extract-quota-{}-{id}",
            std::process::id()
        ));
        let stage_root_path = root.join("stage");
        let backup_root_path = root.join("backups");
        let slot = stage_root_path
            .join("11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333");
        std::fs::create_dir_all(&slot).expect("slot");
        std::fs::create_dir_all(&backup_root_path).expect("backup");
        let stage_root = File::open(&stage_root_path).expect("stage root");
        let backup_root = File::open(&backup_root_path).expect("backup root");
        let result = extract_pair(
            &backup_root,
            &stage_root,
            &stage_root_path,
            &trusted(),
            Instant::now() + std::time::Duration::from_secs(30),
        );
        match result {
            Err(ExtractError::Stage(StageError::ProfileUnavailable))
            | Err(ExtractError::QuotaProfileUnavailable) => {}
            other => panic!("expected fail-closed quota profile, got {other:?}"),
        }
        let _ = std::fs::remove_dir_all(root);
    }
}
