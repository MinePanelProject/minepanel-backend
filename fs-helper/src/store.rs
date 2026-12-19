use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::fd::{AsFd, AsRawFd};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::archive::{write_server_archive, ArchiveError, ArchiveLimits};
use crate::config::Roots;
use crate::manifest::{
    manifest_bytes, manifest_sha256, ManifestV1, EXCLUSION_POLICY, MANIFEST_VERSION,
};
use crate::paths::{rename_no_replace, RelativePath};
use crate::protocol::{
    format_utc_iso, parse_utc_iso, BackupLimits, BackupRequest, BackupStatus, HARD_ARCHIVE_BYTES,
    HARD_DURATION_MS, HARD_ENTRIES, HARD_FILE_BYTES, HARD_SOURCE_BYTES, PROTOCOL_VERSION,
};
use crate::quota::{capacity, Capacity, QuotaError};

const STAGE_ROOT: &str = ".stage/v1";
const OPS_ROOT: &str = ".ops/v1";
const FINAL_ROOT: &str = "v1";
const LOCK_FILE: &str = ".ops/helper.lock";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreError {
    NotFound,
    Conflict,
    Busy,
    QuotaExceeded,
    DiskInsufficient,
    LimitExceeded,
    DeadlineExceeded,
    Cancelled,
    NotReady,
    IoFailed,
    OutcomeUnknown,
}

