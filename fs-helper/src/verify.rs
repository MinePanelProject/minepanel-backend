use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::fs::MetadataExt;
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};

use sha2::{Digest, Sha256};

use crate::config::Roots;
use crate::manifest::{parse_manifest_bytes, ManifestV1, EXCLUSION_POLICY, MANIFEST_VERSION};
use crate::paths::{open_beneath, PathError, RelativePath};
use crate::protocol::{
    is_canonical_uuid_v4, is_valid_minecraft_version, parse_utc_iso, HARD_ARCHIVE_BYTES,
    HARD_ENTRIES, HARD_FILE_BYTES, HARD_SOURCE_BYTES,
};

pub const MANIFEST_MAX_BYTES: u64 = 16 * 1024;
pub const ARCHIVE_NAME: &str = "archive.tar.gz";
pub const MANIFEST_NAME: &str = "manifest.json";
#[cfg(test)]
static TEST_HASH_PAUSE_MS: AtomicU64 = AtomicU64::new(0);

#[cfg(test)]
pub fn set_test_hash_pause(ms: u64) {
    TEST_HASH_PAUSE_MS.store(ms, Ordering::Relaxed);
}
const MAX_REASON_BYTES: usize = 64;

/// Trusted evidence supplied by the backend from the durable `server_backups`
/// row. The helper never invents these values from the filesystem.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedArtifactEvidence {
    pub server_id: String,
    pub backup_id: String,
    pub minecraft_version: String,
    pub archive_bytes: u64,
    pub source_bytes: u64,
    pub largest_file_bytes: u64,
    pub entries: u64,
    pub archive_sha256: String,
    pub manifest_sha256: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileFingerprint {
    pub device: u64,
    pub inode: u64,
    pub size: u64,
    pub mtime: i64,
    pub mtime_nsec: i64,
    pub ctime: i64,
    pub ctime_nsec: i64,
}

#[derive(Debug, Clone)]
pub struct ArtifactProof {
    pub manifest: ManifestV1,
    pub archive_bytes: u64,
    pub source_bytes: u64,
    pub largest_file_bytes: u64,
    pub entries: u64,
    pub archive_sha256: String,
    pub manifest_sha256: String,
    pub archive_fingerprint: FileFingerprint,
    pub manifest_fingerprint: FileFingerprint,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArtifactOutcome {
    Verified,
    Mismatch(String),
    Missing,
    Quarantined(String),
    Io(String),
}

#[derive(Debug, Clone)]
pub struct ArtifactVerification {
    pub outcome: ArtifactOutcome,
    pub proof: Option<ArtifactProof>,
    pub recovered: bool,
    pub marker_state: Option<String>,
}

impl ArtifactVerification {
    pub fn is_verified(&self) -> bool {
        self.outcome == ArtifactOutcome::Verified
    }

    pub fn reason(&self) -> Option<&str> {
        match &self.outcome {
            ArtifactOutcome::Mismatch(reason)
            | ArtifactOutcome::Quarantined(reason)
            | ArtifactOutcome::Io(reason) => Some(reason),
            ArtifactOutcome::Verified | ArtifactOutcome::Missing => None,
        }
    }
}

pub fn bounded_reason(reason: &str) -> String {
    reason.chars().take(MAX_REASON_BYTES).collect()
}

fn mismatch(reason: &str) -> ArtifactVerification {
    ArtifactVerification {
        outcome: ArtifactOutcome::Mismatch(bounded_reason(reason)),
        proof: None,
        recovered: false,
        marker_state: None,
    }
}

fn io_failure(reason: &str) -> ArtifactVerification {
    ArtifactVerification {
        outcome: ArtifactOutcome::Io(bounded_reason(reason)),
        proof: None,
        recovered: false,
        marker_state: None,
    }
}

fn missing() -> ArtifactVerification {
    ArtifactVerification {
        outcome: ArtifactOutcome::Missing,
        proof: None,
        recovered: false,
        marker_state: None,
    }
}

fn path_failure(error: PathError) -> ArtifactVerification {
    match error {
        PathError::Io(io::ErrorKind::NotFound) => missing(),
        PathError::Io(_) => io_failure("PAIR_IO"),
        _ => mismatch("PAIR_PATH_REJECTED"),
    }
}

fn fingerprint(file: &File) -> Result<FileFingerprint, io::Error> {
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "not a regular file",
        ));
    }
    Ok(FileFingerprint {
        device: metadata.dev(),
        inode: metadata.ino(),
        size: metadata.len(),
        mtime: metadata.mtime(),
        mtime_nsec: metadata.mtime_nsec(),
        ctime: metadata.ctime(),
        ctime_nsec: metadata.ctime_nsec(),
    })
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn pair_path(server_id: &str, backup_id: &str, name: &str) -> Result<RelativePath, PathError> {
    RelativePath::parse(&format!("v1/{server_id}/{backup_id}/{name}"))
}

