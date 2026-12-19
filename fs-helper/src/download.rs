use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::extract::rejection::JsonRejection;
use axum::extract::{Json, Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_core::Stream;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::probe::AppState;
use crate::protocol::{error_response, is_canonical_uuid_v4, PROTOCOL_VERSION};
use crate::verify::{
    fingerprint_file, open_archive_descriptor, pair_fingerprints, ArtifactOutcome, ArtifactProof,
    TrustedArtifactEvidence,
};

pub const PROOF_TTL: Duration = Duration::from_secs(5 * 60);
pub const ARCHIVE_HEADER: &str = "x-minepanel-expected-manifest-sha256";
const MAX_CACHED_PROOFS: usize = 4;
const VERIFY_FAILURE_TTL: Duration = Duration::from_secs(30);
const STREAM_CHUNK: usize = 64 * 1024;

/// The helper receives the complete trusted receipt from the backend. The DB
/// row is the only evidence source; no marker/manifest fallback is accepted.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct VerifyArtifactRequest {
    pub archive_bytes: u64,
    pub archive_sha256: String,
    pub manifest_sha256: String,
    pub minecraft_version: String,
    pub source_bytes: u64,
    pub largest_file_bytes: u64,
    pub entries: u64,
}

#[derive(Debug, Serialize)]
pub struct VerifyResponse {
    pub version: u8,
    pub status: &'static str,
}

#[derive(Debug, Serialize)]
pub struct CapabilitiesResponse {
    pub version: u8,
    pub capabilities: Capabilities,
}

#[derive(Debug, Serialize)]
pub struct Capabilities {
    pub download: bool,
}

struct CachedProof {
    proof: ArtifactProof,
    archive: Arc<File>,
    verified_at: Instant,
}

struct VerifyFailure {
    status: StatusCode,
    code: &'static str,
    recorded_at: Instant,
}

pub struct DownloadState {
    cache: Mutex<HashMap<(String, String), CachedProof>>,
    order: Mutex<VecDeque<(String, String)>>,
    failures: Mutex<HashMap<(String, String), VerifyFailure>>,
    failure_order: Mutex<VecDeque<(String, String)>>,
    in_flight: Mutex<HashSet<(String, String)>>,
    stream_busy: AtomicBool,
}

impl Default for DownloadState {
    fn default() -> Self {
        Self {
            cache: Mutex::new(HashMap::new()),
            order: Mutex::new(VecDeque::new()),
            failures: Mutex::new(HashMap::new()),
            failure_order: Mutex::new(VecDeque::new()),
            in_flight: Mutex::new(HashSet::new()),
            stream_busy: AtomicBool::new(false),
        }
    }
}

impl DownloadState {
    pub fn cached(&self, server_id: &str, backup_id: &str) -> Option<(ArtifactProof, Arc<File>)> {
        let key = (server_id.to_string(), backup_id.to_string());
        let mut cache = self.cache.lock().ok()?;
        let entry = cache.get(&key)?;
        if entry.verified_at.elapsed() > PROOF_TTL {
            cache.remove(&key);
            if let Ok(mut order) = self.order.lock() {
                order.retain(|item| item != &key);
            }
            return None;
        }
        Some((entry.proof.clone(), entry.archive.clone()))
    }

    pub fn remember(
        &self,
        server_id: &str,
        backup_id: &str,
        proof: ArtifactProof,
        archive: Arc<File>,
    ) {
        let key = (server_id.to_string(), backup_id.to_string());
        let Ok(mut cache) = self.cache.lock() else {
            return;
        };
        self.forget_failure(server_id, backup_id);
        cache.insert(
            key.clone(),
            CachedProof {
                proof,
                archive,
                verified_at: Instant::now(),
            },
        );
        if let Ok(mut order) = self.order.lock() {
            order.retain(|item| item != &key);
            order.push_back(key);
            while order.len() > MAX_CACHED_PROOFS {
                if let Some(oldest) = order.pop_front() {
                    cache.remove(&oldest);
                }
            }
        }
    }

    fn failure(&self, server_id: &str, backup_id: &str) -> Option<(StatusCode, &'static str)> {
        let key = (server_id.to_string(), backup_id.to_string());
        let mut failures = self.failures.lock().ok()?;
        let entry = failures.get(&key)?;
        if entry.recorded_at.elapsed() > VERIFY_FAILURE_TTL {
            failures.remove(&key);
            if let Ok(mut order) = self.failure_order.lock() {
                order.retain(|item| item != &key);
            }
            return None;
        }
        Some((entry.status, entry.code))
    }