impl StoreError {
    pub fn code(self) -> &'static str {
        match self {
            Self::NotFound => "NOT_FOUND",
            Self::Conflict => "CONFLICT",
            Self::Busy => "BUSY",
            Self::QuotaExceeded => "QUOTA_EXCEEDED",
            Self::DiskInsufficient => "DISK_INSUFFICIENT",
            Self::LimitExceeded => "LIMIT_EXCEEDED",
            Self::DeadlineExceeded => "DEADLINE_EXCEEDED",
            Self::Cancelled => "CANCELLED",
            Self::NotReady => "NOT_READY",
            Self::IoFailed => "IO_FAILED",
            Self::OutcomeUnknown => "OUTCOME_UNKNOWN",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Marker {
    version: u8,
    request: Option<BackupRequest>,
    state: String,
    manifest: Option<ManifestV1>,
    manifest_sha256: Option<String>,
    error: Option<String>,
    cancelled: bool,
    created_at: String,
}

#[derive(Default)]
struct Control {
    busy: bool,
    active: Option<(String, String)>,
    cancel: Option<Arc<AtomicBool>>,
}

pub struct Store {
    roots: Roots,
    quota_bytes: u64,
    min_free_disk_mb: u64,
    _lock_file: File,
    control: Mutex<Control>,
}

pub struct RegisteredJob {
    pub request: BackupRequest,
    pub cancel: Arc<AtomicBool>,
    pub status: BackupStatus,
    pub run: bool,
}

impl Store {
    pub fn open(roots: Roots, quota_bytes: u64, min_free_disk_mb: u64) -> Result<Self, StoreError> {
        for path in [".ops/v1", ".stage/v1", "v1"] {
            fs::create_dir_all(roots.backup_root_path.join(path))
                .map_err(|_| StoreError::NotReady)?;
        }
        let lock_path = roots.backup_root_path.join(LOCK_FILE);
        let lock_file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map_err(|_| StoreError::NotReady)?;
        let lock_result =
            unsafe { libc::flock(lock_file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if lock_result != 0 {
            return Err(StoreError::NotReady);
        }
        let store = Self {
            roots,
            quota_bytes,
            min_free_disk_mb,
            _lock_file: lock_file,
            control: Mutex::new(Control::default()),
        };
        store.recover_markers()?;
        Ok(store)
    }

    fn recover_markers(&self) -> Result<(), StoreError> {
        let ops_root = self.roots.backup_root_path.join(OPS_ROOT);
        let servers = match fs::read_dir(&ops_root) {
            Ok(entries) => entries,
            Err(_) => return Ok(()),
        };
        for server in servers {
            let server = server.map_err(|_| StoreError::NotReady)?;
            if !server
                .file_type()
                .map_err(|_| StoreError::NotReady)?
                .is_dir()
            {
                return Err(StoreError::NotReady);
            }
            for marker in fs::read_dir(server.path()).map_err(|_| StoreError::NotReady)? {
                let marker = marker.map_err(|_| StoreError::NotReady)?;
                if marker.path().extension().and_then(|value| value.to_str()) != Some("json") {
                    continue;
                }
                let mut value = read_marker_file(&marker.path())?;
                if value.state == "RUNNING" || value.state == "AMBIGUOUS" {
                    value.state = "AMBIGUOUS".to_string();
                    value.error = Some("OUTCOME_UNKNOWN".to_string());
                    write_marker_file(&marker.path(), &value)?;
                }
            }
        }
        Ok(())
    }

    pub fn capacity(&self) -> Result<Capacity, StoreError> {
        capacity(
            &self.roots.backup_root_path,
            self.quota_bytes,
            self.min_free_disk_mb,
        )
        .map_err(map_quota_error)
    }

    pub fn register(&self, request: BackupRequest) -> Result<RegisteredJob, StoreError> {
        validate_request(&request)?;
        let deadline = parse_utc_iso(&request.deadline_at).ok_or(StoreError::LimitExceeded)?;
        if deadline <= now_unix() {
            return Err(StoreError::DeadlineExceeded);
        }
        let mut control = self.control.lock().map_err(|_| StoreError::NotReady)?;
        let marker_path = self.marker_path(&request.server_id, &request.backup_id);
        if let Some(existing) = read_marker(&marker_path)? {
            if existing.request.as_ref() != Some(&request) {
                return Err(StoreError::Conflict);
            }
            return Ok(RegisteredJob {
                request,
                cancel: Arc::new(AtomicBool::new(existing.cancelled)),
                status: status_from_marker(&existing),
                run: false,
            });
        }
        if control.busy {
            return Err(StoreError::Busy);
        }
        let final_path = self.final_path(&request.server_id, &request.backup_id);
        if final_path.exists() {
            return Err(StoreError::Conflict);
        }
        let capacity = self.capacity()?;
        if capacity.used_bytes >= self.quota_bytes {
            return Err(StoreError::QuotaExceeded);
        }
        if capacity.archive_budget_bytes == 0 {
            return Err(StoreError::DiskInsufficient);
        }
        let marker = Marker {
            version: PROTOCOL_VERSION,
            request: Some(request.clone()),
            state: "RUNNING".to_string(),
            manifest: None,
            manifest_sha256: None,
            error: None,
            cancelled: false,
            created_at: format_utc_iso(now_unix()),
        };
        write_marker(&marker_path, &marker)?;
        let cancel = Arc::new(AtomicBool::new(false));
        control.busy = true;
        control.active = Some((request.server_id.clone(), request.backup_id.clone()));
        control.cancel = Some(cancel.clone());
        Ok(RegisteredJob {
            status: status_from_marker(&marker),
            request,
            cancel,
            run: true,
        })
    }

    pub fn status(&self, server_id: &str, backup_id: &str) -> Result<BackupStatus, StoreError> {
        let marker =
            read_marker(&self.marker_path(server_id, backup_id))?.ok_or(StoreError::NotFound)?;
        Ok(status_with_ids(&marker, server_id, backup_id))
    }

    pub fn cancel(&self, server_id: &str, backup_id: &str) -> Result<BackupStatus, StoreError> {
        let marker_path = self.marker_path(server_id, backup_id);
        let control = self.control.lock().map_err(|_| StoreError::NotReady)?;
        if let Some(mut marker) = read_marker(&marker_path)? {
            if marker.state == "SUCCEEDED" || marker.state == "FAILED" {
                return Ok(status_with_ids(&marker, server_id, backup_id));
            }
            marker.cancelled = true;
            let same_active =
                control
                    .active
                    .as_ref()
                    .is_some_and(|(active_server, active_backup)| {
                        active_server == server_id && active_backup == backup_id
                    });
            if control.busy {
                if same_active {
                    if let Some(cancel) = &control.cancel {
                        cancel.store(true, Ordering::Relaxed);
                    }
                }
                write_marker(&marker_path, &marker)?;
                return Ok(status_with_ids(&marker, server_id, backup_id));
            }
            let final_path = self.final_path(server_id, backup_id);
            if final_path.exists() {
                // A final pair exists but no worker is active: do not certify
                // failure over a possible published artifact. Slice 2/verification
                // resolves this later; keep the durable ambiguous state.
                marker.state = "AMBIGUOUS".to_string();
                marker.error = Some("OUTCOME_UNKNOWN".to_string());
                write_marker(&marker_path, &marker)?;
                return Ok(status_with_ids(&marker, server_id, backup_id));
            }
            let stage_path = self
                .roots
                .backup_root_path
                .join(STAGE_ROOT)
                .join(server_id)
                .join(backup_id);
            if stage_path.exists() {
                if fs::remove_dir_all(&stage_path).is_err() {
                    marker.state = "AMBIGUOUS".to_string();
                    marker.error = Some("OUTCOME_UNKNOWN".to_string());
                    write_marker(&marker_path, &marker)?;
                    return Ok(status_with_ids(&marker, server_id, backup_id));
                }
                if let Some(parent) = stage_path.parent() {
                    let _ = File::open(parent).and_then(|file| file.sync_all());
                }
            }
            marker.state = "FAILED".to_string();
            marker.error = Some("CANCELLED".to_string());
            write_marker(&marker_path, &marker)?;
            return Ok(status_with_ids(&marker, server_id, backup_id));
        }
        let marker = Marker {
            version: PROTOCOL_VERSION,
            request: None,
            state: "FAILED".to_string(),
            manifest: None,
            manifest_sha256: None,
            error: Some("CANCELLED".to_string()),
            cancelled: true,
            created_at: format_utc_iso(now_unix()),
        };
        write_marker(&marker_path, &marker)?;
        Ok(status_with_ids(&marker, server_id, backup_id))
    }

    pub fn run_job(self: Arc<Self>, request: BackupRequest, cancel: Arc<AtomicBool>) {
        let marker_path = self.marker_path(&request.server_id, &request.backup_id);
        let stage_rel = format!("{STAGE_ROOT}/{}/{}", request.server_id, request.backup_id);
        let final_rel = format!("{FINAL_ROOT}/{}/{}", request.server_id, request.backup_id);
        let stage_path = self.roots.backup_root_path.join(&stage_rel);
        let result = self.run_job_inner(&request, &cancel, &stage_path, &final_rel);
        match result {
            Ok((manifest, manifest_sha)) => {
                let marker = Marker {
                    version: PROTOCOL_VERSION,
                    request: Some(request.clone()),
                    state: "SUCCEEDED".to_string(),
                    manifest: Some(manifest),
                    manifest_sha256: Some(manifest_sha),
                    error: None,
                    cancelled: false,
                    created_at: format_utc_iso(now_unix()),
                };
                if write_marker(&marker_path, &marker).is_err() {
                    let _ = self.mark_ambiguous(&marker_path, &request, "OUTCOME_UNKNOWN");
                }
            }
            Err(error) => {
                let final_path = self.final_path(&request.server_id, &request.backup_id);
                if final_path.exists() {
                    let _ = self.mark_ambiguous(&marker_path, &request, "OUTCOME_UNKNOWN");
                } else {
                    let _ = fs::remove_dir_all(&stage_path);
                    let code = if error == ArchiveError::Cancelled {
                        "CANCELLED"
                    } else {
                        error.code()
                    };
                    let _ = self.mark_failed(&marker_path, &request, code);
                }
            }
        }
        if let Ok(mut control) = self.control.lock() {
            control.busy = false;
            control.active = None;
            control.cancel = None;
        }
    }

    fn run_job_inner(
        &self,
        request: &BackupRequest,
        cancel: &AtomicBool,
        stage_path: &Path,
        final_rel: &str,
    ) -> Result<(ManifestV1, String), ArchiveError> {
        if cancel.load(Ordering::Relaxed) {
            return Err(ArchiveError::Cancelled);
        }
        let deadline = parse_utc_iso(&request.deadline_at).ok_or(ArchiveError::DeadlineExceeded)?;
        let remaining = deadline.saturating_sub(now_unix());
        if remaining <= 0 {
            return Err(ArchiveError::DeadlineExceeded);
        }
        let capacity = self.capacity().map_err(|_| ArchiveError::IoFailed)?;
        if capacity.archive_budget_bytes == 0 {
            return Err(ArchiveError::LimitExceeded);
        }
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(stage_path)
            .map_err(|_| ArchiveError::IoFailed)?;
        let archive_path = stage_path.join("archive.tar.gz");
        let archive_file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&archive_path)
            .map_err(|_| ArchiveError::IoFailed)?;
        let limits = effective_limits(&request.limits, remaining);
        let outcome = write_server_archive(
            &self.roots.data_root,
            &request.server_id,
            limits,
            capacity.archive_budget_bytes,
            archive_file,
            cancel,
        )?;
        if cancel.load(Ordering::Relaxed) {
            return Err(ArchiveError::Cancelled);
        }
        if now_unix() >= deadline {
            return Err(ArchiveError::DeadlineExceeded);
        }
        let manifest = ManifestV1 {
            manifest_version: MANIFEST_VERSION,
            backup_id: request.backup_id.clone(),
            server_id: request.server_id.clone(),
            version: request.minecraft_version.clone(),
            created_at: outcome.created_at,
            format: "tar.gz".to_string(),
            archive_bytes: outcome.archive_bytes,
            source_bytes: outcome.source_bytes,
            largest_file_bytes: outcome.largest_file_bytes,
            entries: outcome.entries,
            duration_ms: outcome.duration_ms,
            sha256: outcome.sha256,
            exclusion_policy: EXCLUSION_POLICY.to_string(),
        };
        let bytes = manifest_bytes(&manifest).map_err(|_| ArchiveError::IoFailed)?;
        let manifest_sha = manifest_sha256(&manifest).map_err(|_| ArchiveError::IoFailed)?;
        let manifest_path = stage_path.join("manifest.json");
        let mut manifest_file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&manifest_path)
            .map_err(|_| ArchiveError::IoFailed)?;
        manifest_file
            .write_all(&bytes)
            .map_err(|_| ArchiveError::IoFailed)?;
        manifest_file
            .sync_all()
            .map_err(|_| ArchiveError::IoFailed)?;
        sync_job_dir(stage_path)?;
        let final_parent = self
            .roots
            .backup_root_path
            .join(FINAL_ROOT)
            .join(&request.server_id);
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&final_parent)
            .map_err(|_| ArchiveError::IoFailed)?;
        let stage_relative = RelativePath::parse(&format!(
            "{STAGE_ROOT}/{}/{}",
            request.server_id, request.backup_id
        ))
        .map_err(|_| ArchiveError::IoFailed)?;
        let final_relative = RelativePath::parse(final_rel).map_err(|_| ArchiveError::IoFailed)?;
        rename_no_replace(
            self.roots.backup_root.as_fd(),
            &stage_relative,
            &final_relative,
        )
        .map_err(|_| ArchiveError::IoFailed)?;
        sync_job_dir(&final_parent)?;
        sync_job_dir(&self.roots.backup_root_path)?;
        Ok((manifest, manifest_sha))
    }

    fn mark_failed(
        &self,
        marker_path: &Path,
        request: &BackupRequest,
        code: &str,
    ) -> Result<(), StoreError> {
        let marker = Marker {
            version: PROTOCOL_VERSION,
            request: Some(request.clone()),
            state: "FAILED".to_string(),
            manifest: None,
            manifest_sha256: None,
            error: Some(code.to_string()),
            cancelled: code == "CANCELLED",
            created_at: format_utc_iso(now_unix()),
        };
        write_marker(marker_path, &marker)
    }

    fn mark_ambiguous(
        &self,
        marker_path: &Path,
        request: &BackupRequest,
        code: &str,
    ) -> Result<(), StoreError> {
        let marker = Marker {
            version: PROTOCOL_VERSION,
            request: Some(request.clone()),
            state: "AMBIGUOUS".to_string(),
            manifest: None,
            manifest_sha256: None,
            error: Some(code.to_string()),
            cancelled: false,
            created_at: format_utc_iso(now_unix()),
        };
        write_marker(marker_path, &marker)
    }

    fn marker_path(&self, server_id: &str, backup_id: &str) -> PathBuf {
        self.roots
            .backup_root_path
            .join(OPS_ROOT)
            .join(server_id)
            .join(format!("{backup_id}.json"))
    }

    fn final_path(&self, server_id: &str, backup_id: &str) -> PathBuf {
        self.roots
            .backup_root_path
            .join(FINAL_ROOT)
            .join(server_id)
            .join(backup_id)
    }
}

fn validate_request(request: &BackupRequest) -> Result<(), StoreError> {
    if !crate::protocol::is_canonical_uuid_v4(&request.server_id)
        || !crate::protocol::is_canonical_uuid_v4(&request.backup_id)
        || !crate::protocol::is_valid_minecraft_version(&request.minecraft_version)
    {
        return Err(StoreError::LimitExceeded);
    }
    let limits = &request.limits;
    if limits.archive_bytes == 0
        || limits.source_bytes == 0
        || limits.entries == 0
        || limits.file_bytes == 0
        || limits.duration_ms == 0
        || limits.archive_bytes > HARD_ARCHIVE_BYTES
        || limits.source_bytes > HARD_SOURCE_BYTES
        || limits.entries > HARD_ENTRIES
        || limits.file_bytes > HARD_FILE_BYTES
        || limits.duration_ms > HARD_DURATION_MS
    {
        return Err(StoreError::LimitExceeded);
    }
    Ok(())
}

fn effective_limits(limits: &BackupLimits, remaining_seconds: i64) -> ArchiveLimits {
    let duration_ms = limits
        .duration_ms
        .min(HARD_DURATION_MS)
        .min(u64::try_from(remaining_seconds.saturating_mul(1000)).unwrap_or(u64::MAX));
    ArchiveLimits {
        archive_bytes: limits.archive_bytes.min(HARD_ARCHIVE_BYTES),
        source_bytes: limits.source_bytes.min(HARD_SOURCE_BYTES),
        entries: limits.entries.min(HARD_ENTRIES),
        file_bytes: limits.file_bytes.min(HARD_FILE_BYTES),
        duration: Duration::from_millis(duration_ms),
    }
}

fn status_with_ids(marker: &Marker, server_id: &str, backup_id: &str) -> BackupStatus {
    let mut status = status_from_marker(marker);
    status.server_id = server_id.to_string();
    status.backup_id = backup_id.to_string();
    status
}

fn status_from_marker(marker: &Marker) -> BackupStatus {
    BackupStatus {
        version: PROTOCOL_VERSION,
        server_id: marker
            .request
            .as_ref()
            .map(|request| request.server_id.clone())
            .unwrap_or_default(),
        backup_id: marker
            .request
            .as_ref()
            .map(|request| request.backup_id.clone())
            .unwrap_or_default(),
        state: marker.state.clone(),
        manifest: marker.manifest.clone(),
        manifest_sha256: marker.manifest_sha256.clone(),
        error: marker.error.clone(),
    }
}

fn read_marker(path: &Path) -> Result<Option<Marker>, StoreError> {
    if !path.exists() {
        return Ok(None);
    }
    read_marker_file(path).map(Some)
}

fn read_marker_file(path: &Path) -> Result<Marker, StoreError> {
    let bytes = fs::read(path).map_err(|_| StoreError::NotReady)?;
    serde_json::from_slice(&bytes).map_err(|_| StoreError::NotReady)
}

fn write_marker(path: &Path, marker: &Marker) -> Result<(), StoreError> {
    let parent = path.parent().ok_or(StoreError::IoFailed)?;
    fs::create_dir_all(parent).map_err(|_| StoreError::IoFailed)?;
    let temporary = path.with_extension("json.tmp");
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(&temporary)
        .map_err(|_| StoreError::IoFailed)?;
    serde_json::to_writer(&mut file, marker).map_err(|_| StoreError::IoFailed)?;
    file.sync_all().map_err(|_| StoreError::IoFailed)?;
    fs::rename(&temporary, path).map_err(|_| StoreError::IoFailed)?;
    File::open(parent)
        .and_then(|file| file.sync_all())
        .map_err(|_| StoreError::IoFailed)?;
    Ok(())
}

fn write_marker_file(path: &Path, marker: &Marker) -> Result<(), StoreError> {
    write_marker(path, marker)
}

fn sync_job_dir(path: &Path) -> Result<(), ArchiveError> {
    File::open(path)
        .and_then(|file| file.sync_all())
        .map_err(|_| ArchiveError::IoFailed)
}

fn map_quota_error(error: QuotaError) -> StoreError {
    match error {
        QuotaError::NotReady => StoreError::NotReady,
        QuotaError::IoFailed => StoreError::IoFailed,
    }
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| i64::try_from(value.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    struct Fixture {
        root: PathBuf,
        roots: Roots,
    }

    impl Fixture {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let root =
                std::env::temp_dir().join(format!("fs-helper-store-{}-{id}", std::process::id()));
            let data = root.join("data");
            let backups = root.join("backups");
            let server_id = "11111111-1111-4111-8111-111111111111";
            fs::create_dir_all(data.join(server_id)).expect("data");
            fs::write(data.join(server_id).join("level.dat"), b"level").expect("level");
            fs::create_dir_all(&backups).expect("backups");
            let roots = Roots {
                data_root: Arc::new(File::open(&data).expect("data fd")),
                backup_root: Arc::new(File::open(&backups).expect("backup fd")),
                data_root_path: data,
                backup_root_path: backups,
            };
            Self { root, roots }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn request() -> BackupRequest {
        BackupRequest {
            server_id: "11111111-1111-4111-8111-111111111111".into(),
            backup_id: "22222222-2222-4222-8222-222222222222".into(),
            minecraft_version: "1.21.1".into(),
            deadline_at: format_utc_iso(now_unix() + 60),
            limits: BackupLimits {
                archive_bytes: 10_000_000,
                source_bytes: 10_000_000,
                entries: 100,
                file_bytes: 1_000_000,
                duration_ms: 60_000,
            },
        }
    }

    fn make_store(fixture: &Fixture) -> Store {
        Store::open(fixture.roots.clone(), 100_000_000, 0).expect("store")
    }

    #[test]
    fn register_is_busy_until_job_finishes_and_repeats_are_stable() {
        let fixture = Fixture::new();
        let store = Arc::new(make_store(&fixture));
        let first = store.register(request()).expect("register");
        assert_eq!(first.status.state, "RUNNING");
        let repeated = store.register(request()).expect("repeat");
        assert_eq!(repeated.status.state, "RUNNING");
        let mut other = request();
        other.backup_id = "33333333-3333-4333-8333-333333333333".into();
        assert!(matches!(store.register(other), Err(StoreError::Busy)));
    }

    #[test]
    fn cancel_unknown_id_writes_a_tombstone() {
        let fixture = Fixture::new();
        let store = make_store(&fixture);
        let status = store
            .cancel(
                "11111111-1111-4111-8111-111111111111",
                "33333333-3333-4333-8333-333333333333",
            )
            .expect("cancel");
        assert_eq!(status.state, "FAILED");
        assert_eq!(status.error.as_deref(), Some("CANCELLED"));
    }

    fn marker_for(request: &BackupRequest, state: &str) -> Marker {
        Marker {
            version: PROTOCOL_VERSION,
            request: Some(request.clone()),
            state: state.to_string(),
            manifest: None,
            manifest_sha256: None,
            error: None,
            cancelled: false,
            created_at: format_utc_iso(now_unix()),
        }
    }

    #[test]
    fn tombstone_and_status_use_path_ids() {
        let fixture = Fixture::new();
        let store = make_store(&fixture);
        let server = "11111111-1111-4111-8111-111111111111";
        let backup = "33333333-3333-4333-8333-333333333333";
        let status = store.cancel(server, backup).expect("tombstone cancel");
        assert_eq!(status.server_id, server);
        assert_eq!(status.backup_id, backup);
        assert_eq!(status.state, "FAILED");
        assert_eq!(status.error.as_deref(), Some("CANCELLED"));
        let read = store.status(server, backup).expect("tombstone status");
        assert_eq!(read.server_id, server);
        assert_eq!(read.backup_id, backup);
        assert_eq!(read.state, "FAILED");
    }

    #[test]
    fn cancel_other_op_does_not_cancel_the_active_job() {
        let fixture = Fixture::new();
        let store = Arc::new(make_store(&fixture));
        let first = store.register(request()).expect("first register");
        let mut second_request = request();
        second_request.backup_id = "33333333-3333-4333-8333-333333333333".into();
        write_marker(
            &store.marker_path(&second_request.server_id, &second_request.backup_id),
            &marker_for(&second_request, "RUNNING"),
        )
        .expect("second marker");
        let second_status = store
            .cancel(&second_request.server_id, &second_request.backup_id)
            .expect("cancel second");
        assert_eq!(second_status.state, "RUNNING");
        let second_marker = read_marker_file(
            &store.marker_path(&second_request.server_id, &second_request.backup_id),
        )
        .expect("second marker");
        assert!(second_marker.cancelled);
        assert!(!first.cancel.load(Ordering::Relaxed));
        let first_status = store
            .status(&first.request.server_id, &first.request.backup_id)
            .expect("first status");
        assert_eq!(first_status.state, "RUNNING");
    }

    #[test]
    fn cancel_never_certifies_failed_over_a_final_artifact() {
        let fixture = Fixture::new();
        let store = make_store(&fixture);
        let request = request();
        let final_path = store.final_path(&request.server_id, &request.backup_id);
        fs::create_dir_all(&final_path).expect("final dir");
        fs::write(final_path.join("archive.tar.gz"), b"published").expect("archive");
        write_marker(
            &store.marker_path(&request.server_id, &request.backup_id),
            &marker_for(&request, "AMBIGUOUS"),
        )
        .expect("marker");
        let status = store
            .cancel(&request.server_id, &request.backup_id)
            .expect("cancel");
        assert_eq!(status.state, "AMBIGUOUS");
        assert_eq!(status.error.as_deref(), Some("OUTCOME_UNKNOWN"));
        assert!(final_path.exists());
    }

    #[test]
    fn cancel_removes_only_the_private_stage_before_failing() {
        let fixture = Fixture::new();
        let store = make_store(&fixture);
        let request = request();
        let stage_path = fixture
            .roots
            .backup_root_path
            .join(STAGE_ROOT)
            .join(&request.server_id)
            .join(&request.backup_id);
        fs::create_dir_all(&stage_path).expect("stage dir");
        fs::write(stage_path.join("archive.tar.gz"), b"partial").expect("partial");
        write_marker(
            &store.marker_path(&request.server_id, &request.backup_id),
            &marker_for(&request, "AMBIGUOUS"),
        )
        .expect("marker");
        let status = store
            .cancel(&request.server_id, &request.backup_id)
            .expect("cancel");
        assert_eq!(status.state, "FAILED");
        assert_eq!(status.error.as_deref(), Some("CANCELLED"));
        assert!(!stage_path.exists());
    }

    #[test]
    fn capacity_and_quota_refusal() {
        let fixture = Fixture::new();
        fs::write(fixture.roots.backup_root_path.join("orphan"), b"1234").expect("orphan");
        let store = Store::open(fixture.roots.clone(), 2, 0).expect("store");
        assert!(matches!(
            store.register(request()),
            Err(StoreError::QuotaExceeded)
        ));
    }

    #[test]
    fn startup_marks_running_marker_ambiguous() {
        let fixture = Fixture::new();
        let store = make_store(&fixture);
        let registered = store.register(request()).expect("register");
        let marker_path =
            store.marker_path(&registered.request.server_id, &registered.request.backup_id);
        let mut marker = read_marker_file(&marker_path).expect("marker");
        marker.state = "RUNNING".into();
        write_marker(&marker_path, &marker).expect("marker");
        drop(store);
        let reopened = make_store(&fixture);
        let status = reopened
            .status(&registered.request.server_id, &registered.request.backup_id)
            .expect("status");
        assert_eq!(status.state, "AMBIGUOUS");
    }

    #[test]
    fn job_publishes_manifest_and_archive_without_daemon() {
        let fixture = Fixture::new();
        let store = Arc::new(make_store(&fixture));
        let registered = store.register(request()).expect("register");
        store
            .clone()
            .run_job(registered.request.clone(), registered.cancel);
        let status = store
            .status(&registered.request.server_id, &registered.request.backup_id)
            .expect("status");
        assert_eq!(status.state, "SUCCEEDED", "{status:?}");
        assert!(status.manifest.is_some());
        let final_path = fixture
            .roots
            .backup_root_path
            .join("v1")
            .join(&registered.request.server_id)
            .join(&registered.request.backup_id);
        assert!(final_path.join("archive.tar.gz").exists());
        assert!(final_path.join("manifest.json").exists());
    }
}