#[allow(clippy::result_large_err)]
fn read_manifest(
    descriptor: &File,
) -> Result<(ManifestV1, Vec<u8>, FileFingerprint), ArtifactVerification> {
    let before = fingerprint(descriptor).map_err(|_| io_failure("MANIFEST_STAT"))?;
    if before.size > MANIFEST_MAX_BYTES {
        return Err(mismatch("MANIFEST_OVERSIZE"));
    }
    let mut bytes = Vec::with_capacity(before.size as usize);
    let reader = descriptor;
    reader
        .take(MANIFEST_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| io_failure("MANIFEST_READ"))?;
    if bytes.len() as u64 > MANIFEST_MAX_BYTES {
        return Err(mismatch("MANIFEST_OVERSIZE"));
    }
    let after = fingerprint(descriptor).map_err(|_| io_failure("MANIFEST_STAT"))?;
    if before != after {
        return Err(io_failure("MANIFEST_CHANGED"));
    }
    let manifest = parse_manifest_bytes(&bytes).map_err(|_| mismatch("MANIFEST_INVALID"))?;
    Ok((manifest, bytes, after))
}

#[allow(clippy::result_large_err)]
fn hash_archive(descriptor: &File) -> Result<(String, FileFingerprint), ArtifactVerification> {
    let before = fingerprint(descriptor).map_err(|_| io_failure("ARCHIVE_STAT"))?;
    if before.size > HARD_ARCHIVE_BYTES {
        return Err(mismatch("ARCHIVE_OVERSIZE"));
    }
    #[cfg(test)]
    {
        let pause = TEST_HASH_PAUSE_MS.load(Ordering::Relaxed);
        if pause > 0 {
            std::thread::sleep(std::time::Duration::from_millis(pause));
        }
    }
    let mut hasher = Sha256::new();
    let mut reader = descriptor;
    let mut buffer = [0_u8; 64 * 1024];
    let mut total = 0_u64;
    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|_| io_failure("ARCHIVE_READ"))?;
        if read == 0 {
            break;
        }
        total = total.saturating_add(read as u64);
        if total > HARD_ARCHIVE_BYTES {
            return Err(mismatch("ARCHIVE_OVERSIZE"));
        }
        hasher.update(&buffer[..read]);
    }
    let after = fingerprint(descriptor).map_err(|_| io_failure("ARCHIVE_STAT"))?;
    if before != after {
        return Err(io_failure("ARCHIVE_CHANGED"));
    }
    Ok((format!("{:x}", hasher.finalize()), after))
}

fn validate_manifest(
    manifest: &ManifestV1,
    manifest_bytes: &[u8],
    evidence: &TrustedArtifactEvidence,
) -> Result<(), &'static str> {
    if manifest.manifest_version != MANIFEST_VERSION {
        return Err("MANIFEST_VERSION");
    }
    if manifest.backup_id != evidence.backup_id || manifest.server_id != evidence.server_id {
        return Err("MANIFEST_IDS");
    }
    if manifest.version != evidence.minecraft_version
        || !is_valid_minecraft_version(&manifest.version)
    {
        return Err("MANIFEST_MINECRAFT_VERSION");
    }
    if manifest.format != "tar.gz" {
        return Err("MANIFEST_FORMAT");
    }
    if manifest.exclusion_policy != EXCLUSION_POLICY {
        return Err("MANIFEST_EXCLUSION_POLICY");
    }
    if parse_utc_iso(&manifest.created_at).is_none() {
        return Err("MANIFEST_CREATED_AT");
    }
    if manifest.archive_bytes != evidence.archive_bytes
        || manifest.source_bytes != evidence.source_bytes
        || manifest.largest_file_bytes != evidence.largest_file_bytes
        || manifest.entries != evidence.entries
    {
        return Err("MANIFEST_COUNTERS");
    }
    if manifest.archive_bytes > HARD_ARCHIVE_BYTES
        || manifest.source_bytes > HARD_SOURCE_BYTES
        || manifest.largest_file_bytes > HARD_FILE_BYTES
        || manifest.entries > HARD_ENTRIES
    {
        return Err("MANIFEST_HARD_LIMIT");
    }
    if !is_sha256(&manifest.sha256) || !is_sha256(&evidence.archive_sha256) {
        return Err("MANIFEST_ARCHIVE_SHA256");
    }
    let manifest_sha = format!("{:x}", Sha256::digest(manifest_bytes));
    if manifest_sha != evidence.manifest_sha256 || !is_sha256(&evidence.manifest_sha256) {
        return Err("MANIFEST_DIGEST");
    }
    Ok(())
}

