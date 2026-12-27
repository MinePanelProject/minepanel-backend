//! Real-process coexistence drill for the helper store flock and the D-8
//! `verify-pair` one-shot mode:
//! - one live helper server process holds `<backup-root>/.ops/helper.lock`;
//! - a second helper process on the same roots is refused with the typed
//!   store-not-ready refusal and leaves the backup root byte-for-byte
//!   unchanged (no corruption, no partial state);
//! - the lock holder keeps serving real store operations (authenticated
//!   `/healthz` and `/v1/capacity`) across the refused attempt;
//! - `verify-pair` verifies a real pair tree while the shared store lock is
//!   held by another process (and never mutates or locks the store), then the
//!   lock holder exits and a fresh helper can acquire the lock again.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use minepanel_fs_helper::manifest::{
    manifest_bytes, manifest_sha256, ManifestV1, EXCLUSION_POLICY, MANIFEST_VERSION,
};
use minepanel_fs_helper::verify::{ARCHIVE_NAME, MANIFEST_NAME, VERIFY_POLICY};
use sha2::{Digest, Sha256};

const SERVER_ID: &str = "11111111-1111-4111-8111-111111111111";
const BACKUP_ID: &str = "22222222-2222-4222-8222-222222222222";
const ENROLLMENT_ID: &str = "44444444-4444-4444-8444-444444444444";
const OPERATION_ID: &str = "55555555-5555-4555-8555-555555555555";
const TOKEN: &str = "lock-coexistence-drill-token";
const QUOTA_BYTES: u64 = 1_048_576;
const ARCHIVE_BYTES: &[u8] = b"compressed-pair-archive-bytes";

fn binary() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_minepanel-fs-helper"))
}

