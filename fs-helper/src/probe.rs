use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::fd::{AsFd, AsRawFd};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::extract::{Json, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use crate::config::Roots;
use crate::download::DownloadState;
use crate::paths::{open_beneath, rename_exchange, rename_no_replace, PathError, RelativePath};
use crate::store::Store;

const PROBE_DIR: &str = ".minepanel-ops/probe";
static NEXT_PROBE_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
pub struct AppState {
    pub roots: Roots,
    pub token_digest: [u8; 32],
    pub probe_lock: Arc<Mutex<()>>,
    pub readiness: Arc<Mutex<Option<SourceRoot>>>,
    pub store: Arc<Store>,
    pub download: Arc<DownloadState>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResponse {
    pub version: u8,
    pub openat2: bool,
    pub exchange: bool,
    pub no_replace: bool,
    pub data_root: SourceRoot,
    pub backup_root_writable: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SourceRoot {
    pub device: String,
    pub inode: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub version: u8,
    pub ready: bool,
    pub source_root: SourceRoot,
}

#[derive(Debug, Serialize)]
pub struct VersionResponse {
    pub version: u8,
}

#[derive(Debug, Serialize)]
pub struct ErrorResponse {
    pub version: u8,
    pub error: &'static str,
}

#[derive(Debug)]
pub struct ProbeRequest {}

impl<'de> Deserialize<'de> for ProbeRequest {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct ProbeRequestVisitor;
        impl<'de> serde::de::Visitor<'de> for ProbeRequestVisitor {
            type Value = ProbeRequest;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("an empty JSON object")
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                if map.next_key::<String>()?.is_some() {
                    return Err(serde::de::Error::custom("probe request must be empty"));
                }
                Ok(ProbeRequest {})
            }
        }
        deserializer.deserialize_map(ProbeRequestVisitor)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeError {
    NotReady,
    IoFailed,
}

impl ProbeError {
    fn code(self) -> &'static str {
        match self {
            Self::NotReady => "NOT_READY",
            Self::IoFailed => "IO_FAILED",
        }
    }
}

pub async fn healthz(State(state): State<AppState>) -> Response {
    let readiness = state.readiness.lock().await;
    match readiness.as_ref() {
        Some(source_root) => Json(HealthResponse {
            version: 1,
            ready: true,
            source_root: source_root.clone(),
        })
        .into_response(),
        None => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(ErrorResponse {
                version: 1,
                error: "NOT_READY",
            }),
        )
            .into_response(),
    }
}

pub async fn version() -> Json<VersionResponse> {
    Json(VersionResponse { version: 1 })
}

pub async fn probe(State(state): State<AppState>, Json(_request): Json<ProbeRequest>) -> Response {
    let _slot = state.probe_lock.lock().await;
    let result = run_probe(&state.roots);
    let mut readiness = state.readiness.lock().await;
    match result {
        Ok(response) => {
            *readiness = Some(response.data_root.clone());
            Json(response).into_response()
        }
        Err(error) => {
            *readiness = None;
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(ErrorResponse {
                    version: 1,
                    error: error.code(),
                }),
            )
                .into_response()
        }
    }
}

pub fn startup_readiness(roots: &Roots) -> Option<SourceRoot> {
    run_probe(roots).ok().map(|response| response.data_root)
}

fn roots_ready(roots: &Roots) -> bool {
    fs::read_dir(&roots.data_root_path).is_ok()
        && fs::metadata(&roots.backup_root_path).is_ok_and(|metadata| metadata.is_dir())
}

fn source_root(roots: &Roots) -> Result<SourceRoot, ProbeError> {
    // SAFETY: fstat writes into a zeroed, correctly sized struct for the valid
    // opened data-root fd held in Roots for the process lifetime.
    let mut stat = unsafe { std::mem::zeroed::<libc::stat>() };
    let result = unsafe { libc::fstat(roots.data_root.as_raw_fd(), &mut stat) };
    if result != 0 {
        return Err(ProbeError::IoFailed);
    }
    Ok(SourceRoot {
        device: stat.st_dev.to_string(),
        inode: stat.st_ino.to_string(),
    })
}

