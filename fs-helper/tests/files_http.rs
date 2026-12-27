use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use minepanel_fs_helper::files::{
    files_router, validate_name, CreateIntent, FilesConfig, FilesError, FilesState, OperationState,
    FILES_PROFILE, MAX_FILE_BYTES,
};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn uid_1000() -> bool {
    unsafe { libc::geteuid() == 1000 && libc::getegid() == 1000 }
}

struct Fixture {
    root: PathBuf,
    workspace: PathBuf,
    _config: FilesConfig,
    state: Arc<FilesState>,
    addr: SocketAddr,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
        let _ = fs::remove_dir_all(&self.root);
    }
}

async fn fixture() -> Fixture {
    static NEXT_ID: AtomicU64 = AtomicU64::new(0);
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let root = std::env::temp_dir().join(format!("files-http-{}-{id}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    let workspace = root.join("workspace");
    let lock = root.join("lock");
    fs::create_dir(&workspace).unwrap();
    fs::write(&lock, b"lock").unwrap();
    let digest: [u8; 32] = Sha256::digest(b"token").into();
    let config = FilesConfig::open(
        &workspace,
        FILES_PROFILE,
        "epoch-1",
        &lock,
        digest,
        "127.0.0.1:0".parse().unwrap(),
    )
    .expect("config");
    let state = Arc::new(FilesState::new(config.clone()).expect("state"));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = files_router(state.clone());
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Fixture {
        root,
        workspace,
        _config: config,
        state,
        addr,
        server,
    }
}

async fn request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &str,
    body: &[u8],
) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let head = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAuthorization: Bearer token\r\n{headers}\r\n"
    );
    stream.write_all(head.as_bytes()).await.unwrap();
    stream.write_all(body).await.unwrap();
    stream.flush().await.unwrap();
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.unwrap();
    let text = String::from_utf8_lossy(&buf).to_string();
    let status = text
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(0);
    (status, text)
}

fn uuid_for(name: &str) -> String {
    let d = Sha256::digest(name.as_bytes());
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-4{:01x}{:02x}-8{:01x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        d[0], d[1], d[2], d[3], d[4], d[5], d[6] & 0x0f, d[7], d[8] & 0x0f, d[9], d[10], d[11], d[12], d[13], d[14], d[15]
    )
}

fn intent(name: &str) -> CreateIntent {
    CreateIntent {
        kind: "CREATE".into(),
        name: name.into(),
        expected_absent: true,
        expected_etag: None,
        deadline_seconds: 60,
        operation_id: Some(uuid_for(name)),
    }
}

async fn chunked_upload(addr: SocketAddr, op: &str, body: &[u8], chunk: usize) -> u16 {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let head = format!(
        "PUT /v1/files/ops/{op}/payload HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAuthorization: Bearer token\r\nx-minepanel-files-epoch: epoch-1\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n"
    );
    stream.write_all(head.as_bytes()).await.unwrap();
    for part in body.chunks(chunk) {
        stream
            .write_all(format!("{:x}\r\n", part.len()).as_bytes())
            .await
            .unwrap();
        stream.write_all(part).await.unwrap();
        stream.write_all(b"\r\n").await.unwrap();
    }
    stream.write_all(b"0\r\n\r\n").await.unwrap();
    stream.flush().await.unwrap();
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.unwrap();
    let text = String::from_utf8_lossy(&buf);
    text.lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(0)
}

#[tokio::test]
async fn http_chunked_192k_and_4m_uploads_with_large_frames() {
    if !uid_1000() {
        eprintln!("skip: files helper fixtures require uid 1000");
        return;
    }
    let fx = fixture().await;
    for (name, size, chunk) in [
        ("big192.txt", 192 * 1024usize, 128 * 1024usize),
        ("big4m.json", MAX_FILE_BYTES as usize, 256 * 1024usize),
    ] {
        let op = fx.state.reserve(intent(name), "epoch-1").await.unwrap();
        let body = vec![b'a'; size];
        assert_eq!(
            chunked_upload(fx.addr, &op.operation_id, &body, chunk).await,
            200
        );
        let commit = request(
            fx.addr,
            "POST",
            &format!("/v1/files/ops/{}/commit", op.operation_id),
            "x-minepanel-files-epoch: epoch-1\r\nContent-Type: application/json\r\nContent-Length: 2\r\n",
            b"{}",
        )
        .await;
        assert_eq!(commit.0, 200, "{}", commit.1);
        assert_eq!(fs::read(fx.workspace.join(name)).unwrap(), body);
    }
}

