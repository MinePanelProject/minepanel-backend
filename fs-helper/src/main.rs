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

use minepanel_fs_helper::agent::{self, AgentRequest, AgentVerb};
use minepanel_fs_helper::auth::is_authorized;
use minepanel_fs_helper::backup::{cancel, capacity, create, status as backup_status};
use minepanel_fs_helper::config::Config;
use minepanel_fs_helper::custody;
use minepanel_fs_helper::download::DownloadState;
use minepanel_fs_helper::download::{
    archive, capabilities as download_capabilities, verify as verify_artifact,
};
use minepanel_fs_helper::extract::{self, TrustedExtract};
use minepanel_fs_helper::hostverify::{self, HostVerifyRequest};
use minepanel_fs_helper::inspect;
use minepanel_fs_helper::prestart;
use minepanel_fs_helper::probe::{healthz, probe, startup_readiness, version, AppState};
use minepanel_fs_helper::store::Store;
use std::sync::Arc;

const BODY_LIMIT_BYTES: usize = 4 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

#[tokio::main]
async fn main() {
    let mut args = std::env::args();
    let _program = args.next();
    let mode = args.next();
    if mode.as_deref() == Some("healthcheck") {
        std::process::exit(run_healthcheck());
    }
    if mode.as_deref() == Some("extract") {
        std::process::exit(run_extract(args.collect()));
    }
    if mode.as_deref() == Some("restore-agent") {
        std::process::exit(run_agent(args.collect()));
    }
    if mode.as_deref() == Some("host-verify") {
        std::process::exit(run_host_verify(args.collect()));
    }
    if mode.as_deref() == Some("inspect") {
        std::process::exit(run_inspect(args.collect()));
    }
    if mode.as_deref() == Some("custody") {
        std::process::exit(run_custody(args.collect()));
    }
    if mode.as_deref() == Some("prestart") {
        std::process::exit(run_prestart(args.collect()));
    }
    if mode.as_deref() == Some("verify-pair") {
        std::process::exit(run_verify_pair(args.collect()));
    }
    if mode.as_deref() == Some("storage-probe") {
        std::process::exit(minepanel_fs_helper::storage_probe::run_cli(
            &args.collect::<Vec<String>>(),
            &|name| std::env::var(name).ok(),
            // SAFETY: geteuid/getegid are always safe and read only the caller's ids.
            unsafe { libc::geteuid() },
            // SAFETY: see above; no pointer or global state is touched.
            unsafe { libc::getegid() },
        ));
    }
    if mode.as_deref() == Some("files")
        || std::env::var("FS_HELPER_MODE").ok().as_deref() == Some("files")
    {
        std::process::exit(minepanel_fs_helper::files::run_files_server().await);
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

fn run_extract(args: Vec<String>) -> i32 {
    if args.len() != 3 {
        eprintln!("extract mode requires exactly serverId backupId restoreId");
        return 2;
    }
    if unsafe { libc::geteuid() } != 1000 || unsafe { libc::getegid() } != 1000 {
        eprintln!("extract mode requires uid:gid 1000:1000");
        return 2;
    }
    let trusted = match trusted_from_env(&args[0], &args[1], &args[2]) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("extract configuration error: {}", error);
            return 2;
        }
    };
    let backup_root_path = match root_path("FS_EXTRACT_BACKUP_ROOT", "/backups") {
        Ok(value) => value,
        Err(error) => {
            eprintln!("extract configuration error: {}", error);
            return 2;
        }
    };
    let stage_root_path = match root_path("FS_EXTRACT_STAGE_ROOT", "/restore-stage") {
        Ok(value) => value,
        Err(error) => {
            eprintln!("extract configuration error: {}", error);
            return 2;
        }
    };
    let backup_root = match std::fs::File::open(&backup_root_path) {
        Ok(value) => value,
        Err(_) => {
            eprintln!("extract backup root is unavailable");
            return 1;
        }
    };
    let stage_root = match std::fs::File::open(&stage_root_path) {
        Ok(value) => value,
        Err(_) => {
            eprintln!("extract stage root is unavailable");
            return 1;
        }
    };
    let deadline = std::time::Instant::now()
        + std::time::Duration::from_secs(
            std::env::var("FS_EXTRACT_DEADLINE_SECONDS")
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .filter(|value| *value > 0 && *value <= extract::DEFAULT_DEADLINE_SECONDS)
                .unwrap_or(extract::DEFAULT_DEADLINE_SECONDS),
        );
    match extract::extract_pair(
        &backup_root,
        &stage_root,
        &stage_root_path,
        &trusted,
        deadline,
    ) {
        Ok(outcome) => {
            println!(
                "{{\"status\":\"STAGED\",\"files\":{},\"directories\":{},\"entries\":{},\"payloadBytes\":{},\"headers\":{}}}",
                outcome.files, outcome.directories, outcome.entries, outcome.payload_bytes,
                outcome.headers
            );
            0
        }
        Err(error) => {
            eprintln!("extract failed: {}", error.code());
            1
        }
    }
}

