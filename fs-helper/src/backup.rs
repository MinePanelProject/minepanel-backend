use axum::extract::rejection::JsonRejection;
use axum::extract::{Json, Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

use crate::probe::{AppState, ProbeRequest};
use crate::protocol::{
    error_response, is_canonical_uuid_v4, is_valid_minecraft_version, parse_utc_iso, BackupRequest,
    SessionError, HARD_ARCHIVE_BYTES, HARD_DURATION_MS, HARD_ENTRIES, HARD_FILE_BYTES,
    HARD_SOURCE_BYTES,
};
use crate::store::StoreError;

type PathIds = Path<(String, String)>;

pub async fn capacity(State(state): State<AppState>) -> Response {
    match state.store.capacity() {
        Ok(capacity) => Json(capacity).into_response(),
        Err(error) => store_error_response(error),
    }
}

pub async fn create(
    State(state): State<AppState>,
    payload: Result<Json<BackupRequest>, JsonRejection>,
) -> Response {
    let Json(request) = match payload {
        Ok(payload) => payload,
        Err(_) => return invalid(),
    };
    match validate_shape(&request) {
        Ok(()) => {}
        Err(ShapeError::Invalid) => return invalid(),
        Err(ShapeError::Limit) => return limit_error(),
    }
    match state.store.register(request) {
        Ok(registered) => {
            let status = registered.status.clone();
            if registered.run {
                let store = state.store.clone();
                let request = registered.request;
                let cancel = registered.cancel;
                std::mem::drop(tokio::task::spawn_blocking(move || {
                    store.run_job(request, cancel);
                }));
            }
            (StatusCode::ACCEPTED, Json(status)).into_response()
        }
        Err(error) => store_error_response(error),
    }
}

pub async fn status(
    State(state): State<AppState>,
    Path((server_id, backup_id)): PathIds,
) -> Response {
    if !is_canonical_uuid_v4(&server_id) || !is_canonical_uuid_v4(&backup_id) {
        return invalid();
    }
    match state.store.status(&server_id, &backup_id) {
        Ok(status) => Json(status).into_response(),
        Err(error) => store_error_response(error),
    }
}

pub async fn cancel(
    State(state): State<AppState>,
    Path((server_id, backup_id)): PathIds,
    payload: Result<Json<ProbeRequest>, JsonRejection>,
) -> Response {
    if payload.is_err() {
        return invalid();
    }
    if !is_canonical_uuid_v4(&server_id) || !is_canonical_uuid_v4(&backup_id) {
        return invalid();
    }
    match state.store.cancel(&server_id, &backup_id) {
        Ok(status) => {
            let code = if status.state == "RUNNING" {
                StatusCode::ACCEPTED
            } else {
                StatusCode::OK
            };
            (code, Json(status)).into_response()
        }
        Err(error) => store_error_response(error),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShapeError {
    Invalid,
    Limit,
}

fn validate_shape(request: &BackupRequest) -> Result<(), ShapeError> {
    if !is_canonical_uuid_v4(&request.server_id)
        || !is_canonical_uuid_v4(&request.backup_id)
        || !is_valid_minecraft_version(&request.minecraft_version)
        || parse_utc_iso(&request.deadline_at).is_none()
    {
        return Err(ShapeError::Invalid);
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
        return Err(ShapeError::Limit);
    }
    Ok(())
}

fn limit_error() -> Response {
    (
        StatusCode::UNPROCESSABLE_ENTITY,
        Json(error_response("LIMIT_EXCEEDED")),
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

fn store_error_response(error: StoreError) -> Response {
    let (status, code) = match error {
        StoreError::NotFound => (StatusCode::NOT_FOUND, error.code()),
        StoreError::Conflict => (StatusCode::CONFLICT, error.code()),
        StoreError::Busy => (StatusCode::CONFLICT, error.code()),
        StoreError::DeadlineExceeded => (StatusCode::CONFLICT, error.code()),
        StoreError::QuotaExceeded => (StatusCode::UNPROCESSABLE_ENTITY, error.code()),
        StoreError::DiskInsufficient => (StatusCode::UNPROCESSABLE_ENTITY, error.code()),
        StoreError::LimitExceeded => (StatusCode::UNPROCESSABLE_ENTITY, error.code()),
        StoreError::Cancelled => (StatusCode::CONFLICT, error.code()),
        StoreError::NotReady => (StatusCode::SERVICE_UNAVAILABLE, error.code()),
        StoreError::IoFailed => (StatusCode::SERVICE_UNAVAILABLE, error.code()),
        StoreError::OutcomeUnknown => (StatusCode::SERVICE_UNAVAILABLE, error.code()),
    };
    let body: SessionError = error_response(code);
    (status, Json(body)).into_response()
}