#[tokio::test]
async fn http_control_bounds_epoch_and_short_upload_fail_closed() {
    if !uid_1000() {
        eprintln!("skip: files helper fixtures require uid 1000");
        return;
    }
    let fx = fixture().await;
    let (status, _) = request(
        fx.addr,
        "POST",
        "/v1/files/ops",
        "Content-Encoding: gzip\r\nContent-Type: application/json\r\nContent-Length: 2\r\n",
        b"{}",
    )
    .await;
    assert_eq!(status, 400);
    let (status, _) = request(
        fx.addr,
        "POST",
        "/v1/files/ops",
        "Content-Type: application/json\r\nContent-Length: 5000\r\n",
        &vec![b' '; 5000],
    )
    .await;
    assert_eq!(status, 413);

    let op = fx
        .state
        .reserve(intent("notes.txt"), "epoch-1")
        .await
        .unwrap();
    let (status, _) = request(
        fx.addr,
        "PUT",
        &format!("/v1/files/ops/{}/payload", op.operation_id),
        "x-minepanel-files-epoch: wrong\r\nContent-Type: application/octet-stream\r\nContent-Length: 3\r\n",
        b"abc",
    )
    .await;
    assert_eq!(status, 409);
    let (status, _) = request(
        fx.addr,
        "GET",
        &format!("/v1/files/ops/{}", op.operation_id),
        "x-minepanel-files-epoch: wrong\r\n",
        b"",
    )
    .await;
    assert_eq!(status, 409);

    let (status, _) = request(
        fx.addr,
        "PUT",
        &format!("/v1/files/ops/{}/payload", op.operation_id),
        "x-minepanel-files-epoch: epoch-1\r\nContent-Type: application/octet-stream\r\nContent-Length: 10\r\n",
        b"abc",
    )
    .await;
    // The server waits for the rest of the declared body; the client half-closes.
    assert!(status == 400 || status == 0);
    let view = fx.state.status(&op.operation_id).await.unwrap();
    assert_eq!(view.state, OperationState::Failed);
}

#[tokio::test]
async fn http_slow_disconnect_aborts_and_releases_slot() {
    if !uid_1000() {
        eprintln!("skip: files helper fixtures require uid 1000");
        return;
    }
    let fx = fixture().await;
    let op = fx
        .state
        .reserve(intent("notes.txt"), "epoch-1")
        .await
        .unwrap();
    let mut stream = TcpStream::connect(fx.addr).await.unwrap();
    let head = format!(
        "PUT /v1/files/ops/{}/payload HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAuthorization: Bearer token\r\nx-minepanel-files-epoch: epoch-1\r\nContent-Type: application/octet-stream\r\nContent-Length: 100\r\n\r\n",
        op.operation_id
    );
    stream.write_all(head.as_bytes()).await.unwrap();
    stream.write_all(&[b'x'; 10]).await.unwrap();
    stream.flush().await.unwrap();
    drop(stream);
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if let Ok(view) = fx.state.status(&op.operation_id).await {
            if view.state == OperationState::Failed {
                break;
            }
        }
        assert!(Instant::now() < deadline, "abort did not settle");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let next = fx.state.reserve(intent("other.txt"), "epoch-1").await;
    assert!(next.is_ok());
    assert!(validate_name("other.txt").is_ok());
    assert!(validate_name("../x.txt").is_err());
    let _ = FilesError::Conflict;
}

#[tokio::test]
async fn http_chunked_control_body_over_4k_is_413() {
    if !uid_1000() {
        eprintln!("skip: files helper fixtures require uid 1000");
        return;
    }
    let fx = fixture().await;
    let body = vec![b' '; 5000];
    let mut stream = TcpStream::connect(fx.addr).await.unwrap();
    let head = "POST /v1/files/ops HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAuthorization: Bearer token\r\nx-minepanel-files-epoch: epoch-1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";
    stream.write_all(head.as_bytes()).await.unwrap();
    stream
        .write_all(format!("{:x}\r\n", body.len()).as_bytes())
        .await
        .unwrap();
    stream.write_all(&body).await.unwrap();
    stream.write_all(b"\r\n0\r\n\r\n").await.unwrap();
    stream.flush().await.unwrap();
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.unwrap();
    let text = String::from_utf8_lossy(&buf);
    let status = text
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .unwrap_or(0);
    assert_eq!(status, 413, "{}", text);
}