fn trusted_from_env(
    server_id: &str,
    backup_id: &str,
    restore_id: &str,
) -> Result<TrustedExtract, String> {
    let receipt = TrustedExtract {
        server_id: server_id.to_string(),
        backup_id: backup_id.to_string(),
        restore_id: restore_id.to_string(),
        archive_sha256: required_env("FS_EXTRACT_ARCHIVE_SHA256")?,
        manifest_sha256: required_env("FS_EXTRACT_MANIFEST_SHA256")?,
        archive_bytes: required_u64("FS_EXTRACT_ARCHIVE_BYTES")?,
        source_bytes: required_u64("FS_EXTRACT_SOURCE_BYTES")?,
        largest_file_bytes: required_u64("FS_EXTRACT_LARGEST_FILE_BYTES")?,
        entries: required_u64("FS_EXTRACT_ENTRIES")?,
        minecraft_version: required_env("FS_EXTRACT_MINECRAFT_VERSION")?,
    };
    receipt
        .validate()
        .map_err(|error| error.code().to_string())?;
    Ok(receipt)
}

fn required_env(name: &str) -> Result<String, String> {
    std::env::var(name).map_err(|_| format!("{name} is required"))
}

fn required_u64(name: &str) -> Result<u64, String> {
    let value = required_env(name)?;
    if value.is_empty()
        || (value != "0" && value.starts_with('0'))
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(format!("{name} is invalid"));
    }
    value
        .parse::<u64>()
        .map_err(|_| format!("{name} is invalid"))
}

fn root_path(name: &str, default: &str) -> Result<std::path::PathBuf, String> {
    let value = std::env::var(name).unwrap_or_else(|_| default.to_string());
    if value.is_empty() || !value.starts_with('/') || value.split('/').any(|part| part == "..") {
        return Err(format!("{name} is invalid"));
    }
    Ok(std::path::PathBuf::from(value))
}

fn run_inspect(args: Vec<String>) -> i32 {
    if !args.is_empty() {
        eprintln!("inspect mode takes no arguments");
        return 2;
    }
    if unsafe { libc::geteuid() } != 1000 || unsafe { libc::getegid() } != 1000 {
        eprintln!("inspect mode requires uid:gid 1000:1000");
        return 2;
    }
    let request = match inspect::parse_request(&|name| std::env::var(name).ok()) {
        Ok(value) => value,
        Err(message) => {
            eprintln!("inspect configuration error: {message}");
            return 2;
        }
    };
    let deadline = std::time::Instant::now()
        + std::time::Duration::from_secs(inspect::parse_deadline_seconds(
            std::env::var("FS_INSPECT_DEADLINE_SECONDS").ok(),
        ));
    match inspect::inspect_request(&request) {
        Ok(outcome) => {
            if std::time::Instant::now() > deadline {
                println!(
                    "{}",
                    inspect::refusal_json(inspect::InspectRefusal::SlotChanged)
                );
                return 1;
            }
            match inspect::receipt_ok_json(&request, &outcome) {
                Ok(line) => {
                    println!("{line}");
                    0
                }
                Err(_) => {
                    eprintln!("inspect receipt serialization failed");
                    2
                }
            }
        }
        Err(refusal) => {
            println!("{}", inspect::refusal_json(refusal));
            1
        }
    }
}

