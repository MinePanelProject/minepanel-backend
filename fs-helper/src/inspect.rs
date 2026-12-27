//! Bounded, networkless artifact inspection for Item 14 (design §2).
//!
//! One-shot mode (`inspect`): opens the single sealed slot file (no link
//! following), rehashes it against the approved digest, streams the ZIP for
//! validation only (never extracts to disk, never expands nested archives),
//! parses the Paper `plugin.yml` or Fabric `fabric.mod.json` descriptor with a
//! safe bounded parser, cross-checks it against the supplied approval metadata
//! and prints one bounded JSON receipt line. Any refusal is final: there is no
//! fallback path.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::OpenOptions;
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use flate2::read::DeflateDecoder;
use flate2::Crc;
use sha2::{Digest, Sha256};

use crate::protocol::is_canonical_uuid_v4;

pub const MAX_JAR_BYTES: u64 = 32 * 1024 * 1024;
pub const MAX_EXPANDED_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_ENTRY_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_ZIP_ENTRIES: usize = 8_192;
pub const MAX_DESCRIPTOR_BYTES: usize = 64 * 1024;
pub const MAX_NAME_BYTES: usize = 255;
pub const MAX_YAML_KEY_LENGTH: usize = 64;
pub const DEFAULT_DEADLINE_SECONDS: u64 = 25;
pub const POLICY: &str = "extensions-inspect-v1";

const EOCD_MIN_BYTES: usize = 22;
const EOCD_COMMENT_MAX_BYTES: usize = 0xffff;
const CENTRAL_HEADER_BYTES: usize = 46;
const LOCAL_HEADER_BYTES: usize = 30;
const MAX_UINT16: usize = 0xffff;
const MAX_UINT32: u32 = 0xffff_ffff;

const LOCAL_FILE_HEADER: u32 = 0x0403_4b50;
const CENTRAL_FILE_HEADER: u32 = 0x0201_4b50;
const END_OF_CENTRAL_DIRECTORY: u32 = 0x0605_4b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY: u32 = 0x0606_4b50;

const FLAG_ENCRYPTED: u16 = 0x0001;
const FLAG_DATA_DESCRIPTOR: u16 = 0x0008;
const FLAG_STRONG_ENCRYPTION: u16 = 0x0040;
const LOCAL_ALLOWED_FLAGS: u16 = 0x0002 | 0x0004 | 0x0800;

const UNIX_MODE_MASK: u32 = 0o170000;
const UNIX_SYMLINK_MODE: u32 = 0o120000;
const UNIX_DIRECTORY_MODE: u32 = 0o040000;
const UNIX_REGULAR_MODE: u32 = 0o100000;

const DESCRIPTOR_PLUGIN_YML: &str = "plugin.yml";
const DESCRIPTOR_FABRIC_MOD_JSON: &str = "fabric.mod.json";
const MANIFEST_ENTRY_NAME: &str = "META-INF/MANIFEST.MF";
const NESTED_ARCHIVE_SUFFIXES: [&str; 2] = [".jar", ".zip"];