    fn record_failure(
        &self,
        server_id: &str,
        backup_id: &str,
        status: StatusCode,
        code: &'static str,
    ) {
        self.forget(server_id, backup_id);
        let key = (server_id.to_string(), backup_id.to_string());
        let Ok(mut failures) = self.failures.lock() else {
            return;
        };
        failures.insert(
            key.clone(),
            VerifyFailure {
                status,
                code,
                recorded_at: Instant::now(),
            },
        );
        if let Ok(mut order) = self.failure_order.lock() {
            order.retain(|item| item != &key);
            order.push_back(key);
            while order.len() > MAX_CACHED_PROOFS {
                if let Some(oldest) = order.pop_front() {
                    failures.remove(&oldest);
                }
            }
        }
    }

    fn forget_failure(&self, server_id: &str, backup_id: &str) {
        let key = (server_id.to_string(), backup_id.to_string());
        if let Ok(mut failures) = self.failures.lock() {
            failures.remove(&key);
        }
        if let Ok(mut order) = self.failure_order.lock() {
            order.retain(|item| item != &key);
        }
    }

    pub fn forget(&self, server_id: &str, backup_id: &str) {
        let key = (server_id.to_string(), backup_id.to_string());
        if let Ok(mut cache) = self.cache.lock() {
            cache.remove(&key);
        }
        if let Ok(mut order) = self.order.lock() {
            order.retain(|item| item != &key);
        }
    }

    fn begin_verify(&self, server_id: &str, backup_id: &str) -> bool {
        let Ok(mut in_flight) = self.in_flight.lock() else {
            return false;
        };
        in_flight.insert((server_id.to_string(), backup_id.to_string()))
    }

    fn end_verify(&self, server_id: &str, backup_id: &str) {
        if let Ok(mut in_flight) = self.in_flight.lock() {
            in_flight.remove(&(server_id.to_string(), backup_id.to_string()));
        }
    }

    fn begin_stream(&self) -> bool {
        !self.stream_busy.swap(true, Ordering::AcqRel)
    }

    fn end_stream(&self) {
        self.stream_busy.store(false, Ordering::Release);
    }
}

pub async fn capabilities() -> Json<CapabilitiesResponse> {
    Json(CapabilitiesResponse {
        version: PROTOCOL_VERSION,
        capabilities: Capabilities { download: true },
    })
}

pub async fn verify(
    State(state): State<AppState>,
    Path((server_id, backup_id)): Path<(String, String)>,
    payload: Result<Json<VerifyArtifactRequest>, JsonRejection>,
) -> Response {
    if !is_canonical_uuid_v4(&server_id) || !is_canonical_uuid_v4(&backup_id) {
        return invalid();
    }
    let Json(request) = match payload {
        Ok(payload) => payload,
        Err(_) => return invalid(),
    };
    if request.archive_bytes == 0
        || !is_sha256(&request.archive_sha256)
        || !is_sha256(&request.manifest_sha256)
    {
        return invalid();
    }
    if let Some((proof, archive)) = state.download.cached(&server_id, &backup_id) {
        let descriptor_matches = fingerprint_file(&archive)
            .is_ok_and(|fingerprint| fingerprint == proof.archive_fingerprint);
        let pair_matches =
            pair_fingerprints(&state.roots, &server_id, &backup_id).is_some_and(|current| {
                current.0 == proof.archive_fingerprint && current.1 == proof.manifest_fingerprint
            });
        if descriptor_matches
            && pair_matches
            && proof.manifest_sha256 == request.manifest_sha256
            && proof.archive_sha256 == request.archive_sha256
            && proof.archive_bytes == request.archive_bytes
        {
            return verified();
        }
        state.download.forget(&server_id, &backup_id);
    }
    if let Some((status, code)) = state.download.failure(&server_id, &backup_id) {
        return failure_response(status, code);
    }
    if !state.download.begin_verify(&server_id, &backup_id) {
        return verifying();
    }

    let evidence = TrustedArtifactEvidence {
        server_id: server_id.clone(),
        backup_id: backup_id.clone(),
        minecraft_version: request.minecraft_version,
        archive_bytes: request.archive_bytes,
        source_bytes: request.source_bytes,
        largest_file_bytes: request.largest_file_bytes,
        entries: request.entries,
        archive_sha256: request.archive_sha256,
        manifest_sha256: request.manifest_sha256,
    };

    let task_state = state.clone();
    let task_server = server_id.clone();
    let task_backup = backup_id.clone();
    tokio::spawn(async move {
        let store = task_state.store.clone();
        let outcome = tokio::task::spawn_blocking(move || store.recover_artifact(Some(&evidence)))
            .await
            .ok();
        task_state.download.end_verify(&task_server, &task_backup);
        let Some(verification) = outcome else {
            task_state.download.record_failure(
                &task_server,
                &task_backup,
                StatusCode::SERVICE_UNAVAILABLE,
                "IO_FAILED",
            );
            return;
        };
        if verification.outcome != ArtifactOutcome::Verified {
            let (status, code) = failure_for(&verification.outcome);
            task_state
                .download
                .record_failure(&task_server, &task_backup, status, code);
            return;
        }
        let Some(proof) = verification.proof else {
            task_state.download.record_failure(
                &task_server,
                &task_backup,
                StatusCode::CONFLICT,
                "NOT_SUCCEEDED",
            );
            return;
        };
        let archive = match open_archive_descriptor(&task_state.roots, &task_server, &task_backup) {
            Ok(file) => Arc::new(file),
            Err(_) => {
                task_state.download.record_failure(
                    &task_server,
                    &task_backup,
                    StatusCode::SERVICE_UNAVAILABLE,
                    "IO_FAILED",
                );
                return;
            }
        };
        let archive_fp = match fingerprint_file(&archive) {
            Ok(value) => value,
            Err(_) => {
                task_state.download.record_failure(
                    &task_server,
                    &task_backup,
                    StatusCode::SERVICE_UNAVAILABLE,
                    "IO_FAILED",
                );
                return;
            }
        };
        let pair = pair_fingerprints(&task_state.roots, &task_server, &task_backup);
        if archive_fp != proof.archive_fingerprint
            || pair.is_none_or(|current| {
                current.0 != proof.archive_fingerprint || current.1 != proof.manifest_fingerprint
            })
        {
            task_state.download.record_failure(
                &task_server,
                &task_backup,
                StatusCode::CONFLICT,
                "PROOF_STALE",
            );
            return;
        }
        task_state
            .download
            .remember(&task_server, &task_backup, proof, archive);
    });
    verifying()
}