fn run_custody(args: Vec<String>) -> i32 {
    if args.len() != 1 {
        eprintln!("custody mode requires exactly one verb (intake, verify, journal, publish)");
        return 2;
    }
    if unsafe { libc::geteuid() } != 1000 || unsafe { libc::getegid() } != 1000 {
        eprintln!("custody mode requires uid:gid 1000:1000");
        return 2;
    }
    let verb = args[0].as_str();
    let request = match custody::parse_request(verb, &|name| std::env::var(name).ok()) {
        Ok(value) => value,
        Err(message) => {
            eprintln!("custody configuration error: {message}");
            return 2;
        }
    };
    match custody::run(&request) {
        Ok(outcome) => match custody::receipt_ok_json(&request, &outcome) {
            Ok(line) => {
                println!("{line}");
                0
            }
            Err(_) => {
                eprintln!("custody receipt serialization failed");
                2
            }
        },
        Err(refusal) => {
            println!("{}", custody::refusal_json(refusal));
            1
        }
    }
}

fn run_prestart(args: Vec<String>) -> i32 {
    if !args.is_empty() {
        eprintln!("prestart mode takes no arguments");
        return 2;
    }
    if unsafe { libc::geteuid() } != 1000 || unsafe { libc::getegid() } != 1000 {
        eprintln!("prestart mode requires uid:gid 1000:1000");
        return 2;
    }
    let request = match prestart::parse_request(&|name| std::env::var(name).ok()) {
        Ok(value) => value,
        Err(message) => {
            eprintln!("prestart configuration error: {message}");
            return 2;
        }
    };
    match prestart::run(&request) {
        Ok(outcome) => match prestart::receipt_ok_json(&request, &outcome) {
            Ok(line) => {
                println!("{line}");
                0
            }
            Err(_) => {
                eprintln!("prestart receipt serialization failed");
                2
            }
        },
        Err(refusal) => {
            println!("{}", prestart::refusal_json(refusal));
            1
        }
    }
}

fn run_verify_pair(args: Vec<String>) -> i32 {
    if !args.is_empty() {
        eprintln!("verify-pair mode takes no arguments");
        return 2;
    }
    if unsafe { libc::geteuid() } != 1000 || unsafe { libc::getegid() } != 1000 {
        eprintln!("verify-pair mode requires uid:gid 1000:1000");
        return 2;
    }
    let request = match minepanel_fs_helper::verify::parse_pair_verify_request(&|name| {
        std::env::var(name).ok()
    }) {
        Ok(value) => value,
        Err(message) => {
            eprintln!("verify-pair configuration error: {message}");
            return 2;
        }
    };
    match minepanel_fs_helper::verify::run_pair_verify(&request) {
        Ok(outcome) => {
            match minepanel_fs_helper::verify::pair_verify_receipt_ok_json(&request, &outcome) {
                Ok(line) => {
                    println!("{line}");
                    0
                }
                Err(_) => {
                    eprintln!("verify-pair receipt serialization failed");
                    2
                }
            }
        }
        Err(refusal) => {
            println!(
                "{}",
                minepanel_fs_helper::verify::pair_verify_refusal_json(&refusal)
            );
            1
        }
    }
}