/// Public descriptor fingerprint used by the download proof pin.
pub fn fingerprint_file(file: &File) -> io::Result<FileFingerprint> {
    fingerprint(file)
}

/// Open the exact verified archive path through the configured backup-root
/// dirfd. Callers must still fingerprint and compare it before streaming.
#[allow(clippy::result_large_err)]
pub fn open_archive_descriptor(
    roots: &Roots,
    server_id: &str,
    backup_id: &str,
) -> Result<File, ArtifactVerification> {
    if !is_canonical_uuid_v4(server_id) || !is_canonical_uuid_v4(backup_id) {
        return Err(mismatch("IDS_INVALID"));
    }
    let path = pair_path(server_id, backup_id, ARCHIVE_NAME).map_err(path_failure)?;
    let fd =
        open_beneath(roots.backup_root.as_fd(), &path, libc::O_RDONLY, 0).map_err(path_failure)?;
    Ok(File::from(fd))
}

/// Read the two pair fingerprints without hashing. Used by the store to detect
/// a pair replacement between the unlocked verification and the locked commit.
pub fn pair_fingerprints(
    roots: &Roots,
    server_id: &str,
    backup_id: &str,
) -> Option<(FileFingerprint, FileFingerprint)> {
    if !is_canonical_uuid_v4(server_id) || !is_canonical_uuid_v4(backup_id) {
        return None;
    }
    let archive_path = pair_path(server_id, backup_id, ARCHIVE_NAME).ok()?;
    let manifest_path = pair_path(server_id, backup_id, MANIFEST_NAME).ok()?;
    let archive = open_beneath(roots.backup_root.as_fd(), &archive_path, libc::O_RDONLY, 0).ok()?;
    let manifest =
        open_beneath(roots.backup_root.as_fd(), &manifest_path, libc::O_RDONLY, 0).ok()?;
    let archive_file = File::from(archive);
    let manifest_file = File::from(manifest);
    let archive_fp = fingerprint(&archive_file).ok()?;
    let manifest_fp = fingerprint(&manifest_file).ok()?;
    Some((archive_fp, manifest_fp))
}

/// Verify the fixed pair for exact IDs. This function is read-only and never
/// touches markers or quarantines; callers decide the trust/recovery action.
pub fn verify_pair(
    roots: &Roots,
    server_id: &str,
    backup_id: &str,
    evidence: &TrustedArtifactEvidence,
) -> ArtifactVerification {
    if !is_canonical_uuid_v4(server_id) || !is_canonical_uuid_v4(backup_id) {
        return mismatch("IDS_INVALID");
    }
    if evidence.server_id != server_id || evidence.backup_id != backup_id {
        return mismatch("EVIDENCE_IDS");
    }
    if !is_sha256(&evidence.archive_sha256) || !is_sha256(&evidence.manifest_sha256) {
        return mismatch("EVIDENCE_DIGEST");
    }
    let archive_path = match pair_path(server_id, backup_id, ARCHIVE_NAME) {
        Ok(path) => path,
        Err(error) => return path_failure(error),
    };
    let manifest_path = match pair_path(server_id, backup_id, MANIFEST_NAME) {
        Ok(path) => path,
        Err(error) => return path_failure(error),
    };
    let archive = match open_beneath(roots.backup_root.as_fd(), &archive_path, libc::O_RDONLY, 0) {
        Ok(fd) => File::from(fd),
        Err(error) => return path_failure(error),
    };
    let manifest_file =
        match open_beneath(roots.backup_root.as_fd(), &manifest_path, libc::O_RDONLY, 0) {
            Ok(fd) => File::from(fd),
            Err(error) => return path_failure(error),
        };
    verify_pair_files(archive, manifest_file, evidence)
}