const PAPER_ALLOWED_KEYS: [&str; 17] = [
    "name",
    "version",
    "main",
    "api-version",
    "depend",
    "softdepend",
    "loadbefore",
    "provides",
    "description",
    "author",
    "authors",
    "website",
    "prefix",
    "commands",
    "permissions",
    "folia-supported",
    "default-permission",
];
const PAPER_REJECTED_KEYS: [&str; 4] = ["libraries", "boot", "download", "repositories"];
const FABRIC_ALLOWED_KEYS: [&str; 20] = [
    "schemaVersion",
    "id",
    "version",
    "name",
    "description",
    "environment",
    "entrypoints",
    "depends",
    "breaks",
    "recommends",
    "suggests",
    "provides",
    "mixins",
    "accessWidener",
    "icon",
    "contact",
    "license",
    "authors",
    "contributors",
    "custom",
];
const FABRIC_BASE_IDS: [&str; 4] = ["minecraft", "java", "fabricloader", "fabric"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InspectRefusal {
    SlotUnavailable,
    SlotUnsafe,
    SlotSizeMismatch,
    SlotHashMismatch,
    SlotChanged,
    ArtifactTooLarge,
    ArtifactEmpty,
    ZipEocdInvalid,
    Zip64Unsupported,
    ZipMultidisk,
    ZipEntryCap,
    ZipTruncated,
    ZipSignatureInvalid,
    ZipEncrypted,
    ZipCompressionUnsupported,
    ZipNameInvalid,
    ZipDuplicateName,
    ZipCaseCollision,
    ZipPathConflict,
    ZipUnsafeMode,
    ZipSpecialFile,
    ZipCrcMismatch,
    ZipSizeMismatch,
    ZipInflateBudget,
    ZipEntryTooLarge,
    ZipNestedArchive,
    DescriptorMissing,
    DescriptorDuplicate,
    DescriptorTooLarge,
    DescriptorInvalidUtf8,
    DescriptorInvalid,
    DescriptorUnsupported,
    DescriptorMismatch,
    ArtifactProfileMismatch,
    ArtifactIdMismatch,
    ArtifactVersionMismatch,
    ArtifactDependencyMismatch,
    ArtifactConflictMismatch,
}

impl InspectRefusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::SlotUnavailable => "SLOT_UNAVAILABLE",
            Self::SlotUnsafe => "SLOT_UNSAFE",
            Self::SlotSizeMismatch => "SLOT_SIZE_MISMATCH",
            Self::SlotHashMismatch => "SLOT_HASH_MISMATCH",
            Self::SlotChanged => "SLOT_CHANGED",
            Self::ArtifactTooLarge => "ARTIFACT_TOO_LARGE",
            Self::ArtifactEmpty => "ARTIFACT_EMPTY",
            Self::ZipEocdInvalid => "ZIP_EOCD_INVALID",
            Self::Zip64Unsupported => "ZIP64_UNSUPPORTED",
            Self::ZipMultidisk => "ZIP_MULTIDISK",
            Self::ZipEntryCap => "ZIP_ENTRY_CAP",
            Self::ZipTruncated => "ZIP_TRUNCATED",
            Self::ZipSignatureInvalid => "ZIP_SIGNATURE_INVALID",
            Self::ZipEncrypted => "ZIP_ENCRYPTED",
            Self::ZipCompressionUnsupported => "ZIP_COMPRESSION_UNSUPPORTED",
            Self::ZipNameInvalid => "ZIP_NAME_INVALID",
            Self::ZipDuplicateName => "ZIP_DUPLICATE_NAME",
            Self::ZipCaseCollision => "ZIP_CASE_COLLISION",
            Self::ZipPathConflict => "ZIP_PATH_CONFLICT",
            Self::ZipUnsafeMode => "ZIP_UNSAFE_MODE",
            Self::ZipSpecialFile => "ZIP_SPECIAL_FILE",
            Self::ZipCrcMismatch => "ZIP_CRC_MISMATCH",
            Self::ZipSizeMismatch => "ZIP_SIZE_MISMATCH",
            Self::ZipInflateBudget => "ZIP_INFLATE_BUDGET",
            Self::ZipEntryTooLarge => "ZIP_ENTRY_TOO_LARGE",
            Self::ZipNestedArchive => "ZIP_NESTED_ARCHIVE",
            Self::DescriptorMissing => "DESCRIPTOR_MISSING",
            Self::DescriptorDuplicate => "DESCRIPTOR_DUPLICATE",
            Self::DescriptorTooLarge => "DESCRIPTOR_TOO_LARGE",
            Self::DescriptorInvalidUtf8 => "DESCRIPTOR_INVALID_UTF8",
            Self::DescriptorInvalid => "DESCRIPTOR_INVALID",
            Self::DescriptorUnsupported => "DESCRIPTOR_UNSUPPORTED",
            Self::DescriptorMismatch => "DESCRIPTOR_MISMATCH",
            Self::ArtifactProfileMismatch => "ARTIFACT_PROFILE_MISMATCH",
            Self::ArtifactIdMismatch => "ARTIFACT_ID_MISMATCH",
            Self::ArtifactVersionMismatch => "ARTIFACT_VERSION_MISMATCH",
            Self::ArtifactDependencyMismatch => "ARTIFACT_DEPENDENCY_MISMATCH",
            Self::ArtifactConflictMismatch => "ARTIFACT_CONFLICT_MISMATCH",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InspectProfile {
    Paper,
    Fabric,
}

impl InspectProfile {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "paper" => Some(Self::Paper),
            "fabric" => Some(Self::Fabric),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Paper => "paper",
            Self::Fabric => "fabric",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InspectRequest {
    pub slot_path: PathBuf,
    pub sha256: String,
    pub bytes: u64,
    pub server_id: String,
    pub operation_id: String,
    pub policy: String,
    pub profile: InspectProfile,
    pub minecraft_version: String,
    pub version: String,
    pub loader_ids: Vec<String>,
    pub requires: Vec<String>,
    pub conflicts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InspectDescriptor {
    pub kind: &'static str,
    pub profile: InspectProfile,
    pub loader_ids: Vec<String>,
    pub version: String,
    pub requires: Vec<String>,
    pub conflicts: Vec<String>,
    pub entry_class: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InspectOutcome {
    pub descriptor: InspectDescriptor,
    pub zip_entries: usize,
    pub expanded_bytes: u64,
    pub descriptor_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CentralEntry {
    name: String,
    name_bytes: Vec<u8>,
    flags: u16,
    method: u16,
    crc: u32,
    compressed_size: u32,
    uncompressed_size: u32,
    external_attributes: u32,
    local_header_offset: u32,
}

pub fn parse_request(env: &dyn Fn(&str) -> Option<String>) -> Result<InspectRequest, String> {
    let slot = env("FS_INSPECT_SLOT").unwrap_or_else(|| "/inspect/artifact.jar".to_string());
    if slot.is_empty()
        || !slot.starts_with('/')
        || slot.split('/').any(|part| part == ".." || part == ".")
    {
        return Err("FS_INSPECT_SLOT is invalid".to_string());
    }
    let sha256 = required_env(env, "FS_INSPECT_SHA256")?;
    if sha256.len() != 64
        || !sha256
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err("FS_INSPECT_SHA256 is invalid".to_string());
    }
    let bytes = parse_u64(&required_env(env, "FS_INSPECT_BYTES")?)?;
    if bytes == 0 || bytes > MAX_JAR_BYTES {
        return Err("FS_INSPECT_BYTES is invalid".to_string());
    }
    let server_id = required_env(env, "FS_INSPECT_SERVER_ID")?;
    if !is_canonical_uuid_v4(&server_id) {
        return Err("FS_INSPECT_SERVER_ID is invalid".to_string());
    }
    let operation_id = required_env(env, "FS_INSPECT_OPERATION_ID")?;
    if !is_canonical_uuid_v4(&operation_id) {
        return Err("FS_INSPECT_OPERATION_ID is invalid".to_string());
    }
    let policy = required_env(env, "FS_INSPECT_POLICY")?;
    if policy != POLICY {
        return Err("FS_INSPECT_POLICY is invalid".to_string());
    }
    let profile = InspectProfile::parse(&required_env(env, "FS_INSPECT_PROFILE")?)
        .ok_or_else(|| "FS_INSPECT_PROFILE is invalid".to_string())?;
    let minecraft_version = required_env(env, "FS_INSPECT_MC_VERSION")?;
    if minecraft_version.is_empty() || minecraft_version.len() > 32 {
        return Err("FS_INSPECT_MC_VERSION is invalid".to_string());
    }
    let version = required_env(env, "FS_INSPECT_VERSION")?;
    if !is_version(&version) {
        return Err("FS_INSPECT_VERSION is invalid".to_string());
    }
    let loader_ids = parse_id_list(&required_env(env, "FS_INSPECT_LOADER_IDS")?)?;
    if loader_ids.is_empty() || !unique_folded(&loader_ids) {
        return Err("FS_INSPECT_LOADER_IDS is invalid".to_string());
    }
    let requires = parse_id_list(&env("FS_INSPECT_REQUIRES").unwrap_or_default())?;
    if !unique_folded(&requires) {
        return Err("FS_INSPECT_REQUIRES is invalid".to_string());
    }
    let conflicts = parse_id_list(&env("FS_INSPECT_CONFLICTS").unwrap_or_default())?;
    if !unique_folded(&conflicts) {
        return Err("FS_INSPECT_CONFLICTS is invalid".to_string());
    }
    Ok(InspectRequest {
        slot_path: PathBuf::from(slot),
        sha256,
        bytes,
        server_id,
        operation_id,
        policy,
        profile,
        minecraft_version,
        version,
        loader_ids,
        requires,
        conflicts,
    })
}

pub fn parse_deadline_seconds(raw: Option<String>) -> u64 {
    raw.and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0 && *value <= DEFAULT_DEADLINE_SECONDS)
        .unwrap_or(DEFAULT_DEADLINE_SECONDS)
}

fn required_env(env: &dyn Fn(&str) -> Option<String>, name: &str) -> Result<String, String> {
    match env(name) {
        Some(value) if !value.is_empty() => Ok(value),
        _ => Err(format!("{name} is required")),
    }
}

fn parse_u64(value: &str) -> Result<u64, String> {
    if value.is_empty()
        || (value != "0" && value.starts_with('0'))
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err("integer env value is invalid".to_string());
    }
    value
        .parse::<u64>()
        .map_err(|_| "integer env value is invalid".to_string())
}

fn parse_id_list(raw: &str) -> Result<Vec<String>, String> {
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    let mut ids = Vec::new();
    for part in raw.split(',') {
        if !is_loader_id(part) {
            return Err("id list is invalid".to_string());
        }
        ids.push(part.to_string());
    }
    Ok(ids)
}

fn unique_folded(ids: &[String]) -> bool {
    let mut seen = BTreeSet::new();
    ids.iter().all(|id| seen.insert(id.to_ascii_lowercase()))
}

fn is_version(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'+' | b'-'))
}

fn is_loader_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn is_fabric_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes[1..].iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'.' | b'-')
    })
}

fn is_java_class(value: &str) -> bool {
    if value.is_empty() || value.len() > 255 {
        return false;
    }
    value.split('.').all(|segment| {
        let bytes = segment.as_bytes();
        match bytes.first() {
            Some(first) if first.is_ascii_alphabetic() || *first == b'_' || *first == b'$' => bytes
                [1..]
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$')),
            _ => false,
        }
    })
}

