//! Shared custody fixture setup for the integration tests. Lives in a
//! subdirectory so Cargo does not build it as its own test target.

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use minepanel_fs_helper::custody::{parse_request, CustodyRequest};
use sha2::{Digest, Sha256};

pub const SERVER_ID: &str = "11111111-1111-4111-8111-111111111111";
pub const ENROLLMENT_ID: &str = "44444444-4444-4444-8444-444444444444";
pub const OPERATION_ID: &str = "22222222-2222-4222-8222-222222222222";
pub const PACKAGE_ID: &str = "33333333-3333-4333-8333-333333333333";
pub const RELEASE_ID: &str = "55555555-5555-4555-8555-555555555555";
pub const PAYLOAD: &[u8] = b"minepanel-custody-fixture-jar-bytes-0123456789";

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

pub struct Fixture {
    pub root: PathBuf,
    pub inbox: PathBuf,
    pub state: PathBuf,
}

impl Fixture {
    pub fn new() -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("fs-helper-custody-{}-{id}", std::process::id()));
        let inbox = root.join("inbox");
        let state = root.join("state");
        fs::create_dir_all(&inbox).expect("inbox root");
        fs::create_dir_all(&state).expect("state root");
        fs::set_permissions(&inbox, fs::Permissions::from_mode(0o711)).expect("inbox mode");
        fs::set_permissions(&root, fs::Permissions::from_mode(0o711)).expect("fixture mode");
        Self { root, inbox, state }
    }

    pub fn write_inbox(&self, release_id: &str, bytes: &[u8]) {
        let path = self.inbox.join(format!("{release_id}.jar"));
        fs::write(&path, bytes).expect("inbox jar");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o440)).expect("inbox jar mode");
    }

    pub fn store_leaf(&self, sha256: &str) -> PathBuf {
        self.state
            .join(SERVER_ID)
            .join("packages")
            .join(PACKAGE_ID)
            .join(format!("{sha256}.jar"))
    }

    pub fn journal_path(&self) -> PathBuf {
        self.state
            .join(SERVER_ID)
            .join("ops")
            .join(OPERATION_ID)
            .join("journal.json")
    }

    pub fn tmp_jar(&self) -> PathBuf {
        self.state
            .join(SERVER_ID)
            .join(".minepanel-tmp")
            .join(OPERATION_ID)
            .join("package.jar")
    }

    pub fn request(&self, verb: &str, sha256: &str, bytes: u64, phase: &str) -> CustodyRequest {
        self.request_with(verb, sha256, bytes, phase, OPERATION_ID, RELEASE_ID)
    }

    pub fn request_with(
        &self,
        verb: &str,
        sha256: &str,
        bytes: u64,
        phase: &str,
        operation_id: &str,
        release_id: &str,
    ) -> CustodyRequest {
        let mut env: BTreeMap<&str, String> = BTreeMap::new();
        env.insert("FS_CUSTODY_POLICY", "extensions-custody-v1".to_string());
        env.insert("FS_CUSTODY_SERVER_ID", SERVER_ID.to_string());
        env.insert("FS_CUSTODY_ENROLLMENT_ID", ENROLLMENT_ID.to_string());
        env.insert("FS_CUSTODY_OPERATION_ID", operation_id.to_string());
        env.insert("FS_CUSTODY_PACKAGE_ID", PACKAGE_ID.to_string());
        env.insert("FS_CUSTODY_RELEASE_ID", release_id.to_string());
        env.insert("FS_CUSTODY_SHA256", sha256.to_string());
        env.insert("FS_CUSTODY_BYTES", bytes.to_string());
        env.insert("FS_CUSTODY_PHASE", phase.to_string());
        env.insert("FS_CUSTODY_INBOX_ROOT", self.inbox.display().to_string());
        env.insert("FS_CUSTODY_STATE_ROOT", self.state.display().to_string());
        env.insert("FS_CUSTODY_DEADLINE_SECONDS", "20".to_string());
        parse_request(verb, &|name| env.get(name).cloned()).expect("custody request")
    }

    pub fn intake_request(&self) -> CustodyRequest {
        self.request(
            "intake",
            &sha256_hex(PAYLOAD),
            PAYLOAD.len() as u64,
            "STAGED",
        )
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

pub fn mode_of(path: &Path) -> u32 {
    fs::symlink_metadata(path)
        .expect("metadata")
        .permissions()
        .mode()
        & 0o7777
}