/// Narrow pair-dirfd entry point for the Item 14 networkless verification
/// reader: only the exact pair directory is opened by the caller, no
/// `Store::open`, game-data mount, shared flock or marker recovery. Performs
/// the same read-only verify_pair checks (nlink, fingerprints, manifest,
/// archive hash, before/after stability) without a full `Roots` wrapper.
pub fn verify_pair_dirfd(
    pair_dir: BorrowedFd<'_>,
    server_id: &str,
    backup_id: &str,
    evidence: &TrustedArtifactEvidence,
) -> ArtifactVerification {
    if !is_canonical_uuid_v4(server_id) || !is_canonical_uuid_v4(backup_id) {
        return mismatch("IDS_INVALID");
    }
    if evidence.server_id != server_id || evidence.backup_id != backup_id {
        return mismatch("EVIDENCE_IDS");
    }
    if !is_sha256(&evidence.archive_sha256) || !is_sha256(&evidence.manifest_sha256) {
        return mismatch("EVIDENCE_DIGEST");
    }
    let archive_path = match RelativePath::parse(ARCHIVE_NAME) {
        Ok(path) => path,
        Err(error) => return path_failure(error),
    };
    let manifest_path = match RelativePath::parse(MANIFEST_NAME) {
        Ok(path) => path,
        Err(error) => return path_failure(error),
    };
    let archive = match open_beneath(pair_dir, &archive_path, libc::O_RDONLY, 0) {
        Ok(fd) => File::from(fd),
        Err(error) => return path_failure(error),
    };
    let manifest_file = match open_beneath(pair_dir, &manifest_path, libc::O_RDONLY, 0) {
        Ok(fd) => File::from(fd),
        Err(error) => return path_failure(error),
    };
    verify_pair_files(archive, manifest_file, evidence)
}