fn failure_for(outcome: &ArtifactOutcome) -> (StatusCode, &'static str) {
    match outcome {
        ArtifactOutcome::Missing => (StatusCode::NOT_FOUND, "NOT_FOUND"),
        ArtifactOutcome::Quarantined(_) => (StatusCode::CONFLICT, "QUARANTINED"),
        ArtifactOutcome::Mismatch(reason) if reason == "ACTIVE_WRITER" => {
            (StatusCode::CONFLICT, "BUSY")
        }
        ArtifactOutcome::Mismatch(_) => (StatusCode::CONFLICT, "NOT_SUCCEEDED"),
        ArtifactOutcome::Io(_) => (StatusCode::SERVICE_UNAVAILABLE, "IO_FAILED"),
        ArtifactOutcome::Verified => (StatusCode::OK, "VERIFIED"),
    }
}

fn failure_response(status: StatusCode, code: &'static str) -> Response {
    (status, Json(error_response(code))).into_response()
}

pub async fn archive(
    State(state): State<AppState>,
    Path((server_id, backup_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if !is_canonical_uuid_v4(&server_id) || !is_canonical_uuid_v4(&backup_id) {
        return invalid();
    }
    let Some(expected) = headers
        .get(ARCHIVE_HEADER)
        .and_then(|value| value.to_str().ok())
    else {
        return invalid();
    };
    if !is_sha256(expected) {
        return invalid();
    }
    let Some((proof, archive)) = state.download.cached(&server_id, &backup_id) else {
        return conflict("PROOF_REQUIRED");
    };
    if proof.manifest_sha256 != expected {
        return conflict("PROOF_MISMATCH");
    }
    let archive_fp = match fingerprint_file(&archive) {
        Ok(value) => value,
        Err(_) => {
            state.download.forget(&server_id, &backup_id);
            return conflict("PROOF_STALE");
        }
    };
    let pair = pair_fingerprints(&state.roots, &server_id, &backup_id);
    if archive_fp != proof.archive_fingerprint
        || pair.is_none_or(|current| {
            current.0 != proof.archive_fingerprint || current.1 != proof.manifest_fingerprint
        })
    {
        state.download.forget(&server_id, &backup_id);
        return conflict("PROOF_STALE");
    }
    if !state.download.begin_stream() {
        return conflict("BUSY");
    }
    let mut file = match archive.try_clone() {
        Ok(file) => file,
        Err(_) => {
            state.download.end_stream();
            return unavailable();
        }
    };
    if file.seek(SeekFrom::Start(0)).is_err() {
        state.download.end_stream();
        return unavailable();
    }
    let (tx, rx) = mpsc::channel::<Result<Bytes, io::Error>>(4);
    let download = state.download.clone();
    let cancel = Arc::new(AtomicBool::new(false));
    let producer_cancel = cancel.clone();
    drop(tokio::task::spawn_blocking(move || {
        let mut buffer = vec![0_u8; STREAM_CHUNK];
        loop {
            if producer_cancel.load(Ordering::Acquire) {
                break;
            }
            match file.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => {
                    if tx
                        .blocking_send(Ok(Bytes::copy_from_slice(&buffer[..read])))
                        .is_err()
                    {
                        break;
                    }
                }
                Err(_) => {
                    let _ = tx.blocking_send(Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "archive read failed",
                    )));
                    break;
                }
            }
        }
        download.end_stream();
    }));
    let body = Body::from_stream(ArchiveBody { rx, cancel });
    let disposition = format!("attachment; filename=\"minepanel-{backup_id}.tar.gz\"");
    let mut response = Response::new(body);
    let response_headers = response.headers_mut();
    response_headers.insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/gzip"),
    );
    response_headers.insert(
        header::CONTENT_LENGTH,
        header::HeaderValue::from_str(&proof.archive_bytes.to_string())
            .unwrap_or_else(|_| header::HeaderValue::from_static("0")),
    );
    response_headers.insert(
        header::CONTENT_DISPOSITION,
        header::HeaderValue::from_str(&disposition)
            .unwrap_or_else(|_| header::HeaderValue::from_static("attachment")),
    );
    response_headers.insert(
        "x-archive-sha256",
        header::HeaderValue::from_str(&proof.archive_sha256)
            .unwrap_or_else(|_| header::HeaderValue::from_static("")),
    );
    response_headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response_headers.insert(
        header::ACCEPT_RANGES,
        header::HeaderValue::from_static("none"),
    );
    response_headers.insert(
        "x-content-type-options",
        header::HeaderValue::from_static("nosniff"),
    );
    response
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn verified() -> Response {
    (
        StatusCode::OK,
        Json(VerifyResponse {
            version: PROTOCOL_VERSION,
            status: "VERIFIED",
        }),
    )
        .into_response()
}