fn is_api_version(value: &str) -> bool {
    let parts: Vec<&str> = value.split('.').collect();
    if parts.len() != 2 && parts.len() != 3 {
        return false;
    }
    parts
        .iter()
        .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

fn parse_entry_name(name_bytes: &[u8]) -> Result<String, InspectRefusal> {
    if name_bytes.is_empty() || name_bytes.len() > MAX_NAME_BYTES {
        return Err(InspectRefusal::ZipNameInvalid);
    }
    if name_bytes.iter().any(|byte| !(0x20..=0x7e).contains(byte)) {
        return Err(InspectRefusal::ZipNameInvalid);
    }
    let name = std::str::from_utf8(name_bytes).map_err(|_| InspectRefusal::ZipNameInvalid)?;
    if name.starts_with('/') || name.contains('\\') || name.contains('\0') {
        return Err(InspectRefusal::ZipNameInvalid);
    }
    let bytes = name.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(InspectRefusal::ZipNameInvalid);
    }
    let segments: Vec<&str> = name.split('/').collect();
    for (index, segment) in segments.iter().enumerate() {
        if *segment == ".." || *segment == "." {
            return Err(InspectRefusal::ZipNameInvalid);
        }
        if segment.is_empty() && index + 1 != segments.len() {
            return Err(InspectRefusal::ZipNameInvalid);
        }
    }
    Ok(name.to_string())
}

fn read_u16(buffer: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([buffer[offset], buffer[offset + 1]])
}

fn read_u32(buffer: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        buffer[offset],
        buffer[offset + 1],
        buffer[offset + 2],
        buffer[offset + 3],
    ])
}

fn parse_central_directory(buffer: &[u8]) -> Result<Vec<CentralEntry>, InspectRefusal> {
    if buffer.len() < EOCD_MIN_BYTES {
        return Err(InspectRefusal::ZipEocdInvalid);
    }
    let minimum_offset = buffer
        .len()
        .saturating_sub(EOCD_MIN_BYTES + EOCD_COMMENT_MAX_BYTES);
    let mut eocd_offset: Option<usize> = None;
    let mut offset = buffer.len() - EOCD_MIN_BYTES;
    loop {
        if read_u32(buffer, offset) == END_OF_CENTRAL_DIRECTORY {
            eocd_offset = Some(offset);
            break;
        }
        if offset == minimum_offset {
            break;
        }
        offset -= 1;
    }
    let eocd_offset = eocd_offset.ok_or(InspectRefusal::ZipEocdInvalid)?;
    let disk_number = read_u16(buffer, eocd_offset + 4);
    let central_disk = read_u16(buffer, eocd_offset + 6);
    let entries_on_disk = read_u16(buffer, eocd_offset + 8);
    let total_entries = read_u16(buffer, eocd_offset + 10);
    let central_size = read_u32(buffer, eocd_offset + 12);
    let central_offset = read_u32(buffer, eocd_offset + 16);
    let comment_length = read_u16(buffer, eocd_offset + 20);
    if disk_number != 0 || central_disk != 0 || entries_on_disk != total_entries {
        return Err(InspectRefusal::ZipMultidisk);
    }
    if usize::from(total_entries) == MAX_UINT16
        || central_size == MAX_UINT32
        || central_offset == MAX_UINT32
    {
        return Err(InspectRefusal::Zip64Unsupported);
    }
    if usize::from(total_entries) > MAX_ZIP_ENTRIES {
        return Err(InspectRefusal::ZipEntryCap);
    }
    let central_end = (central_offset as usize)
        .checked_add(central_size as usize)
        .ok_or(InspectRefusal::ZipTruncated)?;
    if central_end > eocd_offset || central_end > buffer.len() {
        return Err(InspectRefusal::ZipTruncated);
    }
    if eocd_offset + EOCD_MIN_BYTES + usize::from(comment_length) != buffer.len() {
        return Err(InspectRefusal::ZipEocdInvalid);
    }
    let mut entries = Vec::with_capacity(usize::from(total_entries));
    let mut cursor = central_offset as usize;
    for _ in 0..usize::from(total_entries) {
        if cursor + CENTRAL_HEADER_BYTES > buffer.len() || cursor >= central_end {
            return Err(InspectRefusal::ZipTruncated);
        }
        let signature = read_u32(buffer, cursor);
        if signature == ZIP64_END_OF_CENTRAL_DIRECTORY {
            return Err(InspectRefusal::Zip64Unsupported);
        }
        if signature != CENTRAL_FILE_HEADER {
            return Err(InspectRefusal::ZipSignatureInvalid);
        }
        let flags = read_u16(buffer, cursor + 8);
        let method = read_u16(buffer, cursor + 10);
        let crc = read_u32(buffer, cursor + 16);
        let compressed_size = read_u32(buffer, cursor + 20);
        let uncompressed_size = read_u32(buffer, cursor + 24);
        let name_length = usize::from(read_u16(buffer, cursor + 28));
        let extra_length = usize::from(read_u16(buffer, cursor + 30));
        let entry_comment_length = usize::from(read_u16(buffer, cursor + 32));
        let external_attributes = read_u32(buffer, cursor + 38);
        let local_header_offset = read_u32(buffer, cursor + 42);
        let name_start = cursor + CENTRAL_HEADER_BYTES;
        let entry_end = name_start
            .checked_add(name_length)
            .and_then(|value| value.checked_add(extra_length))
            .and_then(|value| value.checked_add(entry_comment_length))
            .ok_or(InspectRefusal::ZipTruncated)?;
        if entry_end > buffer.len() || entry_end > central_end {
            return Err(InspectRefusal::ZipTruncated);
        }
        if flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION) != 0 {
            return Err(InspectRefusal::ZipEncrypted);
        }
        if method != 0 && method != 8 {
            return Err(InspectRefusal::ZipCompressionUnsupported);
        }
        if compressed_size == MAX_UINT32
            || uncompressed_size == MAX_UINT32
            || local_header_offset == MAX_UINT32
        {
            return Err(InspectRefusal::Zip64Unsupported);
        }
        if local_header_offset as usize + LOCAL_HEADER_BYTES > buffer.len() {
            return Err(InspectRefusal::ZipTruncated);
        }
        let name_bytes = buffer[name_start..name_start + name_length].to_vec();
        let name = parse_entry_name(&name_bytes)?;
        entries.push(CentralEntry {
            name,
            name_bytes,
            flags,
            method,
            crc,
            compressed_size,
            uncompressed_size,
            external_attributes,
            local_header_offset,
        });
        cursor = entry_end;
    }
    if cursor != central_end {
        return Err(InspectRefusal::ZipTruncated);
    }
    Ok(entries)
}

fn validate_name_set(entries: &[CentralEntry]) -> Result<(), InspectRefusal> {
    let mut exact: BTreeSet<&str> = BTreeSet::new();
    let mut folded: BTreeSet<String> = BTreeSet::new();
    let mut files: BTreeSet<&str> = BTreeSet::new();
    let mut directories: BTreeSet<&str> = BTreeSet::new();
    for entry in entries {
        if !exact.insert(entry.name.as_str()) {
            return Err(InspectRefusal::ZipDuplicateName);
        }
        if !folded.insert(entry.name.to_ascii_lowercase()) {
            return Err(InspectRefusal::ZipCaseCollision);
        }
        let lowered = entry.name.to_ascii_lowercase();
        if NESTED_ARCHIVE_SUFFIXES
            .iter()
            .any(|suffix| lowered.ends_with(suffix))
        {
            return Err(InspectRefusal::ZipNestedArchive);
        }
        if entry.name.ends_with('/') {
            directories.insert(entry.name.as_str());
        } else {
            files.insert(entry.name.as_str());
        }
    }
    for file in &files {
        if directories.contains(format!("{file}/").as_str()) {
            return Err(InspectRefusal::ZipPathConflict);
        }
        let segments: Vec<&str> = file.split('/').collect();
        let mut prefix = String::new();
        for segment in segments.iter().take(segments.len().saturating_sub(1)) {
            prefix.push_str(segment);
            prefix.push('/');
            if files.contains(prefix.trim_end_matches('/')) {
                return Err(InspectRefusal::ZipPathConflict);
            }
        }
    }
    for directory in &directories {
        if files.contains(directory.trim_end_matches('/')) {
            return Err(InspectRefusal::ZipPathConflict);
        }
    }
    Ok(())
}