#[allow(clippy::result_large_err)]
fn verify_pair_files(
    archive: File,
    manifest_file: File,
    evidence: &TrustedArtifactEvidence,
) -> ArtifactVerification {
    if archive.metadata().map(|m| m.nlink()).unwrap_or(0) != 1
        || manifest_file.metadata().map(|m| m.nlink()).unwrap_or(0) != 1
    {
        return mismatch("PAIR_HARDLINK");
    }
    let archive_before = match fingerprint(&archive) {
        Ok(value) => value,
        Err(_) => return io_failure("ARCHIVE_STAT"),
    };
    if archive_before.size != evidence.archive_bytes {
        return mismatch("ARCHIVE_SIZE");
    }
    let (manifest, manifest_bytes, manifest_fingerprint) = match read_manifest(&manifest_file) {
        Ok(value) => value,
        Err(outcome) => return outcome,
    };
    if let Err(reason) = validate_manifest(&manifest, &manifest_bytes, evidence) {
        return mismatch(reason);
    }
    let (archive_sha, archive_fingerprint) = match hash_archive(&archive) {
        Ok(value) => value,
        Err(outcome) => return outcome,
    };
    if archive_sha != evidence.archive_sha256 || archive_sha != manifest.sha256 {
        return mismatch("ARCHIVE_DIGEST");
    }
    if archive_fingerprint.size != evidence.archive_bytes
        || archive_fingerprint.size != manifest.archive_bytes
    {
        return mismatch("ARCHIVE_SIZE");
    }
    ArtifactVerification {
        outcome: ArtifactOutcome::Verified,
        proof: Some(ArtifactProof {
            manifest,
            archive_bytes: archive_fingerprint.size,
            source_bytes: evidence.source_bytes,
            largest_file_bytes: evidence.largest_file_bytes,
            entries: evidence.entries,
            archive_sha256: archive_sha,
            manifest_sha256: evidence.manifest_sha256.clone(),
            archive_fingerprint,
            manifest_fingerprint,
        }),
        recovered: false,
        marker_state: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    struct Fixture {
        root: PathBuf,
        roots: Roots,
        server_id: String,
        backup_id: String,
    }

    impl Fixture {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let root =
                std::env::temp_dir().join(format!("fs-helper-verify-{}-{id}", std::process::id()));
            let data = root.join("data");
            let backups = root.join("backups");
            let server_id = "11111111-1111-4111-8111-111111111111".to_string();
            let backup_id = "22222222-2222-4222-8222-222222222222".to_string();
            fs::create_dir_all(data.join(&server_id)).expect("data");
            fs::write(data.join(&server_id).join("level.dat"), b"level").expect("level");
            fs::create_dir_all(&backups).expect("backups");
            let roots = Roots {
                data_root: Arc::new(File::open(&data).expect("data fd")),
                backup_root: Arc::new(File::open(&backups).expect("backup fd")),
                data_root_path: data,
                backup_root_path: backups,
            };
            Self {
                root,
                roots,
                server_id,
                backup_id,
            }
        }

        fn write_pair(&self, manifest: &ManifestV1, archive: &[u8]) {
            let dir = self
                .roots
                .backup_root_path
                .join("v1")
                .join(&self.server_id)
                .join(&self.backup_id);
            fs::create_dir_all(&dir).expect("pair");
            fs::write(dir.join(ARCHIVE_NAME), archive).expect("archive");
            fs::write(
                dir.join(MANIFEST_NAME),
                crate::manifest::manifest_bytes(manifest).expect("manifest"),
            )
            .expect("manifest");
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn manifest_for(fixture: &Fixture, archive: &[u8]) -> ManifestV1 {
        ManifestV1 {
            manifest_version: MANIFEST_VERSION,
            backup_id: fixture.backup_id.clone(),
            server_id: fixture.server_id.clone(),
            version: "1.21.1".into(),
            created_at: "2026-12-19T10:00:00Z".into(),
            format: "tar.gz".into(),
            archive_bytes: archive.len() as u64,
            source_bytes: 5,
            largest_file_bytes: 5,
            entries: 1,
            duration_ms: 1,
            sha256: format!("{:x}", Sha256::digest(archive)),
            exclusion_policy: EXCLUSION_POLICY.into(),
        }
    }

    fn evidence_for(manifest: &ManifestV1) -> TrustedArtifactEvidence {
        TrustedArtifactEvidence {
            server_id: manifest.server_id.clone(),
            backup_id: manifest.backup_id.clone(),
            minecraft_version: manifest.version.clone(),
            archive_bytes: manifest.archive_bytes,
            source_bytes: manifest.source_bytes,
            largest_file_bytes: manifest.largest_file_bytes,
            entries: manifest.entries,
            archive_sha256: manifest.sha256.clone(),
            manifest_sha256: crate::manifest::manifest_sha256(manifest).expect("sha"),
        }
    }

    #[test]
    fn verifies_the_exact_pair_and_rejects_truncation() {
        let fixture = Fixture::new();
        let archive = b"compressed-bytes";
        let manifest = manifest_for(&fixture, archive);
        fixture.write_pair(&manifest, archive);
        let evidence = evidence_for(&manifest);
        let verified = verify_pair(
            &fixture.roots,
            &fixture.server_id,
            &fixture.backup_id,
            &evidence,
        );
        assert!(verified.is_verified());
        assert_eq!(
            verified.proof.expect("proof").archive_bytes,
            archive.len() as u64
        );
        fs::write(
            fixture
                .roots
                .backup_root_path
                .join("v1")
                .join(&fixture.server_id)
                .join(&fixture.backup_id)
                .join(ARCHIVE_NAME),
            &archive[..3],
        )
        .expect("truncate");
        let truncated = verify_pair(
            &fixture.roots,
            &fixture.server_id,
            &fixture.backup_id,
            &evidence,
        );
        assert!(
            matches!(truncated.outcome, ArtifactOutcome::Mismatch(ref reason) if reason == "ARCHIVE_SIZE")
        );
    }

    #[test]
    fn missing_pair_is_missing_not_mismatch() {
        let fixture = Fixture::new();
        let manifest = manifest_for(&fixture, b"x");
        let evidence = evidence_for(&manifest);
        let result = verify_pair(
            &fixture.roots,
            &fixture.server_id,
            &fixture.backup_id,
            &evidence,
        );
        assert_eq!(result.outcome, ArtifactOutcome::Missing);
    }

    #[test]
    fn rejects_digest_and_manifest_shape_failures() {
        let fixture = Fixture::new();
        let archive = b"compressed-bytes";
        let manifest = manifest_for(&fixture, archive);
        fixture.write_pair(&manifest, archive);
        let mut evidence = evidence_for(&manifest);
        evidence.archive_sha256 = "0".repeat(64);
        let result = verify_pair(
            &fixture.roots,
            &fixture.server_id,
            &fixture.backup_id,
            &evidence,
        );
        assert!(matches!(result.outcome, ArtifactOutcome::Mismatch(_)));

        let dir = fixture
            .roots
            .backup_root_path
            .join("v1")
            .join(&fixture.server_id)
            .join(&fixture.backup_id);
        fs::write(
            dir.join(MANIFEST_NAME),
            b"{\"manifestVersion\":1,\"manifestVersion\":1}",
        )
        .expect("duplicate");
        let duplicate = verify_pair(
            &fixture.roots,
            &fixture.server_id,
            &fixture.backup_id,
            &evidence_for(&manifest),
        );
        assert!(matches!(duplicate.outcome, ArtifactOutcome::Mismatch(_)));
        fs::write(
            dir.join(MANIFEST_NAME),
            vec![b'{'; (MANIFEST_MAX_BYTES + 1) as usize],
        )
        .expect("oversize");
        let oversize = verify_pair(
            &fixture.roots,
            &fixture.server_id,
            &fixture.backup_id,
            &evidence_for(&manifest),
        );
        assert!(matches!(oversize.outcome, ArtifactOutcome::Mismatch(_)));
    }

    #[test]
    fn rejects_symlinks_and_hardlinks() {
        let fixture = Fixture::new();
        let archive = b"compressed-bytes";
        let manifest = manifest_for(&fixture, archive);
        fixture.write_pair(&manifest, archive);
        let dir = fixture
            .roots
            .backup_root_path
            .join("v1")
            .join(&fixture.server_id)
            .join(&fixture.backup_id);
        fs::remove_file(dir.join(ARCHIVE_NAME)).expect("unlink");
        std::os::unix::fs::symlink("/etc/passwd", dir.join(ARCHIVE_NAME)).expect("symlink");
        let result = verify_pair(
            &fixture.roots,
            &fixture.server_id,
            &fixture.backup_id,
            &evidence_for(&manifest),
        );
        assert!(!result.is_verified());
        fs::remove_file(dir.join(ARCHIVE_NAME)).expect("unlink");
        fs::write(dir.join("source"), archive).expect("source");
        fs::hard_link(dir.join("source"), dir.join(ARCHIVE_NAME)).expect("hardlink");
        let hardlink = verify_pair(
            &fixture.roots,
            &fixture.server_id,
            &fixture.backup_id,
            &evidence_for(&manifest),
        );
        assert!(!hardlink.is_verified());
    }

    #[test]
    fn narrow_pair_dirfd_verifies_exact_pair_without_roots() {
        let fixture = Fixture::new();
        let archive = b"compressed-bytes";
        let manifest = manifest_for(&fixture, archive);
        fixture.write_pair(&manifest, archive);
        let dir = fixture
            .roots
            .backup_root_path
            .join("v1")
            .join(&fixture.server_id)
            .join(&fixture.backup_id);
        let pair_dir = File::open(&dir).expect("pair dir fd");
        let verified = verify_pair_dirfd(
            pair_dir.as_fd(),
            &fixture.server_id,
            &fixture.backup_id,
            &evidence_for(&manifest),
        );
        assert!(verified.is_verified());
        let mut wrong = evidence_for(&manifest);
        wrong.archive_sha256 = "0".repeat(64);
        let rejected = verify_pair_dirfd(
            pair_dir.as_fd(),
            &fixture.server_id,
            &fixture.backup_id,
            &wrong,
        );
        assert!(matches!(rejected.outcome, ArtifactOutcome::Mismatch(_)));
    }
}