fn run_probe(roots: &Roots) -> Result<ProbeResponse, ProbeError> {
    if !roots_ready(roots) {
        return Err(ProbeError::IoFailed);
    }
    let source_root = source_root(roots)?;
    let explicit_probe_root = std::env::var("FS_PROBE_ROOT")
        .ok()
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let probe_root_path = explicit_probe_root
        .clone()
        .unwrap_or_else(|| roots.data_root_path.clone());
    let probe_root = File::open(&probe_root_path).map_err(|_| ProbeError::IoFailed)?;
    if explicit_probe_root.is_some() {
        let probe_meta = probe_root.metadata().map_err(|_| ProbeError::IoFailed)?;
        let data_meta = roots
            .data_root
            .metadata()
            .map_err(|_| ProbeError::IoFailed)?;
        // an operator-supplied probe root must live on the real data filesystem
        // and must not be the data root itself
        if probe_meta.dev() != data_meta.dev() || probe_meta.ino() == data_meta.ino() {
            return Err(ProbeError::IoFailed);
        }
    }
    let data_probe_root = probe_root_path.join(PROBE_DIR);
    fs::create_dir_all(&data_probe_root).map_err(|_| ProbeError::IoFailed)?;
    let mut data_guard = TempArtifactGuard::new(data_probe_root.clone());
    probe_openat2_data(&probe_root, &data_probe_root, &mut data_guard)?;
    probe_exchange_data(&probe_root, &data_probe_root, &mut data_guard)?;
    if !data_guard.created_ok {
        return Err(ProbeError::IoFailed);
    }
    let backup_probe_root = roots.backup_root_path.join(PROBE_DIR);
    fs::create_dir_all(&backup_probe_root).map_err(|_| ProbeError::IoFailed)?;
    let mut backup_guard = TempArtifactGuard::new(backup_probe_root.clone());
    probe_no_replace(roots, &backup_probe_root, &mut backup_guard)?;
    if !backup_guard.created_ok {
        return Err(ProbeError::IoFailed);
    }

    Ok(ProbeResponse {
        version: 1,
        openat2: true,
        exchange: true,
        no_replace: true,
        data_root: source_root,
        backup_root_writable: true,
    })
}

fn probe_openat2_data(
    probe_root_fd: &File,
    probe_root: &Path,
    guard: &mut TempArtifactGuard,
) -> Result<(), ProbeError> {
    let (dir_name, dir) = guard.new_dir("openat2")?;
    let file = dir.join("probe.txt");
    write_fsync(&file, b"openat2-probe")?;
    sync_dir(&dir)?;
    let relative = RelativePath::parse(&format!("{PROBE_DIR}/{dir_name}/probe.txt"))
        .map_err(|_| ProbeError::IoFailed)?;
    open_beneath(probe_root_fd.as_fd(), &relative, libc::O_RDONLY, 0).map_err(map_path_error)?;
    sync_dir(probe_root)?;
    Ok(())
}

fn probe_exchange_data(
    probe_root_fd: &File,
    probe_root: &Path,
    guard: &mut TempArtifactGuard,
) -> Result<(), ProbeError> {
    let (first_name, first) = guard.new_dir("exchange-a")?;
    let (second_name, second) = guard.new_dir("exchange-b")?;
    write_fsync(&first.join("content"), b"a")?;
    write_fsync(&second.join("content"), b"b")?;
    sync_dir(&first)?;
    sync_dir(&second)?;
    let first_relative = RelativePath::parse(&format!("{PROBE_DIR}/{first_name}"))
        .map_err(|_| ProbeError::IoFailed)?;
    let second_relative = RelativePath::parse(&format!("{PROBE_DIR}/{second_name}"))
        .map_err(|_| ProbeError::IoFailed)?;
    rename_exchange(probe_root_fd.as_fd(), &first_relative, &second_relative)
        .map_err(map_path_error)?;
    sync_dir(&first)?;
    sync_dir(&second)?;
    sync_dir(probe_root)?;
    if !read_matches(&first.join("content"), b"b") || !read_matches(&second.join("content"), b"a") {
        return Err(ProbeError::IoFailed);
    }
    Ok(())
}

fn probe_no_replace(
    roots: &Roots,
    probe_root: &Path,
    guard: &mut TempArtifactGuard,
) -> Result<(), ProbeError> {
    let (source_name, source) = guard.new_dir("publish-source")?;
    write_fsync(&source.join("payload"), b"no-replace")?;
    sync_dir(&source)?;
    let destination_name = guard.unique_name("publish-destination");
    let destination = probe_root.join(&destination_name);
    if destination.exists() {
        return Err(ProbeError::IoFailed);
    }
    guard.register(destination.clone());
    let source_relative = RelativePath::parse(&format!("{PROBE_DIR}/{source_name}"))
        .map_err(|_| ProbeError::IoFailed)?;
    let destination_relative = RelativePath::parse(&format!("{PROBE_DIR}/{destination_name}"))
        .map_err(|_| ProbeError::IoFailed)?;
    rename_no_replace(
        roots.backup_root.as_fd(),
        &source_relative,
        &destination_relative,
    )
    .map_err(map_path_error)?;
    sync_dir(probe_root)?;
    if source.exists() || !read_matches(&destination.join("payload"), b"no-replace") {
        return Err(ProbeError::IoFailed);
    }

    let (second_source_name, second_source) = guard.new_dir("publish-source-existing")?;
    write_fsync(&second_source.join("payload"), b"must-not-replace")?;
    sync_dir(&second_source)?;
    let second_source_relative = RelativePath::parse(&format!("{PROBE_DIR}/{second_source_name}"))
        .map_err(|_| ProbeError::IoFailed)?;
    match rename_no_replace(
        roots.backup_root.as_fd(),
        &second_source_relative,
        &destination_relative,
    ) {
        Err(PathError::Io(io::ErrorKind::AlreadyExists)) => {}
        _ => return Err(ProbeError::IoFailed),
    }
    if !read_matches(&destination.join("payload"), b"no-replace") {
        return Err(ProbeError::IoFailed);
    }
    Ok(())
}