fn entry_kind(entry: &CentralEntry) -> Result<bool, InspectRefusal> {
    let upper_mode = (entry.external_attributes >> 16) & 0xffff;
    let file_type = upper_mode & UNIX_MODE_MASK;
    let permissions = upper_mode & 0o7777;
    let directory = entry.name.ends_with('/');
    if file_type == UNIX_SYMLINK_MODE {
        return Err(InspectRefusal::ZipSpecialFile);
    }
    if file_type != 0 && file_type != UNIX_REGULAR_MODE && file_type != UNIX_DIRECTORY_MODE {
        return Err(InspectRefusal::ZipSpecialFile);
    }
    if directory {
        if file_type != 0 && file_type != UNIX_DIRECTORY_MODE {
            return Err(InspectRefusal::ZipPathConflict);
        }
        if permissions & 0o7022 != 0 {
            return Err(InspectRefusal::ZipUnsafeMode);
        }
        if entry.uncompressed_size != 0 || entry.compressed_size != 0 {
            return Err(InspectRefusal::ZipPathConflict);
        }
        return Ok(true);
    }
    if file_type == UNIX_DIRECTORY_MODE {
        return Err(InspectRefusal::ZipPathConflict);
    }
    if permissions & 0o7022 != 0 || permissions & 0o111 != 0 {
        return Err(InspectRefusal::ZipUnsafeMode);
    }
    Ok(false)
}

fn validate_entries(
    buffer: &[u8],
    entries: &[CentralEntry],
    profile: InspectProfile,
) -> Result<(BTreeMap<String, Vec<u8>>, u64), InspectRefusal> {
    let mut descriptors: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut expanded_bytes: u64 = 0;
    let mut descriptor_presence: usize = 0;
    let mut seen_offsets: BTreeSet<u32> = BTreeSet::new();
    for entry in entries {
        let is_directory = entry_kind(entry)?;
        if !seen_offsets.insert(entry.local_header_offset) {
            return Err(InspectRefusal::ZipPathConflict);
        }
        let local = entry.local_header_offset as usize;
        if read_u32(buffer, local) != LOCAL_FILE_HEADER {
            return Err(InspectRefusal::ZipSignatureInvalid);
        }
        let local_flags = read_u16(buffer, local + 6);
        let local_method = read_u16(buffer, local + 8);
        let local_crc = read_u32(buffer, local + 14);
        let local_compressed_size = read_u32(buffer, local + 18);
        let local_uncompressed_size = read_u32(buffer, local + 22);
        let local_name_length = usize::from(read_u16(buffer, local + 26));
        let local_extra_length = usize::from(read_u16(buffer, local + 28));
        if local_method != entry.method {
            return Err(InspectRefusal::ZipSignatureInvalid);
        }
        if local_flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION) != 0 {
            return Err(InspectRefusal::ZipEncrypted);
        }
        if local_flags != (local_flags & (entry.flags | LOCAL_ALLOWED_FLAGS)) {
            return Err(InspectRefusal::ZipSignatureInvalid);
        }
        let local_name_start = local + LOCAL_HEADER_BYTES;
        let data_start = local_name_start + local_name_length + local_extra_length;
        if data_start > buffer.len() {
            return Err(InspectRefusal::ZipTruncated);
        }
        if buffer[local_name_start..local_name_start + local_name_length] != entry.name_bytes[..] {
            return Err(InspectRefusal::ZipSignatureInvalid);
        }
        let data_end = data_start + entry.compressed_size as usize;
        if data_end > buffer.len() {
            return Err(InspectRefusal::ZipTruncated);
        }
        if entry.flags & FLAG_DATA_DESCRIPTOR == 0 {
            if local_crc != entry.crc
                || local_compressed_size != entry.compressed_size
                || local_uncompressed_size != entry.uncompressed_size
            {
                return Err(InspectRefusal::ZipSizeMismatch);
            }
        } else if local_crc != 0 || local_compressed_size != 0 || local_uncompressed_size != 0 {
            return Err(InspectRefusal::ZipSizeMismatch);
        }
        if is_directory {
            continue;
        }
        let uncompressed_size = u64::from(entry.uncompressed_size);
        if uncompressed_size > MAX_ENTRY_BYTES {
            return Err(InspectRefusal::ZipEntryTooLarge);
        }
        if expanded_bytes + uncompressed_size > MAX_EXPANDED_BYTES {
            return Err(InspectRefusal::ZipInflateBudget);
        }
        let compressed = &buffer[data_start..data_end];
        let content: Vec<u8> = if entry.method == 0 {
            if compressed.len() as u64 != uncompressed_size {
                return Err(InspectRefusal::ZipSizeMismatch);
            }
            compressed.to_vec()
        } else {
            let limit = MAX_ENTRY_BYTES.min(uncompressed_size + 1);
            let mut decoder = DeflateDecoder::new(compressed).take(limit);
            let mut out = Vec::new();
            if decoder.read_to_end(&mut out).is_err() {
                return Err(InspectRefusal::ZipInflateBudget);
            }
            out
        };
        if content.len() as u64 != uncompressed_size {
            return Err(InspectRefusal::ZipSizeMismatch);
        }
        let mut crc = Crc::new();
        crc.update(&content);
        if crc.sum() != entry.crc {
            return Err(InspectRefusal::ZipCrcMismatch);
        }
        expanded_bytes += content.len() as u64;
        let is_descriptor_entry =
            entry.name == DESCRIPTOR_PLUGIN_YML || entry.name == DESCRIPTOR_FABRIC_MOD_JSON;
        if is_descriptor_entry || entry.name == MANIFEST_ENTRY_NAME {
            if is_descriptor_entry {
                descriptor_presence += 1;
            }
            if descriptors.contains_key(&entry.name) {
                return Err(InspectRefusal::DescriptorDuplicate);
            }
            if content.len() > MAX_DESCRIPTOR_BYTES {
                return Err(InspectRefusal::DescriptorTooLarge);
            }
            descriptors.insert(entry.name.clone(), content);
        }
    }
    if descriptor_presence > 2 {
        return Err(InspectRefusal::DescriptorDuplicate);
    }
    let _ = profile;
    Ok((descriptors, expanded_bytes))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum YamlValue {
    Scalar(String),
    Seq(Vec<YamlValue>),
    Map(BTreeMap<String, YamlValue>),
}

struct StrictYamlParser {
    lines: Vec<(usize, String)>,
    cursor: usize,
}

fn has_control_character(text: &str) -> bool {
    text.chars().any(|character| {
        let code = character as u32;
        (code <= 8) || code == 11 || code == 12 || (14..=31).contains(&code) || code == 127
    })
}