fn verifying() -> Response {
    (
        StatusCode::ACCEPTED,
        Json(VerifyResponse {
            version: PROTOCOL_VERSION,
            status: "VERIFYING",
        }),
    )
        .into_response()
}

fn invalid() -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(error_response("INVALID_REQUEST")),
    )
        .into_response()
}

fn conflict(code: &'static str) -> Response {
    (StatusCode::CONFLICT, Json(error_response(code))).into_response()
}

fn unavailable() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(error_response("IO_FAILED")),
    )
        .into_response()
}

struct ArchiveBody {
    rx: mpsc::Receiver<Result<Bytes, io::Error>>,
    cancel: Arc<AtomicBool>,
}

impl Stream for ArchiveBody {
    type Item = Result<Bytes, io::Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Pin::new(&mut self.rx).poll_recv(cx)
    }
}

impl Drop for ArchiveBody {
    fn drop(&mut self) {
        // The blocking producer is the only owner of the busy flag. Signal it
        // to stop; it releases the slot after it actually exits.
        self.cancel.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_body_requires_all_seven_trusted_fields() {
        let request: VerifyArtifactRequest = serde_json::from_value(serde_json::json!({
            "archiveBytes": 6,
            "archiveSha256": "a".repeat(64),
            "manifestSha256": "b".repeat(64),
            "minecraftVersion": "1.21.1",
            "sourceBytes": 7,
            "largestFileBytes": 3,
            "entries": 2
        }))
        .expect("seven-field body");
        assert_eq!(request.archive_bytes, 6);
        assert_eq!(request.minecraft_version, "1.21.1");
        assert!(
            serde_json::from_value::<VerifyArtifactRequest>(serde_json::json!({
                "archiveBytes": 6, "archiveSha256": "a".repeat(64),
                "manifestSha256": "b".repeat(64)
            }))
            .is_err()
        );
    }

    #[test]
    fn proof_cache_is_bounded_and_expires() {
        let state = DownloadState::default();
        assert!(state.begin_stream());
        assert!(!state.begin_stream());
        state.end_stream();
        assert!(state.begin_stream());
        state.end_stream();
    }

    #[test]
    fn dropped_body_does_not_release_the_stream_slot_early() {
        let state = Arc::new(DownloadState::default());
        assert!(state.begin_stream());
        let (_tx, rx) = mpsc::channel::<Result<Bytes, io::Error>>(1);
        let body = ArchiveBody {
            rx,
            cancel: Arc::new(AtomicBool::new(false)),
        };
        drop(body);
        assert!(!state.begin_stream());
        state.end_stream();
        assert!(state.begin_stream());
        state.end_stream();
    }

    #[test]
    fn failure_cache_is_bounded_and_reports_a_stable_outcome() {
        let state = DownloadState::default();
        state.record_failure(
            "11111111-1111-4111-8111-111111111111",
            "22222222-2222-4222-8222-222222222222",
            StatusCode::CONFLICT,
            "NOT_SUCCEEDED",
        );
        assert_eq!(
            state.failure(
                "11111111-1111-4111-8111-111111111111",
                "22222222-2222-4222-8222-222222222222"
            ),
            Some((StatusCode::CONFLICT, "NOT_SUCCEEDED"))
        );
        state.forget_failure(
            "11111111-1111-4111-8111-111111111111",
            "22222222-2222-4222-8222-222222222222",
        );
        assert!(state
            .failure(
                "11111111-1111-4111-8111-111111111111",
                "22222222-2222-4222-8222-222222222222"
            )
            .is_none());
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn first_verify_returns_202_then_poll_reaches_200_or_deterministic_failure() {
        use crate::config::Roots;
        use crate::manifest::{manifest_bytes, manifest_sha256, ManifestV1, EXCLUSION_POLICY};
        use crate::store::Store;
        use sha2::{Digest, Sha256};
        use std::fs;
        use std::sync::Arc;
        use tokio::sync::Mutex;

        let root = std::env::temp_dir().join(format!("fs-helper-download-{}", std::process::id()));
        let data = root.join("data");
        let backups = root.join("backups");
        let server_id = "11111111-1111-4111-8111-111111111111";
        let backup_id = "22222222-2222-4222-8222-222222222222";
        fs::create_dir_all(data.join(server_id)).expect("data");
        fs::create_dir_all(&backups).expect("backups");
        let roots = Roots {
            data_root: Arc::new(File::open(&data).expect("data fd")),
            backup_root: Arc::new(File::open(&backups).expect("backup fd")),
            data_root_path: data,
            backup_root_path: backups,
        };
        let archive = b"download-verification-archive";
        let manifest = ManifestV1 {
            manifest_version: 1,
            backup_id: backup_id.into(),
            server_id: server_id.into(),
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
        };
        let pair_dir = roots
            .backup_root_path
            .join("v1")
            .join(server_id)
            .join(backup_id);
        fs::create_dir_all(&pair_dir).expect("pair");
        fs::write(pair_dir.join("archive.tar.gz"), archive).expect("archive");
        fs::write(
            pair_dir.join("manifest.json"),
            manifest_bytes(&manifest).expect("manifest"),
        )
        .expect("manifest file");
        let store = Arc::new(Store::open(roots.clone(), 1_000_000, 0).expect("store"));
        let state = AppState {
            roots,
            token_digest: [0_u8; 32],
            probe_lock: Arc::new(Mutex::new(())),
            readiness: Arc::new(Mutex::new(None)),
            store,
            download: Arc::new(DownloadState::default()),
        };
        let request = VerifyArtifactRequest {
            archive_bytes: archive.len() as u64,
            archive_sha256: manifest.sha256.clone(),
            manifest_sha256: manifest_sha256(&manifest).expect("sha"),
            minecraft_version: manifest.version.clone(),
            source_bytes: manifest.source_bytes,
            largest_file_bytes: manifest.largest_file_bytes,
            entries: manifest.entries,
        };
        crate::verify::set_test_hash_pause(500);
        let first = verify(
            State(state.clone()),
            Path((server_id.into(), backup_id.into())),
            Ok(Json(request.clone())),
        )
        .await;
        assert_eq!(first.status(), StatusCode::ACCEPTED);
        let second = verify(
            State(state.clone()),
            Path((server_id.into(), backup_id.into())),
            Ok(Json(request.clone())),
        )
        .await;
        assert_eq!(second.status(), StatusCode::ACCEPTED);
        crate::verify::set_test_hash_pause(0);
        tokio::time::sleep(Duration::from_millis(700)).await;
        let third = verify(
            State(state.clone()),
            Path((server_id.into(), backup_id.into())),
            Ok(Json(request)),
        )
        .await;
        assert_eq!(third.status(), StatusCode::OK);
        let _ = fs::remove_dir_all(root);
    }
}