fn write_fsync(path: &Path, contents: &[u8]) -> Result<(), ProbeError> {
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(path)
        .map_err(|_| ProbeError::IoFailed)?;
    file.write_all(contents).map_err(|_| ProbeError::IoFailed)?;
    file.sync_all().map_err(|_| ProbeError::IoFailed)
}

fn sync_dir(path: &Path) -> Result<(), ProbeError> {
    File::open(path)
        .and_then(|file| file.sync_all())
        .map_err(|_| ProbeError::IoFailed)
}

fn read_matches(path: &Path, expected: &[u8]) -> bool {
    fs::read(path).is_ok_and(|value| value == expected)
}

fn map_path_error(error: PathError) -> ProbeError {
    match error {
        PathError::Unsupported => ProbeError::NotReady,
        _ => ProbeError::IoFailed,
    }
}

struct TempArtifactGuard {
    root: PathBuf,
    paths: Vec<PathBuf>,
    created_ok: bool,
}

impl TempArtifactGuard {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            paths: Vec::new(),
            created_ok: true,
        }
    }

    fn unique_name(&self, label: &str) -> String {
        let id = NEXT_PROBE_ID.fetch_add(1, Ordering::Relaxed);
        format!("fs-helper-probe-{label}-{}-{id}", std::process::id())
    }

    fn new_dir(&mut self, label: &str) -> Result<(String, PathBuf), ProbeError> {
        let name = self.unique_name(label);
        let path = self.root.join(&name);
        fs::create_dir(&path).map_err(|_| ProbeError::IoFailed)?;
        self.register(path.clone());
        Ok((name, path))
    }

    fn register(&mut self, path: PathBuf) {
        if !path.starts_with(&self.root) {
            self.created_ok = false;
            return;
        }
        self.paths.push(path);
    }
}

impl Drop for TempArtifactGuard {
    fn drop(&mut self) {
        for path in self.paths.iter().rev() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    struct Fixture {
        root: PathBuf,
        roots: Roots,
    }

    impl Fixture {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let root =
                std::env::temp_dir().join(format!("fs-helper-probe-{}-{id}", std::process::id()));
            let data = root.join("data");
            let backups = root.join("backups");
            fs::create_dir_all(&data).expect("data");
            fs::create_dir_all(&backups).expect("backups");
            let data_root = File::open(&data).expect("data fd");
            let backup_root = File::open(&backups).expect("backup fd");
            let roots = Roots {
                data_root: Arc::new(data_root),
                backup_root: Arc::new(backup_root),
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

    #[test]
    fn probe_reports_the_required_shape_and_leaves_no_temp_artifacts() {
        let fixture = Fixture::new();
        let response = run_probe(&fixture.roots).expect("probe succeeds");
        assert_eq!(response.version, 1);
        assert!(response.openat2);
        assert!(response.exchange);
        assert!(response.no_replace);
        assert!(response.backup_root_writable);
        assert!(!response.data_root.device.is_empty());
        assert!(!response.data_root.inode.is_empty());
        let expected = source_root(&fixture.roots).expect("source root fd");
        assert_eq!(response.data_root.device, expected.device);
        assert_eq!(response.data_root.inode, expected.inode);
        let probe_root = fixture.roots.backup_root_path.join(PROBE_DIR);
        let leftovers = fs::read_dir(probe_root).expect("probe root").count();
        assert_eq!(leftovers, 0);
    }

    #[test]
    fn health_response_shape_is_exact() {
        let value = serde_json::to_value(HealthResponse {
            version: 1,
            ready: true,
            source_root: SourceRoot {
                device: "2049".to_string(),
                inode: "42".to_string(),
            },
        })
        .expect("health json");
        assert_eq!(
            value,
            serde_json::json!({
                "version": 1,
                "ready": true,
                "sourceRoot": {"device": "2049", "inode": "42"}
            })
        );
    }

    #[test]
    fn probe_request_accepts_only_an_empty_object() {
        assert!(serde_json::from_str::<ProbeRequest>("{}").is_ok());
        assert!(serde_json::from_str::<ProbeRequest>("{\"extra\":true}").is_err());
        assert!(serde_json::from_str::<ProbeRequest>("[]").is_err());
    }

    #[test]
    fn probe_temp_guard_removes_created_directories() {
        let fixture = Fixture::new();
        let probe_root = fixture.roots.backup_root_path.join(PROBE_DIR);
        fs::create_dir_all(&probe_root).expect("probe root");
        {
            let mut guard = TempArtifactGuard::new(probe_root.clone());
            let (_, path) = guard.new_dir("guard").expect("temp dir");
            assert!(path.exists());
        }
        assert_eq!(fs::read_dir(&probe_root).expect("probe root").count(), 0);
    }
}