impl StrictYamlParser {
    fn new(text: &str) -> Result<Self, InspectRefusal> {
        if text.len() > MAX_DESCRIPTOR_BYTES {
            return Err(InspectRefusal::DescriptorTooLarge);
        }
        if has_control_character(text) || text.contains('\t') || text.contains('\r') {
            return Err(InspectRefusal::DescriptorInvalid);
        }
        if text.starts_with("---") || text.contains("\n---") || text.contains("\n...") {
            return Err(InspectRefusal::DescriptorUnsupported);
        }
        let mut lines = Vec::new();
        for raw in text.split('\n') {
            let mut indent = 0;
            let bytes = raw.as_bytes();
            while indent < bytes.len() && bytes[indent] == b' ' {
                indent += 1;
            }
            let trimmed = raw[indent..].trim_end();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if trimmed.starts_with('%') {
                return Err(InspectRefusal::DescriptorUnsupported);
            }
            if trimmed.starts_with('&') || trimmed.starts_with('*') || trimmed.starts_with('!') {
                return Err(InspectRefusal::DescriptorUnsupported);
            }
            if trimmed == "<<" {
                return Err(InspectRefusal::DescriptorUnsupported);
            }
            lines.push((indent, trimmed.to_string()));
        }
        if lines.is_empty() {
            return Err(InspectRefusal::DescriptorInvalid);
        }
        Ok(Self { lines, cursor: 0 })
    }

    fn parse(&mut self) -> Result<BTreeMap<String, YamlValue>, InspectRefusal> {
        let indent = self.lines[0].0;
        let value = self.parse_block(indent)?;
        if self.cursor != self.lines.len() {
            return Err(InspectRefusal::DescriptorInvalid);
        }
        match value {
            YamlValue::Map(map) => Ok(map),
            _ => Err(InspectRefusal::DescriptorInvalid),
        }
    }

    fn parse_block(&mut self, indent: usize) -> Result<YamlValue, InspectRefusal> {
        let current = self
            .lines
            .get(self.cursor)
            .ok_or(InspectRefusal::DescriptorInvalid)?;
        if current.0 < indent || current.0 != indent {
            return Err(InspectRefusal::DescriptorInvalid);
        }
        if current.1.starts_with("- ") {
            self.parse_sequence(indent)
        } else {
            self.parse_mapping(indent)
        }
    }

    fn parse_sequence(&mut self, indent: usize) -> Result<YamlValue, InspectRefusal> {
        let mut values = Vec::new();
        while let Some((line_indent, text)) = self.lines.get(self.cursor).cloned() {
            if line_indent < indent {
                break;
            }
            if line_indent > indent {
                return Err(InspectRefusal::DescriptorInvalid);
            }
            if !text.starts_with("- ") {
                break;
            }
            let remainder = text[2..].trim();
            if remainder.is_empty() {
                return Err(InspectRefusal::DescriptorInvalid);
            }
            if remainder.starts_with('[') {
                values.push(YamlValue::Seq(parse_flow_sequence(remainder)?));
                self.cursor += 1;
                continue;
            }
            if remainder.contains(": ") {
                return Err(InspectRefusal::DescriptorUnsupported);
            }
            values.push(YamlValue::Scalar(parse_scalar(remainder)?));
            self.cursor += 1;
        }
        Ok(YamlValue::Seq(values))
    }

    fn parse_mapping(&mut self, indent: usize) -> Result<YamlValue, InspectRefusal> {
        let mut map: BTreeMap<String, YamlValue> = BTreeMap::new();
        while let Some((line_indent, text)) = self.lines.get(self.cursor).cloned() {
            if line_indent < indent {
                break;
            }
            if line_indent > indent {
                return Err(InspectRefusal::DescriptorInvalid);
            }
            if text.starts_with("- ") {
                break;
            }
            if text.starts_with("? ") {
                return Err(InspectRefusal::DescriptorUnsupported);
            }
            let separator = find_mapping_separator(&text);
            if separator < 0 {
                return Err(InspectRefusal::DescriptorInvalid);
            }
            let key = text[..separator as usize].trim().to_string();
            if key.is_empty() || key.len() > MAX_YAML_KEY_LENGTH {
                return Err(InspectRefusal::DescriptorInvalid);
            }
            if !key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
            {
                return Err(InspectRefusal::DescriptorInvalid);
            }
            if key.starts_with('&') || key.starts_with('*') || key.starts_with('!') {
                return Err(InspectRefusal::DescriptorUnsupported);
            }
            if map.contains_key(&key) {
                return Err(InspectRefusal::DescriptorInvalid);
            }
            let remainder = text[separator as usize + 1..].trim().to_string();
            self.cursor += 1;
            if remainder.is_empty() {
                let next = self
                    .lines
                    .get(self.cursor)
                    .ok_or(InspectRefusal::DescriptorInvalid)?;
                if next.0 <= indent {
                    return Err(InspectRefusal::DescriptorInvalid);
                }
                let next_indent = next.0;
                let value = self.parse_block(next_indent)?;
                map.insert(key, value);
            } else if remainder.starts_with('[') {
                map.insert(key, YamlValue::Seq(parse_flow_sequence(&remainder)?));
            } else if remainder.starts_with('{')
                || remainder.starts_with('|')
                || remainder.starts_with('>')
                || remainder.starts_with('&')
                || remainder.starts_with('*')
                || remainder.starts_with('!')
            {
                return Err(InspectRefusal::DescriptorUnsupported);
            } else {
                map.insert(key, YamlValue::Scalar(parse_scalar(&remainder)?));
            }
        }
        Ok(YamlValue::Map(map))
    }
}

fn find_mapping_separator(text: &str) -> isize {
    let bytes = text.as_bytes();
    let mut quote: Option<u8> = None;
    for (index, byte) in bytes.iter().enumerate() {
        match quote {
            Some(active) => {
                if *byte == active {
                    quote = None;
                }
                continue;
            }
            None => {
                if *byte == b'\'' || *byte == b'"' {
                    quote = Some(*byte);
                    continue;
                }
                if *byte == b'#' && (index == 0 || bytes[index - 1] == b' ') {
                    return -1;
                }
                if *byte == b':' && (index + 1 == bytes.len() || bytes[index + 1] == b' ') {
                    return index as isize;
                }
            }
        }
    }
    -1
}

fn parse_flow_sequence(text: &str) -> Result<Vec<YamlValue>, InspectRefusal> {
    if !text.ends_with(']') {
        return Err(InspectRefusal::DescriptorInvalid);
    }
    let inner = text[1..text.len() - 1].trim();
    if inner.is_empty() {
        return Ok(Vec::new());
    }
    let mut values = Vec::new();
    for part in inner.split(',') {
        let token = part.trim();
        if token.is_empty() {
            return Err(InspectRefusal::DescriptorInvalid);
        }
        if token.starts_with('[')
            || token.starts_with('{')
            || token.starts_with('&')
            || token.starts_with('*')
            || token.starts_with('!')
        {
            return Err(InspectRefusal::DescriptorUnsupported);
        }
        values.push(YamlValue::Scalar(parse_scalar(token)?));
    }
    Ok(values)
}

fn parse_scalar(raw: &str) -> Result<String, InspectRefusal> {
    let value = raw.trim();
    if value.is_empty() {
        return Err(InspectRefusal::DescriptorInvalid);
    }
    if value.starts_with('\'') {
        if !value.ends_with('\'') || value.len() < 2 {
            return Err(InspectRefusal::DescriptorInvalid);
        }
        let inner = &value[1..value.len() - 1];
        if inner.contains('\'') {
            return Err(InspectRefusal::DescriptorInvalid);
        }
        return Ok(inner.to_string());
    }
    if value.starts_with('"') {
        if !value.ends_with('"') || value.len() < 2 {
            return Err(InspectRefusal::DescriptorInvalid);
        }
        let inner = &value[1..value.len() - 1];
        if inner.contains('"') || inner.contains('\\') {
            return Err(InspectRefusal::DescriptorUnsupported);
        }
        return Ok(inner.to_string());
    }
    let without_comment = match value.find(" #") {
        Some(index) => value[..index].trim_end(),
        None => value,
    };
    if without_comment.is_empty() {
        return Err(InspectRefusal::DescriptorInvalid);
    }
    if without_comment
        .bytes()
        .next()
        .is_some_and(|byte| matches!(byte, b'&' | b'*' | b'!' | b'%' | b'@' | b'`'))
    {
        return Err(InspectRefusal::DescriptorUnsupported);
    }
    Ok(without_comment.to_string())
}