fn hex(bytes: &[u8]) -> String {
    bytes
        .iter()
        .fold(String::with_capacity(64), |mut output, byte| {
            use std::fmt::Write as _;
            let _ = write!(output, "{byte:02x}");
            output
        })
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Entry {
    path: String,
    directory: bool,
    len: u64,
    inode: u64,
}

fn snapshot(root: &Path) -> Vec<Entry> {
    let mut entries = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(directory) = stack.pop() {
        for item in fs::read_dir(&directory).expect("read dir") {
            let item = item.expect("entry");
            let path = item.path();
            let metadata = fs::symlink_metadata(&path).expect("metadata");
            entries.push(Entry {
                path: path
                    .strip_prefix(root)
                    .expect("relative")
                    .display()
                    .to_string(),
                directory: metadata.is_dir(),
                len: metadata.len(),
                inode: metadata.ino(),
            });
            if metadata.is_dir() {
                stack.push(path);
            }
        }
    }
    entries.sort();
    entries
}

struct Fixture {
    root: PathBuf,
    data: PathBuf,
    backups: PathBuf,
    secret: PathBuf,
    pair: PathBuf,
    manifest: ManifestV1,
}

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "fs-helper-lock-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        let data = root.join("data");
        let backups = root.join("backups");
        let secret = root.join("helper-token");
        let pair = backups.join("v1").join(SERVER_ID).join(BACKUP_ID);
        fs::create_dir_all(&data).expect("data root");
        fs::create_dir_all(&pair).expect("pair root");
        fs::write(&secret, format!("{TOKEN}\n")).expect("secret");
        let manifest = ManifestV1 {
            manifest_version: MANIFEST_VERSION,
            backup_id: BACKUP_ID.to_string(),
            server_id: SERVER_ID.to_string(),
            version: "1.21.1".to_string(),
            created_at: "2026-12-19T10:00:00Z".to_string(),
            format: "tar.gz".to_string(),
            archive_bytes: ARCHIVE_BYTES.len() as u64,
            source_bytes: 5,
            largest_file_bytes: 5,
            entries: 1,
            duration_ms: 1,
            sha256: hex(&Sha256::digest(ARCHIVE_BYTES)),
            exclusion_policy: EXCLUSION_POLICY.to_string(),
        };
        Self {
            root,
            data,
            backups,
            secret,
            pair,
            manifest,
        }
    }

    fn write_pair(&self) {
        fs::write(self.pair.join(ARCHIVE_NAME), ARCHIVE_BYTES).expect("archive");
        fs::write(
            self.pair.join(MANIFEST_NAME),
            manifest_bytes(&self.manifest).expect("manifest bytes"),
        )
        .expect("manifest");
    }

    fn server_env(&self, port: u16) -> Vec<(String, String)> {
        vec![
            ("FS_HELPER_BIND".to_string(), format!("127.0.0.1:{port}")),
            ("FS_DATA_ROOT".to_string(), self.data.display().to_string()),
            (
                "FS_BACKUP_ROOT".to_string(),
                self.backups.display().to_string(),
            ),
            (
                "FS_HELPER_SECRET_FILE".to_string(),
                self.secret.display().to_string(),
            ),
            ("FS_BACKUP_QUOTA_BYTES".to_string(), QUOTA_BYTES.to_string()),
            ("MIN_FREE_DISK_MB".to_string(), "1".to_string()),
        ]
    }

    fn verify_pair_env(&self) -> Vec<(String, String)> {
        vec![
            ("FS_VERIFY_POLICY".to_string(), VERIFY_POLICY.to_string()),
            ("FS_VERIFY_SERVER_ID".to_string(), SERVER_ID.to_string()),
            ("FS_VERIFY_BACKUP_ID".to_string(), BACKUP_ID.to_string()),
            (
                "FS_VERIFY_ENROLLMENT_ID".to_string(),
                ENROLLMENT_ID.to_string(),
            ),
            (
                "FS_VERIFY_OPERATION_ID".to_string(),
                OPERATION_ID.to_string(),
            ),
            (
                "FS_VERIFY_MINECRAFT_VERSION".to_string(),
                self.manifest.version.clone(),
            ),
            (
                "FS_VERIFY_ARCHIVE_BYTES".to_string(),
                self.manifest.archive_bytes.to_string(),
            ),
            (
                "FS_VERIFY_SOURCE_BYTES".to_string(),
                self.manifest.source_bytes.to_string(),
            ),
            (
                "FS_VERIFY_LARGEST_FILE_BYTES".to_string(),
                self.manifest.largest_file_bytes.to_string(),
            ),
            (
                "FS_VERIFY_ENTRIES".to_string(),
                self.manifest.entries.to_string(),
            ),
            (
                "FS_VERIFY_ARCHIVE_SHA256".to_string(),
                self.manifest.sha256.clone(),
            ),
            (
                "FS_VERIFY_MANIFEST_SHA256".to_string(),
                manifest_sha256(&self.manifest).expect("manifest sha"),
            ),
            (
                "FS_VERIFY_PAIR_DIR".to_string(),
                self.pair.display().to_string(),
            ),
            ("FS_VERIFY_DEADLINE_SECONDS".to_string(), "30".to_string()),
        ]
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct HelperProcess {
    child: Child,
    stderr: mpsc::Receiver<String>,
}

impl HelperProcess {
    fn start(fixture: &Fixture, port: u16) -> Self {
        let mut child = Command::new(binary())
            .env_remove("FS_HELPER_MODE")
            .envs(fixture.server_env(port))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn helper server");
        let stderr = child.stderr.take().expect("stderr pipe");
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines() {
                let Ok(line) = line else { break };
                if sender.send(line).is_err() {
                    break;
                }
            }
        });
        Self {
            child,
            stderr: receiver,
        }
    }

    fn await_listening(&mut self) -> Vec<String> {
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut seen = Vec::new();
        while Instant::now() < deadline {
            match self.stderr.recv_timeout(Duration::from_millis(200)) {
                Ok(line) => {
                    let listening = line.trim() == "fs-helper listening";
                    seen.push(line);
                    if listening {
                        return seen;
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if let Ok(Some(status)) = self.child.try_wait() {
                        panic!("helper exited before listening: {status}; stderr {seen:?}");
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        panic!("helper never reported listening; stderr {seen:?}");
    }

    fn wait_exit(&mut self, timeout: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Ok(Some(status)) = self.child.try_wait() {
                return Some(status);
            }
            if Instant::now() > deadline {
                return None;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn drain_stderr(&self) -> Vec<String> {
        std::thread::sleep(Duration::from_millis(100));
        let mut lines = Vec::new();
        while let Ok(line) = self.stderr.try_recv() {
            lines.push(line);
        }
        lines
    }

    fn is_running(&mut self) -> bool {
        self.child.try_wait().expect("server status").is_none()
    }

    fn terminate(&mut self) {
        // SAFETY: the child pid is owned by this process handle and has not
        // been reaped yet, so the signal targets the live helper server.
        unsafe { libc::kill(self.child.id() as libc::pid_t, libc::SIGTERM) };
        if self.wait_exit(Duration::from_secs(10)).is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
            panic!("helper server ignored SIGTERM");
        }
    }
}

impl Drop for HelperProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
    listener.local_addr().expect("local addr").port()
}

fn http_get(port: u16, path: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect helper");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("read timeout");
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {TOKEN}\r\nConnection: close\r\n\r\n"
    )
    .expect("write request");
    let mut response = String::new();
    stream.read_to_string(&mut response).expect("read response");
    response
}

#[test]
fn held_store_lock_refuses_a_second_helper_and_verify_pair_ignores_it() {
    let fixture = Fixture::new();
    fixture.write_pair();
    let port = free_port();
    let mut holder = HelperProcess::start(&fixture, port);
    let startup = holder.await_listening();
    assert!(
        !startup
            .iter()
            .any(|line| line.contains("startup probe not ready")),
        "holder startup: {startup:?}"
    );

    let lock_path = fixture.backups.join(".ops").join("helper.lock");
    assert!(lock_path.is_file(), "helper lock file missing");

    let health = http_get(port, "/healthz");
    assert!(health.starts_with("HTTP/1.1 200"), "healthz: {health}");
    assert!(health.contains("\"ready\":true"), "healthz: {health}");
    let capacity = http_get(port, "/v1/capacity");
    assert!(capacity.starts_with("HTTP/1.1 200"), "capacity: {capacity}");
    assert!(
        capacity.contains(&format!("\"quotaBytes\":{QUOTA_BYTES}")),
        "capacity: {capacity}"
    );

    // Second helper on the same real roots must be refused by the store flock.
    let before_refused = snapshot(&fixture.backups);
    let mut refused = HelperProcess::start(&fixture, free_port());
    let status = refused
        .wait_exit(Duration::from_secs(20))
        .expect("second helper stayed alive instead of refusing the held lock");
    let refused_stderr = refused.drain_stderr();
    assert_eq!(status.code(), Some(1), "stderr {refused_stderr:?}");
    assert!(
        refused_stderr
            .iter()
            .any(|line| line == "fs-helper backup store is not ready"),
        "stderr {refused_stderr:?}"
    );
    assert!(
        !refused_stderr
            .iter()
            .any(|line| line == "fs-helper listening"),
        "stderr {refused_stderr:?}"
    );
    assert_eq!(
        snapshot(&fixture.backups),
        before_refused,
        "refused attempt mutated the backup root"
    );

    // The holder keeps owning a working store after the refused attempt.
    assert!(
        holder.is_running(),
        "holder exited after the refused attempt"
    );
    let capacity_after = http_get(port, "/v1/capacity");
    assert!(
        capacity_after.starts_with("HTTP/1.1 200"),
        "capacity after refusal: {capacity_after}"
    );

    // D-8 verify-pair on a real pair tree while the store lock is held.
    let before_verify_pair = snapshot(&fixture.backups);
    let verify = Command::new(binary())
        .env_remove("FS_HELPER_MODE")
        .arg("verify-pair")
        .envs(fixture.verify_pair_env())
        .stdin(Stdio::null())
        .output()
        .expect("run verify-pair");
    let verify_stdout = String::from_utf8_lossy(&verify.stdout).to_string();
    let verify_stderr = String::from_utf8_lossy(&verify.stderr).to_string();
    // SAFETY: geteuid/getegid are always safe process queries with no
    // arguments and no memory access.
    let (euid, egid) = unsafe { (libc::geteuid(), libc::getegid()) };
    if euid == 1000 && egid == 1000 {
        assert_eq!(
            verify.status.code(),
            Some(0),
            "stdout {verify_stdout} stderr {verify_stderr}"
        );
        let receipt: serde_json::Value =
            serde_json::from_str(verify_stdout.trim()).expect("receipt json");
        assert_eq!(receipt["version"], 1);
        assert_eq!(receipt["status"], "OK");
        assert_eq!(receipt["policy"], VERIFY_POLICY);
        assert_eq!(receipt["serverId"], SERVER_ID);
        assert_eq!(receipt["backupId"], BACKUP_ID);
        assert_eq!(receipt["enrollmentId"], ENROLLMENT_ID);
        assert_eq!(receipt["operationId"], OPERATION_ID);
        assert_eq!(receipt["archiveBytes"], ARCHIVE_BYTES.len());
        assert!(!verify_stdout.contains(&fixture.pair.display().to_string()));
        assert!(!verify_stdout.contains(&fixture.manifest.sha256));
    } else {
        assert_eq!(
            verify.status.code(),
            Some(2),
            "stdout {verify_stdout} stderr {verify_stderr}"
        );
        assert!(
            verify_stderr.contains("verify-pair mode requires uid:gid 1000:1000"),
            "stderr {verify_stderr}"
        );
    }
    assert_eq!(
        snapshot(&fixture.backups),
        before_verify_pair,
        "verify-pair mutated or added state under the backup root"
    );
    assert!(
        holder.is_running(),
        "holder exited after verify-pair ran against its roots"
    );
    let mut after_verify_refused = HelperProcess::start(&fixture, free_port());
    let after_status = after_verify_refused
        .wait_exit(Duration::from_secs(20))
        .expect("second helper stayed alive after verify-pair");
    assert_eq!(after_status.code(), Some(1));
    assert!(
        after_verify_refused
            .drain_stderr()
            .iter()
            .any(|line| line == "fs-helper backup store is not ready"),
        "store lock was not still held after verify-pair"
    );

    // SIGTERM releases the lock; a fresh helper acquires it on the same roots.
    holder.terminate();
    let before_restart = snapshot(&fixture.backups);
    let mut successor = HelperProcess::start(&fixture, free_port());
    let successor_startup = successor.await_listening();
    assert!(
        !successor_startup
            .iter()
            .any(|line| line.contains("startup probe not ready")),
        "successor startup: {successor_startup:?}"
    );
    successor.terminate();
    assert_eq!(
        snapshot(&fixture.backups),
        before_restart,
        "lock takeover changed the backup root"
    );
}