fn run_agent(args: Vec<String>) -> i32 {
    if args.len() != 4 {
        eprintln!("restore-agent mode requires verb serverId restoreId attempt");
        return 2;
    }
    if unsafe { libc::geteuid() } != 1000 || unsafe { libc::getegid() } != 1000 {
        eprintln!("restore-agent mode requires uid:gid 1000:1000");
        return 2;
    }
    let Some(verb) = AgentVerb::parse(&args[0]) else {
        eprintln!("restore-agent verb is not allowlisted");
        return 2;
    };
    let attempt = match args[3].parse::<u64>() {
        Ok(value) if value > 0 => value,
        _ => {
            eprintln!("restore-agent attempt is invalid");
            return 2;
        }
    };
    let data_root = std::path::PathBuf::from(
        std::env::var("FS_DATA_ROOT").unwrap_or_else(|_| "/data".to_string()),
    );
    let journal_root = std::path::PathBuf::from(
        std::env::var("FS_RESTORE_JOURNAL_ROOT").unwrap_or_else(|_| "/journal".to_string()),
    );
    let stage_root = std::path::PathBuf::from(
        std::env::var("FS_RESTORE_STAGE_ROOT").unwrap_or_else(|_| "/stage".to_string()),
    );
    let deadline = std::time::Instant::now()
        + std::time::Duration::from_secs(
            std::env::var("FS_RESTORE_AGENT_DEADLINE_SECONDS")
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .filter(|value| *value > 0 && *value <= 1800)
                .unwrap_or(1800),
        );
    let request = AgentRequest {
        verb,
        server_id: args[1].clone(),
        restore_id: args[2].clone(),
        attempt,
        data_root,
        journal_root,
        stage_root,
        deadline,
    };
    match agent::run(&request) {
        Ok(receipt) => match serde_json::to_string(&receipt) {
            Ok(json) => {
                println!("{json}");
                0
            }
            Err(_) => {
                eprintln!("restore-agent receipt serialization failed");
                1
            }
        },
        Err(error) => {
            eprintln!("restore-agent failed: {}", error.code());
            1
        }
    }
}

fn run_host_verify(args: Vec<String>) -> i32 {
    if args.len() != 8 {
        eprintln!("host-verify requires pid serverId restoreId attempt device inode sentinel sentinelInode");
        return 2;
    }
    let parse_u64 = |value: &str| value.parse::<u64>().ok();
    let Some(pid) = args[0].parse::<u32>().ok() else {
        return 2;
    };
    let Some(attempt) = parse_u64(&args[3]) else {
        return 2;
    };
    let Some(expected_device) = parse_u64(&args[4]) else {
        return 2;
    };
    let Some(expected_inode) = parse_u64(&args[5]) else {
        return 2;
    };
    let Some(sentinel_inode) = parse_u64(&args[7]) else {
        return 2;
    };
    let request = HostVerifyRequest {
        pid,
        server_id: args[1].clone(),
        restore_id: args[2].clone(),
        attempt,
        data_root: std::path::PathBuf::from(
            std::env::var("FS_HOST_VERIFY_DATA_ROOT").unwrap_or_else(|_| "/mc-data".to_string()),
        ),
        expected_device,
        expected_inode,
        sentinel: args[6].clone(),
        sentinel_inode,
        deployment_id: std::env::var("FS_DEPLOYMENT_ID").unwrap_or_default(),
        boot_id: std::env::var("FS_BOOT_ID").unwrap_or_default(),
        started_at: std::env::var("FS_HOST_VERIFY_STARTED_AT").unwrap_or_default(),
    };
    match hostverify::verify(&request) {
        Ok(proof) => {
            let directory = std::path::PathBuf::from(
                std::env::var("FS_HOST_PROOF_DIR").unwrap_or_else(|_| "/proof".to_string()),
            );
            match hostverify::write_receipt(&directory, &proof) {
                Ok(path) => {
                    println!("{}", path.display());
                    0
                }
                Err(error) => {
                    eprintln!("host-verify failed: {}", error.code());
                    1
                }
            }
        }
        Err(error) => {
            eprintln!("host-verify failed: {}", error.code());
            1
        }
    }
}