fn yaml_string(map: &BTreeMap<String, YamlValue>, key: &str) -> Result<String, InspectRefusal> {
    match map.get(key) {
        Some(YamlValue::Scalar(value)) => Ok(value.clone()),
        _ => Err(InspectRefusal::DescriptorInvalid),
    }
}

fn yaml_string_list(
    map: &BTreeMap<String, YamlValue>,
    key: &str,
) -> Result<Vec<String>, InspectRefusal> {
    match map.get(key) {
        None => Ok(Vec::new()),
        Some(YamlValue::Scalar(value)) => Ok(vec![value.clone()]),
        Some(YamlValue::Seq(values)) => {
            let mut result = Vec::new();
            for value in values {
                match value {
                    YamlValue::Scalar(scalar) => result.push(scalar.clone()),
                    _ => return Err(InspectRefusal::DescriptorInvalid),
                }
            }
            Ok(result)
        }
        _ => Err(InspectRefusal::DescriptorInvalid),
    }
}

fn parse_paper_descriptor(
    text: &str,
    request: &InspectRequest,
) -> Result<InspectDescriptor, InspectRefusal> {
    let parsed = StrictYamlParser::new(text)?.parse()?;
    for key in PAPER_REJECTED_KEYS {
        if parsed.contains_key(key) {
            return Err(InspectRefusal::DescriptorUnsupported);
        }
    }
    if parsed
        .keys()
        .any(|key| !PAPER_ALLOWED_KEYS.contains(&key.as_str()))
    {
        return Err(InspectRefusal::DescriptorUnsupported);
    }
    let name = yaml_string(&parsed, "name")?;
    let version = yaml_string(&parsed, "version")?;
    let main = yaml_string(&parsed, "main")?;
    if !is_loader_id(&name) || !is_version(&version) || !is_java_class(&main) {
        return Err(InspectRefusal::DescriptorInvalid);
    }
    if let Some(api) = parsed.get("api-version") {
        let api_value = match api {
            YamlValue::Scalar(value) if is_api_version(value) => value.clone(),
            _ => return Err(InspectRefusal::DescriptorInvalid),
        };
        let minecraft = &request.minecraft_version;
        if *minecraft != api_value && !minecraft.starts_with(&format!("{api_value}.")) {
            return Err(InspectRefusal::DescriptorMismatch);
        }
    }
    let depends = yaml_string_list(&parsed, "depend")?;
    let provides = yaml_string_list(&parsed, "provides")?;
    for id in depends.iter().chain(provides.iter()) {
        if !is_loader_id(id) {
            return Err(InspectRefusal::DescriptorInvalid);
        }
    }
    let mut loader_ids = vec![name.clone()];
    loader_ids.extend(provides.iter().cloned());
    if !unique_folded(&loader_ids) {
        return Err(InspectRefusal::DescriptorInvalid);
    }
    let requires: Vec<String> = depends
        .iter()
        .filter(|id| !id.eq_ignore_ascii_case(&name))
        .cloned()
        .collect();
    Ok(InspectDescriptor {
        kind: "paper_plugin_yml",
        profile: InspectProfile::Paper,
        loader_ids,
        version,
        requires,
        conflicts: Vec::new(),
        entry_class: main,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum JsonValue {
    Null,
    Bool(bool),
    Number(String),
    String(String),
    Array(Vec<JsonValue>),
    Object(BTreeMap<String, JsonValue>),
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    cursor: usize,
}

impl<'a> JsonParser<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            bytes: text.as_bytes(),
            cursor: 0,
        }
    }

    fn skip_whitespace(&mut self) {
        while let Some(byte) = self.bytes.get(self.cursor) {
            if matches!(byte, b' ' | b'\t' | b'\n' | b'\r') {
                self.cursor += 1;
            } else {
                break;
            }
        }
    }

    fn parse_value(&mut self, depth: usize) -> Result<JsonValue, InspectRefusal> {
        if depth > 8 {
            return Err(InspectRefusal::DescriptorInvalid);
        }
        self.skip_whitespace();
        let byte = *self
            .bytes
            .get(self.cursor)
            .ok_or(InspectRefusal::DescriptorInvalid)?;
        match byte {
            b'{' => self.parse_object(depth),
            b'[' => self.parse_array(depth),
            b'"' => Ok(JsonValue::String(self.parse_string()?)),
            b't' => self.parse_literal("true", JsonValue::Bool(true)),
            b'f' => self.parse_literal("false", JsonValue::Bool(false)),
            b'n' => self.parse_literal("null", JsonValue::Null),
            b'-' | b'0'..=b'9' => self.parse_number(),
            _ => Err(InspectRefusal::DescriptorInvalid),
        }
    }

    fn parse_literal(
        &mut self,
        literal: &str,
        value: JsonValue,
    ) -> Result<JsonValue, InspectRefusal> {
        if self.bytes[self.cursor..].starts_with(literal.as_bytes()) {
            self.cursor += literal.len();
            Ok(value)
        } else {
            Err(InspectRefusal::DescriptorInvalid)
        }
    }

    fn parse_number(&mut self) -> Result<JsonValue, InspectRefusal> {
        let start = self.cursor;
        while let Some(byte) = self.bytes.get(self.cursor) {
            if matches!(byte, b'-' | b'+' | b'.' | b'e' | b'E') || byte.is_ascii_digit() {
                self.cursor += 1;
            } else {
                break;
            }
        }
        let raw = std::str::from_utf8(&self.bytes[start..self.cursor])
            .map_err(|_| InspectRefusal::DescriptorInvalid)?;
        if raw.is_empty() {
            return Err(InspectRefusal::DescriptorInvalid);
        }
        Ok(JsonValue::Number(raw.to_string()))
    }

    fn parse_string(&mut self) -> Result<String, InspectRefusal> {
        if self.bytes.get(self.cursor) != Some(&b'"') {
            return Err(InspectRefusal::DescriptorInvalid);
        }
        self.cursor += 1;
        let mut out = String::new();
        loop {
            let byte = *self
                .bytes
                .get(self.cursor)
                .ok_or(InspectRefusal::DescriptorInvalid)?;
            self.cursor += 1;
            match byte {
                b'"' => return Ok(out),
                b'\\' => {
                    let escaped = *self
                        .bytes
                        .get(self.cursor)
                        .ok_or(InspectRefusal::DescriptorInvalid)?;
                    self.cursor += 1;
                    match escaped {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let hex = self
                                .bytes
                                .get(self.cursor..self.cursor + 4)
                                .ok_or(InspectRefusal::DescriptorInvalid)?;
                            let text = std::str::from_utf8(hex)
                                .map_err(|_| InspectRefusal::DescriptorInvalid)?;
                            let code = u32::from_str_radix(text, 16)
                                .map_err(|_| InspectRefusal::DescriptorInvalid)?;
                            if (0xd800..=0xdfff).contains(&code) {
                                return Err(InspectRefusal::DescriptorUnsupported);
                            }
                            let character =
                                char::from_u32(code).ok_or(InspectRefusal::DescriptorInvalid)?;
                            out.push(character);
                            self.cursor += 4;
                        }
                        _ => return Err(InspectRefusal::DescriptorInvalid),
                    }
                }
                0x00..=0x1f => return Err(InspectRefusal::DescriptorInvalid),
                _ => {
                    let start = self.cursor - 1;
                    let rest = std::str::from_utf8(&self.bytes[start..])
                        .map_err(|_| InspectRefusal::DescriptorInvalid)?;
                    let character = rest
                        .chars()
                        .next()
                        .ok_or(InspectRefusal::DescriptorInvalid)?;
                    out.push(character);
                    self.cursor = start + character.len_utf8();
                }
            }
        }
    }

    fn parse_array(&mut self, depth: usize) -> Result<JsonValue, InspectRefusal> {
        self.cursor += 1;
        let mut values = Vec::new();
        self.skip_whitespace();
        if self.bytes.get(self.cursor) == Some(&b']') {
            self.cursor += 1;
            return Ok(JsonValue::Array(values));
        }
        loop {
            values.push(self.parse_value(depth + 1)?);
            self.skip_whitespace();
            match self.bytes.get(self.cursor) {
                Some(b',') => {
                    self.cursor += 1;
                }
                Some(b']') => {
                    self.cursor += 1;
                    return Ok(JsonValue::Array(values));
                }
                _ => return Err(InspectRefusal::DescriptorInvalid),
            }
        }
    }

    fn parse_object(&mut self, depth: usize) -> Result<JsonValue, InspectRefusal> {
        self.cursor += 1;
        let mut map: BTreeMap<String, JsonValue> = BTreeMap::new();
        self.skip_whitespace();
        if self.bytes.get(self.cursor) == Some(&b'}') {
            self.cursor += 1;
            return Ok(JsonValue::Object(map));
        }
        loop {
            self.skip_whitespace();
            let key = self.parse_string()?;
            self.skip_whitespace();
            if self.bytes.get(self.cursor) != Some(&b':') {
                return Err(InspectRefusal::DescriptorInvalid);
            }
            self.cursor += 1;
            let value = self.parse_value(depth + 1)?;
            if map.contains_key(&key) {
                return Err(InspectRefusal::DescriptorInvalid);
            }
            map.insert(key, value);
            self.skip_whitespace();
            match self.bytes.get(self.cursor) {
                Some(b',') => {
                    self.cursor += 1;
                }
                Some(b'}') => {
                    self.cursor += 1;
                    return Ok(JsonValue::Object(map));
                }
                _ => return Err(InspectRefusal::DescriptorInvalid),
            }
        }
    }
}

