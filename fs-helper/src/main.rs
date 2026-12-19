use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use tokio::net::TcpListener;

use minepanel_fs_helper::auth::is_authorized;
use minepanel_fs_helper::backup::{cancel, capacity, create, status as backup_status};
use minepanel_fs_helper::config::Config;
use minepanel_fs_helper::download::DownloadState;
use minepanel_fs_helper::download::{
    archive, capabilities as download_capabilities, verify as verify_artifact,
};
use minepanel_fs_helper::probe::{healthz, probe, startup_readiness, version, AppState};
use minepanel_fs_helper::store::Store;
use std::sync::Arc;

const BODY_LIMIT_BYTES: usize = 4 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

#[tokio::main]
async fn main() {
    if std::env::args().nth(1).as_deref() == Some("healthcheck") {
        std::process::exit(run_healthcheck());
    }
    let config = match Config::from_env() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("fs-helper configuration error: {}", error.message());
            std::process::exit(1);
        }
    };

    let store = match Store::open(
        config.roots.clone(),
        config.backup_quota_bytes,
        config.min_free_disk_mb,
    ) {
        Ok(store) => Arc::new(store),
        Err(_) => {
            eprintln!("fs-helper backup store is not ready");
            std::process::exit(1);
        }
    };
    let readiness = startup_readiness(&config.roots);
    if readiness.is_none() {
        eprintln!("fs-helper startup probe not ready");
    }
    let state = AppState {
        roots: config.roots,
        token_digest: config.token_digest,
        probe_lock: Arc::new(tokio::sync::Mutex::new(())),
        readiness: Arc::new(tokio::sync::Mutex::new(readiness)),
        store,
        download: Arc::new(DownloadState::default()),
    };
    let version_route = Router::new()
        .route("/v1/version", get(version))
        .layer(middleware::from_fn(version_body_limit));
    let protected = Router::new()
        .route("/healthz", get(healthz))
        .route("/v1/probe", post(probe))
        .route("/v1/capacity", get(capacity))
        .route("/v1/backups", post(create))
        .route("/v1/backups/{serverId}/{backupId}", get(backup_status))
        .route("/v1/backups/{serverId}/{backupId}/cancel", post(cancel))
        .route(
            "/v1/backups/{serverId}/{backupId}/verify",
            post(verify_artifact),
        )
        .route("/v1/backups/{serverId}/{backupId}/archive", get(archive))
        .route("/v1/capabilities", get(download_capabilities))
        .merge(version_route)
        .route_layer(middleware::from_fn_with_state(state.clone(), require_auth));
    let app = Router::new()
        .merge(protected)
        .with_state(state)
        .layer(middleware::from_fn(request_timeout))
        .layer(DefaultBodyLimit::max(BODY_LIMIT_BYTES));

    let listener = match TcpListener::bind(config.bind).await {
        Ok(listener) => listener,
        Err(_) => {
            eprintln!("fs-helper bind error");
            std::process::exit(1);
        }
    };
    eprintln!("fs-helper listening");
    if axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .is_err()
    {
        eprintln!("fs-helper server error");
        std::process::exit(1);
    }
}

fn run_healthcheck() -> i32 {
    let secret_file = std::env::var("FS_HELPER_SECRET_FILE")
        .unwrap_or_else(|_| "/run/secrets/fs-helper-token".to_string());
    let token = match std::fs::read_to_string(secret_file) {
        Ok(value) => value.trim_end_matches('\n').to_string(),
        Err(_) => return 1,
    };
    if token.is_empty() {
        return 1;
    }
    let bind = std::env::var("FS_HELPER_BIND").unwrap_or_else(|_| "0.0.0.0:8091".to_string());
    let address = match bind.parse::<std::net::SocketAddr>() {
        Ok(address) if address.ip().is_unspecified() => std::net::SocketAddr::new(
            std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
            address.port(),
        ),
        Ok(address) => address,
        Err(_) => return 1,
    };
    let mut stream = match TcpStream::connect_timeout(&address, Duration::from_secs(3)) {
        Ok(stream) => stream,
        Err(_) => return 1,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let request = format!(
        "GET /healthz HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return 1;
    }
    let mut response = [0_u8; 64];
    let read = match stream.read(&mut response) {
        Ok(read) => read,
        Err(_) => return 1,
    };
    let line = String::from_utf8_lossy(&response[..read]);
    if line.starts_with("HTTP/1.1 200") || line.starts_with("HTTP/1.0 200") {
        0
    } else {
        1
    }
}

async fn require_auth(
    State(state): State<AppState>,
    headers: HeaderMap,
    request: Request,
    next: Next,
) -> Response {
    let authorized = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| is_authorized(value, &state.token_digest));
    if !authorized {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    next.run(request).await
}

async fn request_timeout(request: Request, next: Next) -> Response {
    match tokio::time::timeout(REQUEST_TIMEOUT, next.run(request)).await {
        Ok(response) => response,
        Err(_) => StatusCode::REQUEST_TIMEOUT.into_response(),
    }
}

async fn version_body_limit(request: Request, next: Next) -> Response {
    const VERSION_BODY_LIMIT: u64 = 4 * 1024;
    let content_length_too_large = request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .is_some_and(|length| length > VERSION_BODY_LIMIT);
    let chunked_body = request.headers().contains_key(header::TRANSFER_ENCODING);
    if content_length_too_large || chunked_body {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    next.run(request).await
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