fn parse_strict_json(text: &str) -> Result<JsonValue, InspectRefusal> {
    let mut parser = JsonParser::new(text);
    let value = parser.parse_value(0)?;
    parser.skip_whitespace();
    if parser.cursor != parser.bytes.len() {
        return Err(InspectRefusal::DescriptorInvalid);
    }
    Ok(value)
}

fn fabric_class_list(value: &JsonValue) -> Result<Vec<String>, InspectRefusal> {
    match value {
        JsonValue::String(item) => Ok(vec![item.clone()]),
        JsonValue::Array(items) => {
            let mut result = Vec::new();
            for item in items {
                match item {
                    JsonValue::String(value) => result.push(value.clone()),
                    _ => return Err(InspectRefusal::DescriptorInvalid),
                }
            }
            Ok(result)
        }
        _ => Err(InspectRefusal::DescriptorInvalid),
    }
}

fn fabric_dependency_ids(value: Option<&JsonValue>) -> Result<Vec<String>, InspectRefusal> {
    match value {
        None => Ok(Vec::new()),
        Some(JsonValue::Array(items)) => {
            let mut result = Vec::new();
            for item in items {
                match item {
                    JsonValue::String(id) if is_fabric_id(id) => result.push(id.clone()),
                    _ => return Err(InspectRefusal::DescriptorInvalid),
                }
            }
            Ok(result)
        }
        Some(JsonValue::Object(map)) => Ok(map.keys().cloned().collect()),
        _ => Err(InspectRefusal::DescriptorInvalid),
    }
}

fn parse_fabric_descriptor(text: &str) -> Result<InspectDescriptor, InspectRefusal> {
    let parsed = parse_strict_json(text)?;
    let record = match parsed {
        JsonValue::Object(map) => map,
        _ => return Err(InspectRefusal::DescriptorInvalid),
    };
    if record
        .keys()
        .any(|key| !FABRIC_ALLOWED_KEYS.contains(&key.as_str()))
    {
        return Err(InspectRefusal::DescriptorUnsupported);
    }
    if record.contains_key("jars") {
        return Err(InspectRefusal::DescriptorUnsupported);
    }
    match record.get("schemaVersion") {
        Some(JsonValue::Number(raw)) if raw == "1" => {}
        _ => return Err(InspectRefusal::DescriptorInvalid),
    }
    let mod_id = match record.get("id") {
        Some(JsonValue::String(id)) if is_fabric_id(id) => id.clone(),
        _ => return Err(InspectRefusal::DescriptorInvalid),
    };
    let mod_version = match record.get("version") {
        Some(JsonValue::String(version)) if is_version(version) => version.clone(),
        _ => return Err(InspectRefusal::DescriptorInvalid),
    };
    if let Some(environment) = record.get("environment") {
        match environment {
            JsonValue::String(value) if value == "*" || value == "server" => {}
            JsonValue::String(_) => return Err(InspectRefusal::DescriptorUnsupported),
            _ => return Err(InspectRefusal::DescriptorInvalid),
        }
    }
    let entrypoints = match record.get("entrypoints") {
        Some(JsonValue::Object(map)) => map,
        _ => return Err(InspectRefusal::DescriptorInvalid),
    };
    let server_entries = entrypoints
        .get("server")
        .or_else(|| entrypoints.get("main"))
        .ok_or(InspectRefusal::DescriptorInvalid)?;
    let classes = fabric_class_list(server_entries)?;
    if classes.is_empty() || classes.iter().any(|class| !is_java_class(class)) {
        return Err(InspectRefusal::DescriptorInvalid);
    }
    let depends_all = fabric_dependency_ids(record.get("depends"))?;
    let depends: Vec<String> = depends_all
        .into_iter()
        .filter(|id| !FABRIC_BASE_IDS.contains(&id.as_str()))
        .collect();
    let breaks = fabric_dependency_ids(record.get("breaks"))?;
    for id in depends.iter().chain(breaks.iter()) {
        if FABRIC_BASE_IDS.contains(&id.as_str()) || !is_fabric_id(id) {
            return Err(InspectRefusal::DescriptorInvalid);
        }
    }
    let mut loader_ids = vec![mod_id];
    if let Some(provides) = record.get("provides") {
        match provides {
            JsonValue::Array(items) => {
                for item in items {
                    match item {
                        JsonValue::String(id) if is_fabric_id(id) => loader_ids.push(id.clone()),
                        _ => return Err(InspectRefusal::DescriptorInvalid),
                    }
                }
            }
            JsonValue::Object(map) => {
                for key in map.keys() {
                    if !is_fabric_id(key) {
                        return Err(InspectRefusal::DescriptorInvalid);
                    }
                    loader_ids.push(key.clone());
                }
            }
            _ => return Err(InspectRefusal::DescriptorInvalid),
        }
    }
    if !unique_folded(&loader_ids) {
        return Err(InspectRefusal::DescriptorInvalid);
    }
    let entry_class = classes
        .into_iter()
        .next()
        .ok_or(InspectRefusal::DescriptorInvalid)?;
    Ok(InspectDescriptor {
        kind: "fabric_mod_json",
        profile: InspectProfile::Fabric,
        loader_ids,
        version: mod_version,
        requires: depends,
        conflicts: breaks,
        entry_class,
    })
}

fn verify_approval(
    descriptor: &InspectDescriptor,
    request: &InspectRequest,
) -> Result<(), InspectRefusal> {
    if descriptor.profile != request.profile {
        return Err(InspectRefusal::ArtifactProfileMismatch);
    }
    if descriptor.version != request.version {
        return Err(InspectRefusal::ArtifactVersionMismatch);
    }
    let descriptor_ids: BTreeSet<String> = descriptor
        .loader_ids
        .iter()
        .map(|id| id.to_ascii_lowercase())
        .collect();
    let approval_ids: BTreeSet<String> = request
        .loader_ids
        .iter()
        .map(|id| id.to_ascii_lowercase())
        .collect();
    if descriptor_ids != approval_ids {
        return Err(InspectRefusal::ArtifactIdMismatch);
    }
    let approval_requires: BTreeSet<String> = request
        .requires
        .iter()
        .map(|id| id.to_ascii_lowercase())
        .collect();
    let approval_conflicts: BTreeSet<String> = request
        .conflicts
        .iter()
        .map(|id| id.to_ascii_lowercase())
        .collect();
    let descriptor_requires: BTreeSet<String> = descriptor
        .requires
        .iter()
        .map(|id| id.to_ascii_lowercase())
        .collect();
    let descriptor_conflicts: BTreeSet<String> = descriptor
        .conflicts
        .iter()
        .map(|id| id.to_ascii_lowercase())
        .collect();
    for id in &descriptor_requires {
        if !approval_requires.contains(id) {
            return Err(InspectRefusal::ArtifactDependencyMismatch);
        }
        if approval_conflicts.contains(id) {
            return Err(InspectRefusal::ArtifactConflictMismatch);
        }
    }
    for id in &descriptor_conflicts {
        if !approval_conflicts.contains(id) {
            return Err(InspectRefusal::ArtifactConflictMismatch);
        }
    }
    for id in &approval_conflicts {
        if approval_ids.contains(id) {
            return Err(InspectRefusal::ArtifactConflictMismatch);
        }
    }
    Ok(())
}

/// Opens the sealed slot without following links, rehashes it and validates the
/// archive and descriptor against the supplied approval metadata.
pub fn inspect_request(request: &InspectRequest) -> Result<InspectOutcome, InspectRefusal> {
    if request.profile == InspectProfile::Paper && request.requires.is_empty() {
        // Still valid: a plugin without dependencies is allowed.
    }
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&request.slot_path)
        .map_err(|_| InspectRefusal::SlotUnavailable)?;
    let before = file
        .metadata()
        .map_err(|_| InspectRefusal::SlotUnavailable)?;
    if !before.is_file() || before.nlink() != 1 || before.mode() & 0o022 != 0 {
        return Err(InspectRefusal::SlotUnsafe);
    }
    if before.len() != request.bytes {
        return Err(InspectRefusal::SlotSizeMismatch);
    }
    let mut buffer = Vec::new();
    buffer
        .try_reserve_exact(request.bytes as usize)
        .map_err(|_| InspectRefusal::SlotUnavailable)?;
    file.by_ref()
        .take(request.bytes + 1)
        .read_to_end(&mut buffer)
        .map_err(|_| InspectRefusal::SlotUnavailable)?;
    if buffer.len() as u64 != request.bytes {
        return Err(InspectRefusal::SlotSizeMismatch);
    }
    let digest = Sha256::digest(&buffer);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(hex, "{byte:02x}");
    }
    if hex != request.sha256 {
        return Err(InspectRefusal::SlotHashMismatch);
    }
    let after = file
        .metadata()
        .map_err(|_| InspectRefusal::SlotUnavailable)?;
    if before.dev() != after.dev()
        || before.ino() != after.ino()
        || before.len() != after.len()
        || before.mtime() != after.mtime()
        || before.mtime_nsec() != after.mtime_nsec()
        || before.ctime() != after.ctime()
        || before.ctime_nsec() != after.ctime_nsec()
        || before.mode() != after.mode()
        || before.nlink() != after.nlink()
    {
        return Err(InspectRefusal::SlotChanged);
    }
    validate_archive(&buffer, request)
}

pub fn validate_archive(
    buffer: &[u8],
    request: &InspectRequest,
) -> Result<InspectOutcome, InspectRefusal> {
    if buffer.is_empty() {
        return Err(InspectRefusal::ArtifactEmpty);
    }
    if buffer.len() as u64 > MAX_JAR_BYTES {
        return Err(InspectRefusal::ArtifactTooLarge);
    }
    let entries = parse_central_directory(buffer)?;
    validate_name_set(&entries)?;
    let (descriptors, expanded_bytes) = validate_entries(buffer, &entries, request.profile)?;
    let descriptor_name = match request.profile {
        InspectProfile::Paper => DESCRIPTOR_PLUGIN_YML,
        InspectProfile::Fabric => DESCRIPTOR_FABRIC_MOD_JSON,
    };
    let descriptor_bytes = descriptors
        .get(descriptor_name)
        .ok_or(InspectRefusal::DescriptorMissing)?;
    let text =
        std::str::from_utf8(descriptor_bytes).map_err(|_| InspectRefusal::DescriptorInvalidUtf8)?;
    let descriptor = match request.profile {
        InspectProfile::Paper => {
            if has_control_character(text) {
                return Err(InspectRefusal::DescriptorInvalid);
            }
            parse_paper_descriptor(text, request)?
        }
        InspectProfile::Fabric => parse_fabric_descriptor(text)?,
    };
    verify_approval(&descriptor, request)?;
    Ok(InspectOutcome {
        descriptor,
        zip_entries: entries.len(),
        expanded_bytes,
        descriptor_bytes: descriptor_bytes.len() as u64,
    })
}

pub fn receipt_ok_json(
    request: &InspectRequest,
    outcome: &InspectOutcome,
) -> Result<String, String> {
    let value = serde_json::json!({
        "version": 1,
        "status": "OK",
        "policy": request.policy,
        "serverId": request.server_id,
        "operationId": request.operation_id,
        "slotSha256": request.sha256,
        "slotBytes": request.bytes,
        "profile": request.profile.as_str(),
        "kind": outcome.descriptor.kind,
        "loaderIds": outcome.descriptor.loader_ids,
        "artifactVersion": outcome.descriptor.version,
        "requires": outcome.descriptor.requires,
        "conflicts": outcome.descriptor.conflicts,
        "entryClass": outcome.descriptor.entry_class,
        "zipEntries": outcome.zip_entries,
        "expandedBytes": outcome.expanded_bytes,
        "descriptorBytes": outcome.descriptor_bytes,
    });
    serde_json::to_string(&value).map_err(|_| "receipt serialization failed".to_string())
}

pub fn refusal_json(reason: InspectRefusal) -> String {
    format!(
        "{{\"version\":1,\"status\":\"REFUSED\",\"reason\":\"{}\"}}",
        reason.code()
    )
}

/// Validates that a path is an absolute canonical slot path (no dot segments).
pub fn is_canonical_slot_path(path: &Path) -> bool {
    match path.to_str() {
        Some(text) => {
            text.starts_with('/') && !text.split('/').any(|part| part == ".." || part == ".")
        }
        None => false,
    }
}
