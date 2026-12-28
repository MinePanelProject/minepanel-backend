use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use minepanel_fs_helper::custody::{
    parse_request, receipt_ok_json, refusal_json, run, validate_journal_text, CustodyRefusal,
    CustodyRequest, CustodyVerb,
};
use sha2::{Digest, Sha256};

const SERVER_ID: &str = "11111111-1111-4111-8111-111111111111";
const ENROLLMENT_ID: &str = "44444444-4444-4444-8444-444444444444";
const OPERATION_ID: &str = "22222222-2222-4222-8222-222222222222";
const PACKAGE_ID: &str = "33333333-3333-4333-8333-333333333333";
const RELEASE_ID: &str = "55555555-5555-4555-8555-555555555555";
const OLD_PAYLOAD: &[u8] = b"minepanel-custody-old-live-jar-bytes-0123456789";
const NEW_PAYLOAD: &[u8] = b"minepanel-custody-new-live-jar-bytes-abcdefghij";
const OTHER_PACKAGE_ID: &str = "66666666-6666-4666-8666-666666666666";
const SIBLING_PAYLOAD: &[u8] = b"minepanel-custody-sibling-live-jar-bytes-9876543210";

fn sibling_expected_live(payload: &[u8]) -> String {
    format!(
        "mp-{OTHER_PACKAGE_ID}.jar:{}:{}",
        sha256_hex(payload),
        payload.len()
    )
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

fn mode_of(path: &Path) -> u32 {
    fs::symlink_metadata(path)
        .expect("metadata")
        .permissions()
        .mode()
        & 0o7777
}

struct Fixture {
    root: PathBuf,
    inbox: PathBuf,
    state: PathBuf,
    live: PathBuf,
    live_device: String,
    live_inode: String,
}

impl Fixture {
    fn new() -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("fs-helper-publish-{}-{id}", std::process::id()));
        let inbox = root.join("inbox");
        let state = root.join("state");
        let live = root.join("loader");
        fs::create_dir_all(&inbox).expect("inbox root");
        fs::create_dir_all(&state).expect("state root");
        fs::create_dir_all(&live).expect("live root");
        fs::set_permissions(&inbox, fs::Permissions::from_mode(0o711)).expect("inbox mode");
        fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).expect("state mode");
        fs::set_permissions(&live, fs::Permissions::from_mode(0o755)).expect("live mode");
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).expect("root mode");
        let meta = fs::symlink_metadata(&live).expect("live metadata");
        Self {
            root,
            inbox,
            state,
            live,
            live_device: meta.dev().to_string(),
            live_inode: meta.ino().to_string(),
        }
    }

    fn live_leaf_path(&self) -> PathBuf {
        self.live.join(format!("mp-{PACKAGE_ID}.jar"))
    }

    fn store_leaf(&self, sha256: &str) -> PathBuf {
        self.state
            .join(SERVER_ID)
            .join("packages")
            .join(PACKAGE_ID)
            .join(format!("{sha256}.jar"))
    }

    fn journal_path(&self) -> PathBuf {
        self.journal_path_for(OPERATION_ID)
    }

    fn journal_path_for(&self, operation_id: &str) -> PathBuf {
        self.state
            .join(SERVER_ID)
            .join("ops")
            .join(operation_id)
            .join("journal.json")
    }

    fn write_inbox(&self, release_id: &str, bytes: &[u8]) {
        let path = self.inbox.join(format!("{release_id}.jar"));
        if path.exists() {
            fs::set_permissions(&path, fs::Permissions::from_mode(0o640))
                .expect("inbox jar writable");
        }
        fs::write(&path, bytes).expect("inbox jar");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o440)).expect("inbox jar mode");
    }

    fn base_env(&self) -> BTreeMap<&'static str, String> {
        let mut env: BTreeMap<&'static str, String> = BTreeMap::new();
        env.insert("FS_CUSTODY_POLICY", "extensions-custody-v1".to_string());
        env.insert("FS_CUSTODY_SERVER_ID", SERVER_ID.to_string());
        env.insert("FS_CUSTODY_ENROLLMENT_ID", ENROLLMENT_ID.to_string());
        env.insert("FS_CUSTODY_OPERATION_ID", OPERATION_ID.to_string());
        env.insert("FS_CUSTODY_PACKAGE_ID", PACKAGE_ID.to_string());
        env.insert("FS_CUSTODY_RELEASE_ID", RELEASE_ID.to_string());
        env.insert("FS_CUSTODY_INBOX_ROOT", self.inbox.display().to_string());
        env.insert("FS_CUSTODY_STATE_ROOT", self.state.display().to_string());
        env.insert("FS_CUSTODY_DEADLINE_SECONDS", "20".to_string());
        env
    }

    fn request_from(
        &self,
        verb: &str,
        env: BTreeMap<&'static str, String>,
    ) -> Result<CustodyRequest, String> {
        parse_request(verb, &|name| env.get(name).cloned())
    }

    fn base_env_for(&self, operation_id: &str, release_id: &str) -> BTreeMap<&'static str, String> {
        let mut env = self.base_env();
        env.insert("FS_CUSTODY_OPERATION_ID", operation_id.to_string());
        env.insert("FS_CUSTODY_RELEASE_ID", release_id.to_string());
        env
    }

    fn custody_request_for(
        &self,
        operation_id: &str,
        release_id: &str,
        verb: &str,
        sha256: &str,
        bytes: u64,
        phase: &str,
    ) -> CustodyRequest {
        let mut env = self.base_env_for(operation_id, release_id);
        env.insert("FS_CUSTODY_SHA256", sha256.to_string());
        env.insert("FS_CUSTODY_BYTES", bytes.to_string());
        env.insert("FS_CUSTODY_PHASE", phase.to_string());
        self.request_from(verb, env).expect("custody request")
    }

    fn publish_env(
        &self,
        action: &str,
        target_enabled: bool,
        payload: &[u8],
        previous: Option<&[u8]>,
    ) -> BTreeMap<&'static str, String> {
        self.publish_env_for(
            OPERATION_ID,
            RELEASE_ID,
            action,
            target_enabled,
            payload,
            previous,
        )
    }

    fn publish_env_for(
        &self,
        operation_id: &str,
        release_id: &str,
        action: &str,
        target_enabled: bool,
        payload: &[u8],
        previous: Option<&[u8]>,
    ) -> BTreeMap<&'static str, String> {
        let mut env = self.base_env_for(operation_id, release_id);
        env.insert("FS_CUSTODY_SHA256", sha256_hex(payload));
        env.insert("FS_CUSTODY_BYTES", payload.len().to_string());
        env.insert("FS_CUSTODY_PHASE", "SUCCEEDED".to_string());
        env.insert("FS_CUSTODY_ACTION", action.to_string());
        env.insert(
            "FS_CUSTODY_TARGET_ENABLED",
            if target_enabled { "true" } else { "false" }.to_string(),
        );
        env.insert("FS_CUSTODY_TARGET_STATE", "stopped".to_string());
        env.insert("FS_CUSTODY_LIVE_ROOT", self.live.display().to_string());
        env.insert("FS_CUSTODY_LIVE_DEVICE", self.live_device.clone());
        env.insert("FS_CUSTODY_LIVE_INODE", self.live_inode.clone());
        env.insert("FS_CUSTODY_EXPECTED_LIVE", String::new());
        if let Some(old) = previous {
            env.insert("FS_CUSTODY_PREVIOUS_LEAF", format!("mp-{PACKAGE_ID}.jar"));
            env.insert("FS_CUSTODY_PREVIOUS_SHA256", sha256_hex(old));
            env.insert("FS_CUSTODY_PREVIOUS_BYTES", old.len().to_string());
            env.insert("FS_CUSTODY_PREVIOUS_INODE", "0".to_string());
            env.insert("FS_CUSTODY_PREVIOUS_DEVICE", "0".to_string());
        }
        env
    }

    fn publish_request(
        &self,
        action: &str,
        target_enabled: bool,
        payload: &[u8],
        previous: Option<&[u8]>,
    ) -> CustodyRequest {
        let env = self.publish_env(action, target_enabled, payload, previous);
        self.request_from("publish", env).expect("publish request")
    }

    fn publish_request_for(
        &self,
        operation_id: &str,
        release_id: &str,
        action: &str,
        target_enabled: bool,
        payload: &[u8],
        previous: Option<&[u8]>,
    ) -> CustodyRequest {
        let env = self.publish_env_for(
            operation_id,
            release_id,
            action,
            target_enabled,
            payload,
            previous,
        );
        self.request_from("publish", env).expect("publish request")
    }

    fn journal_intent_for(&self, operation_id: &str, release_id: &str, payload: &[u8]) {
        let intent = self.custody_request_for(
            operation_id,
            release_id,
            "journal",
            &sha256_hex(payload),
            payload.len() as u64,
            "PUBLISH_INTENT",
        );
        run(&intent).expect("journal intent");
    }

    fn stage_release_for(&self, operation_id: &str, release_id: &str, payload: &[u8]) {
        self.write_inbox(release_id, payload);
        let intake = self.custody_request_for(
            operation_id,
            release_id,
            "intake",
            &sha256_hex(payload),
            payload.len() as u64,
            "STAGED",
        );
        run(&intake).expect("intake");
        self.journal_intent_for(operation_id, release_id, payload);
    }

    /// Seeds one sealed off-tree store copy as an earlier retained release
    /// (its own earlier operation would have intaken it).
    fn seed_store(&self, payload: &[u8]) {
        let sha = sha256_hex(payload);
        let leaf = self.store_leaf(&sha);
        fs::create_dir_all(leaf.parent().expect("store parent")).expect("store dirs");
        let dir = self.state.join(SERVER_ID).join("packages").join(PACKAGE_ID);
        for ancestor in [
            self.state.join(SERVER_ID),
            self.state.join(SERVER_ID).join("packages"),
            dir,
        ] {
            fs::set_permissions(&ancestor, fs::Permissions::from_mode(0o700))
                .expect("private store dir");
        }
        fs::write(&leaf, payload).expect("store leaf");
        fs::set_permissions(&leaf, fs::Permissions::from_mode(0o400)).expect("store leaf mode");
    }

    /// Stores one payload off-tree through the real intake verb, leaving the
    /// journal at STAGED and then advancing it to PUBLISH_INTENT.
    fn stage_release(&self, payload: &[u8]) {
        self.stage_release_for(OPERATION_ID, RELEASE_ID, payload);
    }

    fn seed_live(&self, payload: &[u8]) {
        let path = self.live_leaf_path();
        fs::write(&path, payload).expect("live jar");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).expect("live mode");
    }

    fn sibling_leaf_path(&self) -> PathBuf {
        self.live.join(format!("mp-{OTHER_PACKAGE_ID}.jar"))
    }

    fn seed_sibling_live(&self, payload: &[u8]) {
        let path = self.sibling_leaf_path();
        fs::write(&path, payload).expect("sibling live jar");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).expect("sibling live mode");
    }

    fn assert_clean_live_tree(&self) {
        assert!(
            !self.live.join(".minepanel-tmp").exists(),
            "scratch must be gone"
        );
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn publish_enable_installs_live_jar_atomically_and_records_phases() {
    let fixture = Fixture::new();
    fixture.stage_release(NEW_PAYLOAD);
    let request = fixture.publish_request("enable", true, NEW_PAYLOAD, None);
    let outcome = run(&request).expect("publish outcome");
    assert_eq!(outcome.verb, CustodyVerb::Publish);
    assert_eq!(outcome.store, "verified");
    assert_eq!(outcome.journal, Some("written"));
    assert_eq!(outcome.phase.as_deref(), Some("SUCCEEDED"));
    assert_eq!(outcome.entries, Some(1));

    let leaf = fixture.live_leaf_path();
    assert_eq!(fs::read(&leaf).expect("live jar"), NEW_PAYLOAD);
    assert_eq!(mode_of(&leaf), 0o400);
    let meta = fs::symlink_metadata(&leaf).expect("live metadata");
    assert_eq!(meta.nlink(), 1);
    assert_eq!(&outcome.inode, &meta.ino().to_string());
    assert_eq!(&outcome.device, &meta.dev().to_string());
    fixture.assert_clean_live_tree();

    // The journal records the RUNNING->SUCCEEDED progression with the final
    // actual orientation and seals exactly.
    let journal_text = fs::read_to_string(fixture.journal_path()).expect("journal text");
    validate_journal_text(&journal_text).expect("journal validates");
    assert_eq!(mode_of(&fixture.journal_path()), 0o600);
    assert!(journal_text.contains("\"phase\":\"SUCCEEDED\""));
    assert!(journal_text.contains("\"expected\":null"));
    assert!(journal_text.contains(&format!("\"inode\":\"{}\"", meta.ino())));
    assert!(journal_text.contains(&sha256_hex(NEW_PAYLOAD)));

    let receipt = receipt_ok_json(&request, &outcome).expect("receipt");
    assert!(receipt.contains("\"verb\":\"publish\""));
    assert!(receipt.contains("\"entries\":1"));
    assert!(receipt.contains("\"phase\":\"SUCCEEDED\""));
    assert!(!receipt.contains(&fixture.root.display().to_string()));
    assert!(!receipt.contains("loader"));
}

#[test]
fn publish_update_exchanges_previous_live_jar_and_keeps_off_tree_checkpoint() {
    let fixture = Fixture::new();
    fixture.seed_live(OLD_PAYLOAD);
    fixture.seed_store(OLD_PAYLOAD);
    fixture.stage_release(NEW_PAYLOAD);
    let request = fixture.publish_request("update", true, NEW_PAYLOAD, Some(OLD_PAYLOAD));
    let outcome = run(&request).expect("publish update");
    assert_eq!(outcome.entries, Some(1));

    let leaf = fixture.live_leaf_path();
    assert_eq!(fs::read(&leaf).expect("live jar"), NEW_PAYLOAD);
    assert_eq!(mode_of(&leaf), 0o400);
    fixture.assert_clean_live_tree();
    // The displaced old bytes are still durable off-tree as the checkpoint.
    assert!(fixture.store_leaf(&sha256_hex(OLD_PAYLOAD)).exists());
    let journal_text = fs::read_to_string(fixture.journal_path()).expect("journal text");
    assert!(journal_text.contains(&sha256_hex(OLD_PAYLOAD)));
    assert!(journal_text.contains(&sha256_hex(NEW_PAYLOAD)));
    assert!(journal_text.contains("\"expected\":{"));
    assert!(journal_text.contains("\"actual\":{"));
}

#[test]
fn publish_disable_quarantines_and_removes_only_the_exact_live_jar() {
    let fixture = Fixture::new();
    fixture.seed_live(OLD_PAYLOAD);
    fixture.stage_release(OLD_PAYLOAD);
    let request = fixture.publish_request("disable", false, OLD_PAYLOAD, Some(OLD_PAYLOAD));
    let outcome = run(&request).expect("publish disable");
    assert_eq!(outcome.entries, Some(0));
    assert_eq!(outcome.inode, "");
    assert_eq!(outcome.device, "");
    // A different package live jar is managed content and stays untouched.
    assert!(!fixture.live_leaf_path().exists());
    fixture.assert_clean_live_tree();
    let journal_text = fs::read_to_string(fixture.journal_path()).expect("journal text");
    assert!(journal_text.contains("\"actual\":null"));
    assert!(journal_text.contains("\"phase\":\"SUCCEEDED\""));
}

#[test]
fn publish_rollback_restores_predecessor_bytes_and_enabled_state() {
    let fixture = Fixture::new();
    fixture.seed_live(NEW_PAYLOAD);
    fixture.seed_store(NEW_PAYLOAD);
    fixture.stage_release(OLD_PAYLOAD);
    let request = fixture.publish_request("rollback", true, OLD_PAYLOAD, Some(NEW_PAYLOAD));
    let outcome = run(&request).expect("publish rollback");
    assert_eq!(outcome.entries, Some(1));
    assert_eq!(
        fs::read(fixture.live_leaf_path()).expect("live"),
        OLD_PAYLOAD
    );
    fixture.assert_clean_live_tree();

    // Rollback of a disabled checkpoint withdraws the live jar.
    let second = Fixture::new();
    second.seed_live(OLD_PAYLOAD);
    second.stage_release(OLD_PAYLOAD);
    let disable = second.publish_request("rollback", false, OLD_PAYLOAD, Some(OLD_PAYLOAD));
    let outcome = run(&disable).expect("publish rollback disabled");
    assert_eq!(outcome.entries, Some(0));
    assert!(!second.live_leaf_path().exists());
    second.assert_clean_live_tree();
}

#[test]
fn publish_install_and_disabled_update_touch_no_live_entry() {
    let fixture = Fixture::new();
    fixture.stage_release(NEW_PAYLOAD);
    let install = fixture.publish_request("install", false, NEW_PAYLOAD, None);
    let outcome = run(&install).expect("publish install");
    assert_eq!(outcome.entries, Some(0));
    assert!(!fixture.live_leaf_path().exists());

    // Disabled update: still no live file, journal reaches SUCCEEDED.
    let second = Fixture::new();
    second.stage_release(NEW_PAYLOAD);
    let update = second.publish_request("update", false, NEW_PAYLOAD, None);
    let outcome = run(&update).expect("publish disabled update");
    assert_eq!(outcome.entries, Some(0));
    assert!(!second.live_leaf_path().exists());
    second.assert_clean_live_tree();
    let journal_text = fs::read_to_string(second.journal_path()).expect("journal text");
    assert!(journal_text.contains("\"phase\":\"SUCCEEDED\""));
}

#[test]
fn publish_refuses_unsafe_live_trees_before_any_mutation() {
    let fixture = Fixture::new();
    fixture.stage_release(NEW_PAYLOAD);

    // Symlinked live leaf is never followed.
    let outside = fixture.root.join("outside.jar");
    fs::write(&outside, NEW_PAYLOAD).expect("outside");
    std::os::unix::fs::symlink(&outside, fixture.live_leaf_path()).expect("symlink leaf");
    let enable = fixture.publish_request("enable", true, NEW_PAYLOAD, None);
    assert_eq!(
        run(&enable).expect_err("unexpected live leaf"),
        CustodyRefusal::LiveLeafUnexpected
    );
    fs::remove_file(fixture.live_leaf_path()).expect("remove symlink");

    // Unexpected foreign entry refuses the exact layout.
    let foreign = fixture.live.join("foreign.jar");
    fs::write(&foreign, b"foreign").expect("foreign");
    assert_eq!(
        run(&enable).expect_err("foreign entry"),
        CustodyRefusal::LiveLeafUnexpected
    );
    fs::remove_file(&foreign).expect("remove foreign");

    // Scratch / copy-in-progress refuses.
    fs::create_dir(fixture.live.join(".minepanel-tmp")).expect("scratch");
    fs::set_permissions(
        fixture.live.join(".minepanel-tmp"),
        fs::Permissions::from_mode(0o700),
    )
    .expect("scratch mode");
    assert_eq!(
        run(&enable).expect_err("scratch present"),
        CustodyRefusal::ScratchPresent
    );
    fs::remove_dir(fixture.live.join(".minepanel-tmp")).expect("remove scratch");

    // A symlinked scratch parent is refused as scratch/copy-in-progress too.
    let elsewhere = fixture.root.join("scratch-target");
    fs::create_dir(&elsewhere).expect("scratch target");
    std::os::unix::fs::symlink(&elsewhere, fixture.live.join(".minepanel-tmp"))
        .expect("scratch symlink");
    assert_eq!(
        run(&enable).expect_err("scratch symlink"),
        CustodyRefusal::ScratchPresent
    );
    fs::remove_file(fixture.live.join(".minepanel-tmp")).expect("remove symlink");

    // Group-writable live root refuses ownership proof.
    fs::set_permissions(&fixture.live, fs::Permissions::from_mode(0o777)).expect("loose root");
    assert_eq!(
        run(&enable).expect_err("loose root"),
        CustodyRefusal::LiveRootUnsafe
    );
    fs::set_permissions(&fixture.live, fs::Permissions::from_mode(0o755)).expect("root mode");

    // Wrong loader bind identity refuses.
    let mut env = fixture.publish_env("enable", true, NEW_PAYLOAD, None);
    env.insert("FS_CUSTODY_LIVE_INODE", "1".to_string());
    let wrong_bind = fixture.request_from("publish", env).expect("request");
    assert_eq!(
        run(&wrong_bind).expect_err("root mismatch"),
        CustodyRefusal::LiveRootMismatch
    );
    assert!(!fixture.live_leaf_path().exists());
    fixture.assert_clean_live_tree();
}

#[test]
fn publish_refuses_size_hash_churn_and_unexpected_entries_pre_mutation() {
    let fixture = Fixture::new();
    fixture.seed_live(OLD_PAYLOAD);
    fixture.seed_store(OLD_PAYLOAD);
    fixture.stage_release(NEW_PAYLOAD);

    // Hash mismatch against the expected previous live orientation.
    let mut tampered = OLD_PAYLOAD.to_vec();
    tampered[0] ^= 0xff;
    let request = fixture.publish_request("update", true, NEW_PAYLOAD, Some(&tampered));
    assert_eq!(
        run(&request).expect_err("previous digest mismatch"),
        CustodyRefusal::LiveHashMismatch
    );

    // Size ceiling/mismatch: declared previous bytes differ from the live leaf.
    let mut env = fixture.publish_env("update", true, NEW_PAYLOAD, Some(OLD_PAYLOAD));
    env.insert(
        "FS_CUSTODY_PREVIOUS_BYTES",
        (OLD_PAYLOAD.len() + 1).to_string(),
    );
    let wrong_size = fixture.request_from("publish", env).expect("request");
    assert_eq!(
        run(&wrong_size).expect_err("previous size mismatch"),
        CustodyRefusal::LiveHashMismatch
    );

    // Live leaf with an unexpected mode (not the sealed 0400) refuses.
    fs::set_permissions(fixture.live_leaf_path(), fs::Permissions::from_mode(0o644))
        .expect("live mode");
    let request = fixture.publish_request("update", true, NEW_PAYLOAD, Some(OLD_PAYLOAD));
    assert_eq!(
        run(&request).expect_err("unsafe live mode"),
        CustodyRefusal::LiveLeafUnsafe
    );
    fs::set_permissions(fixture.live_leaf_path(), fs::Permissions::from_mode(0o400))
        .expect("live mode");

    // A hardlinked live leaf (nlink > 1) is churn and refuses.
    let alias = fixture.root.join("alias.jar");
    fs::hard_link(fixture.live_leaf_path(), &alias).expect("hard link");
    let request = fixture.publish_request("update", true, NEW_PAYLOAD, Some(OLD_PAYLOAD));
    assert_eq!(
        run(&request).expect_err("linked live leaf"),
        CustodyRefusal::LiveLeafUnsafe
    );
    fs::remove_file(&alias).expect("remove alias");

    // Missing previous live leaf refuses.
    fs::remove_file(fixture.live_leaf_path()).expect("remove live");
    let request = fixture.publish_request("update", true, NEW_PAYLOAD, Some(OLD_PAYLOAD));
    assert_eq!(
        run(&request).expect_err("missing live leaf"),
        CustodyRefusal::LiveLeafMissing
    );

    // Disabled enable (live leaf expected absent) with a stray managed leaf is
    // an unexpected entry.
    fixture.seed_live(OLD_PAYLOAD);
    let enable = fixture.publish_request("enable", true, NEW_PAYLOAD, None);
    assert_eq!(
        run(&enable).expect_err("unexpected managed leaf"),
        CustodyRefusal::LiveLeafUnexpected
    );
    assert_eq!(
        fs::read(fixture.live_leaf_path()).expect("live intact"),
        OLD_PAYLOAD
    );
    fixture.assert_clean_live_tree();
}

#[test]
fn publish_verifies_complete_anchored_prestate_before_mutation() {
    // Clean pre-state with an expected enabled sibling publishes and leaves
    // the sibling bytes untouched.
    let fixture = Fixture::new();
    fixture.stage_release(NEW_PAYLOAD);
    fixture.seed_sibling_live(SIBLING_PAYLOAD);
    let mut env = fixture.publish_env("enable", true, NEW_PAYLOAD, None);
    env.insert(
        "FS_CUSTODY_EXPECTED_LIVE",
        sibling_expected_live(SIBLING_PAYLOAD),
    );
    let clean = fixture.request_from("publish", env).expect("clean request");
    let outcome = run(&clean).expect("clean prestate publishes");
    assert_eq!(outcome.entries, Some(2));
    assert_eq!(
        fs::read(fixture.sibling_leaf_path()).expect("sibling intact"),
        SIBLING_PAYLOAD
    );
    assert_eq!(
        fs::read(fixture.live_leaf_path()).expect("target installed"),
        NEW_PAYLOAD
    );

    // Drifted sibling bytes refuse pre-effect with a typed reason and zero
    // live-tree change.
    let drifted = Fixture::new();
    drifted.stage_release(NEW_PAYLOAD);
    drifted.seed_sibling_live(SIBLING_PAYLOAD);
    let mut altered = SIBLING_PAYLOAD.to_vec();
    altered[0] ^= 0xff;
    let sibling_path = drifted.sibling_leaf_path();
    fs::set_permissions(&sibling_path, fs::Permissions::from_mode(0o600)).expect("writable");
    fs::write(&sibling_path, &altered).expect("drift sibling");
    fs::set_permissions(&sibling_path, fs::Permissions::from_mode(0o400)).expect("seal sibling");
    let mut env = drifted.publish_env("enable", true, NEW_PAYLOAD, None);
    env.insert(
        "FS_CUSTODY_EXPECTED_LIVE",
        sibling_expected_live(SIBLING_PAYLOAD),
    );
    let drifted_request = drifted.request_from("publish", env).expect("drift request");
    assert_eq!(
        run(&drifted_request).expect_err("drifted sibling"),
        CustodyRefusal::LiveHashMismatch
    );
    assert!(!drifted.live_leaf_path().exists());
    assert_eq!(fs::read(&sibling_path).expect("sibling intact"), altered);
    drifted.assert_clean_live_tree();
    let journal = fs::read_to_string(drifted.journal_path()).expect("journal");
    assert!(journal.contains("\"phase\":\"PUBLISH_INTENT\""));

    // An unexpected managed-looking sibling name refuses pre-effect with a
    // typed reason and zero live-tree change.
    let unexpected = Fixture::new();
    unexpected.stage_release(NEW_PAYLOAD);
    unexpected.seed_sibling_live(SIBLING_PAYLOAD);
    let request = unexpected.publish_request("enable", true, NEW_PAYLOAD, None);
    assert_eq!(
        run(&request).expect_err("unexpected managed name"),
        CustodyRefusal::LiveLeafUnexpected
    );
    assert!(!unexpected.live_leaf_path().exists());
    assert_eq!(
        fs::read(unexpected.sibling_leaf_path()).expect("sibling intact"),
        SIBLING_PAYLOAD
    );
    unexpected.assert_clean_live_tree();

    // A missing expected sibling leaf refuses pre-effect before any change.
    let missing = Fixture::new();
    missing.stage_release(NEW_PAYLOAD);
    let mut env = missing.publish_env("enable", true, NEW_PAYLOAD, None);
    env.insert(
        "FS_CUSTODY_EXPECTED_LIVE",
        sibling_expected_live(SIBLING_PAYLOAD),
    );
    let missing_request = missing
        .request_from("publish", env)
        .expect("missing request");
    assert_eq!(
        run(&missing_request).expect_err("missing expected sibling"),
        CustodyRefusal::LiveLeafMissing
    );
    assert!(!missing.live_leaf_path().exists());
    missing.assert_clean_live_tree();

    // A missing expected-live variable is an invalid request (never a silent
    // target-only check).
    let mut env = Fixture::new().publish_env("install", false, NEW_PAYLOAD, None);
    env.remove("FS_CUSTODY_EXPECTED_LIVE");
    assert!(Fixture::new().request_from("publish", env).is_err());
}

#[test]
fn publish_reverifies_store_bytes_without_inbox_fallback() {
    let fixture = Fixture::new();
    fixture.stage_release(NEW_PAYLOAD);
    // Removing the sealed store copy must refuse even though the inbox still
    // holds the bytes, and the live tree must stay untouched.
    fs::remove_file(fixture.store_leaf(&sha256_hex(NEW_PAYLOAD))).expect("remove store");
    let request = fixture.publish_request("enable", true, NEW_PAYLOAD, None);
    assert_eq!(
        run(&request).expect_err("missing store"),
        CustodyRefusal::StoreMissing
    );
    assert!(!fixture.live_leaf_path().exists());
    fixture.assert_clean_live_tree();
    let journal_text = fs::read_to_string(fixture.journal_path()).expect("journal text");
    assert!(journal_text.contains("\"phase\":\"PUBLISH_INTENT\""));

    // Tampered store bytes refuse by digest before any copy (fresh fixture so
    // the journal is still pre-intent).
    let second = Fixture::new();
    second.stage_release(NEW_PAYLOAD);
    let leaf = second.store_leaf(&sha256_hex(NEW_PAYLOAD));
    let mut altered = NEW_PAYLOAD.to_vec();
    altered[0] ^= 0xff;
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o600)).expect("writable");
    fs::write(&leaf, &altered).expect("tamper");
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o400)).expect("seal");
    let request = second.publish_request("enable", true, NEW_PAYLOAD, None);
    assert_eq!(
        run(&request).expect_err("store digest mismatch"),
        CustodyRefusal::StoreHashMismatch
    );
    assert!(!second.live_leaf_path().exists());
}

#[test]
fn publish_refuses_not_stopped_state_and_terminal_journal() {
    let fixture = Fixture::new();
    fixture.stage_release(NEW_PAYLOAD);

    // The trusted target state must be exactly "stopped".
    let mut env = fixture.publish_env("enable", true, NEW_PAYLOAD, None);
    env.insert("FS_CUSTODY_TARGET_STATE", "running".to_string());
    assert!(fixture.request_from("publish", env).is_err());

    // Wrong action/state combinations are invalid requests.
    let mut env = fixture.publish_env("install", true, NEW_PAYLOAD, None);
    env.insert("FS_CUSTODY_TARGET_STATE", "stopped".to_string());
    let bad = fixture.request_from("publish", env).expect("request");
    assert_eq!(
        run(&bad).expect_err("install must be disabled"),
        CustodyRefusal::InvalidRequest
    );

    let enable = fixture.publish_request("enable", true, NEW_PAYLOAD, None);
    run(&enable).expect("publish enable");
    // A second publish against the same operation refuses once the journal is
    // terminal: no replay, no second exchange.
    assert_eq!(
        run(&enable).expect_err("terminal journal"),
        CustodyRefusal::JournalPhaseRegression
    );
    assert_eq!(
        refusal_json(CustodyRefusal::JournalPhaseRegression),
        "{\"version\":1,\"status\":\"REFUSED\",\"reason\":\"JOURNAL_PHASE_REGRESSION\"}"
    );
    fixture.assert_clean_live_tree();
}

#[test]
fn publish_refuses_wrong_live_root_and_cross_mount_lookup() {
    // A live root whose device/inode is not the attested loader bind refuses.
    let fixture = Fixture::new();
    fixture.stage_release(NEW_PAYLOAD);
    let other = fixture.root.join("other-live");
    fs::create_dir(&other).expect("other live");
    fs::set_permissions(&other, fs::Permissions::from_mode(0o755)).expect("other live mode");
    let mut env = fixture.publish_env("enable", true, NEW_PAYLOAD, None);
    env.insert("FS_CUSTODY_LIVE_ROOT", other.display().to_string());
    let request = fixture.request_from("publish", env).expect("request");
    assert_eq!(
        run(&request).expect_err("root mismatch"),
        CustodyRefusal::LiveRootMismatch
    );
    assert!(!fixture.live_leaf_path().exists());

    // The same run_confined lookup used by every publish lookup refuses a
    // cross-mount path (XDEV) and any traversal.
    use minepanel_fs_helper::custody::open_confined;
    use minepanel_fs_helper::paths::PathError;
    use std::os::fd::AsFd;
    let root = fs::File::open("/").expect("root");
    let crossed = open_confined(root.as_fd(), "proc/self/status", libc::O_RDONLY, 0);
    assert!(matches!(
        crossed,
        Err(PathError::Io(_)) | Err(PathError::Unsupported)
    ));
    let traversal = open_confined(root.as_fd(), "etc/../../etc/passwd", libc::O_RDONLY, 0);
    assert_eq!(traversal.err(), Some(PathError::DotComponent));
}

/// Install A (disabled) -> enable A -> update to B (enabled) -> rollback to A.
/// The rollback re-intakes a digest the content-addressed store already holds:
/// intake verifies the existing sealed leaf (`store: "verified"`) without
/// rewriting it and the rollback publish restores A from that sealed copy.
#[test]
fn publish_install_update_rollback_reuses_the_verified_store_leaf() {
    const OP_INSTALL: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const OP_ENABLE: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const OP_UPDATE: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const OP_ROLLBACK: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const RELEASE_OLD: &str = "12121212-1212-4212-8212-121212121212";
    const RELEASE_NEW: &str = "34343434-3434-4434-8434-343434343434";
    let fixture = Fixture::new();

    // 1) install A disabled: intake creates the sealed leaf, no live entry.
    fixture.stage_release_for(OP_INSTALL, RELEASE_OLD, OLD_PAYLOAD);
    let install =
        fixture.publish_request_for(OP_INSTALL, RELEASE_OLD, "install", false, OLD_PAYLOAD, None);
    let installed = run(&install).expect("install");
    assert_eq!(installed.entries, Some(0));
    assert!(!fixture.live_leaf_path().exists());
    let old_store_leaf = fixture.store_leaf(&sha256_hex(OLD_PAYLOAD));
    let old_meta_before = fs::symlink_metadata(&old_store_leaf).expect("old store metadata");

    // 2) enable A: journal only (no intake), one live entry.
    let enable_stage = fixture.custody_request_for(
        OP_ENABLE,
        RELEASE_OLD,
        "journal",
        &sha256_hex(OLD_PAYLOAD),
        OLD_PAYLOAD.len() as u64,
        "STAGED",
    );
    run(&enable_stage).expect("enable stage journal");
    fixture.journal_intent_for(OP_ENABLE, RELEASE_OLD, OLD_PAYLOAD);
    let enable =
        fixture.publish_request_for(OP_ENABLE, RELEASE_OLD, "enable", true, OLD_PAYLOAD, None);
    let enabled = run(&enable).expect("enable");
    assert_eq!(enabled.entries, Some(1));
    assert_eq!(
        fs::read(fixture.live_leaf_path()).expect("live A"),
        OLD_PAYLOAD
    );

    // 3) update to B: intake creates the second sealed leaf, exchange swaps the
    //    live entry, both digests remain in the store.
    fixture.stage_release_for(OP_UPDATE, RELEASE_NEW, NEW_PAYLOAD);
    let update = fixture.publish_request_for(
        OP_UPDATE,
        RELEASE_NEW,
        "update",
        true,
        NEW_PAYLOAD,
        Some(OLD_PAYLOAD),
    );
    let updated = run(&update).expect("update");
    assert_eq!(updated.entries, Some(1));
    assert_eq!(
        fs::read(fixture.live_leaf_path()).expect("live B"),
        NEW_PAYLOAD
    );
    assert!(old_store_leaf.exists());
    assert!(fixture.store_leaf(&sha256_hex(NEW_PAYLOAD)).exists());

    // 4) rollback to A: the re-intake of the already stored digest verifies the
    //    existing leaf instead of refusing STORE_EXISTS, and never rewrites it.
    fixture.write_inbox(RELEASE_OLD, OLD_PAYLOAD);
    let rollback_intake = fixture.custody_request_for(
        OP_ROLLBACK,
        RELEASE_OLD,
        "intake",
        &sha256_hex(OLD_PAYLOAD),
        OLD_PAYLOAD.len() as u64,
        "STAGED",
    );
    let reintaken = run(&rollback_intake).expect("rollback intake");
    assert_eq!(reintaken.store, "verified");
    assert_eq!(reintaken.phase.as_deref(), Some("STAGED"));
    let old_meta_after = fs::symlink_metadata(&old_store_leaf).expect("old store metadata");
    assert_eq!(old_meta_after.ino(), old_meta_before.ino());
    assert_eq!(old_meta_after.dev(), old_meta_before.dev());
    assert_eq!(
        fs::read(&old_store_leaf).expect("sealed A intact"),
        OLD_PAYLOAD
    );
    assert_eq!(mode_of(&old_store_leaf), 0o400);
    fixture.journal_intent_for(OP_ROLLBACK, RELEASE_OLD, OLD_PAYLOAD);
    let rollback = fixture.publish_request_for(
        OP_ROLLBACK,
        RELEASE_OLD,
        "rollback",
        true,
        OLD_PAYLOAD,
        Some(NEW_PAYLOAD),
    );
    let rolled_back = run(&rollback).expect("rollback");
    assert_eq!(rolled_back.entries, Some(1));
    assert_eq!(
        fs::read(fixture.live_leaf_path()).expect("live A"),
        OLD_PAYLOAD
    );
    assert_eq!(mode_of(&fixture.live_leaf_path()), 0o400);
    fixture.assert_clean_live_tree();
    let rollback_journal =
        fs::read_to_string(fixture.journal_path_for(OP_ROLLBACK)).expect("rollback journal");
    assert!(rollback_journal.contains("\"phase\":\"SUCCEEDED\""));
}

/// A publish refused pre-effect after a successful intake leaves the sealed
/// store leaf in place; the retry with a new operation verifies that leaf and
/// publishes without rewriting it.
#[test]
fn publish_retry_after_failed_publish_reuses_the_verified_store_leaf() {
    const OP_FAILED: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const OP_RETRY: &str = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    let fixture = Fixture::new();
    let store_leaf = fixture.store_leaf(&sha256_hex(NEW_PAYLOAD));

    // First attempt: intake succeeds, then publish refuses (foreign live entry).
    fixture.stage_release_for(OP_FAILED, RELEASE_ID, NEW_PAYLOAD);
    let foreign = fixture.live.join("foreign.jar");
    fs::write(&foreign, b"foreign").expect("foreign live entry");
    let failed =
        fixture.publish_request_for(OP_FAILED, RELEASE_ID, "install", false, NEW_PAYLOAD, None);
    assert_eq!(
        run(&failed).expect_err("foreign live entry"),
        CustodyRefusal::LiveLeafUnexpected
    );
    assert!(!fixture.live_leaf_path().exists());
    assert_eq!(fs::read(&store_leaf).expect("store leaf"), NEW_PAYLOAD);
    let meta_before = fs::symlink_metadata(&store_leaf).expect("store metadata before");
    fs::remove_file(&foreign).expect("remove foreign");

    // Retry with a new operation: intake reports the verified leaf and the
    // publish completes the install.
    fixture.write_inbox(RELEASE_ID, NEW_PAYLOAD);
    let retry_intake = fixture.custody_request_for(
        OP_RETRY,
        RELEASE_ID,
        "intake",
        &sha256_hex(NEW_PAYLOAD),
        NEW_PAYLOAD.len() as u64,
        "STAGED",
    );
    let reintaken = run(&retry_intake).expect("retry intake");
    assert_eq!(reintaken.store, "verified");
    let meta_after = fs::symlink_metadata(&store_leaf).expect("store metadata after");
    assert_eq!(meta_after.ino(), meta_before.ino());
    assert_eq!(meta_after.dev(), meta_before.dev());
    assert_eq!(
        fs::read(&store_leaf).expect("store leaf intact"),
        NEW_PAYLOAD
    );
    fixture.journal_intent_for(OP_RETRY, RELEASE_ID, NEW_PAYLOAD);
    let retry =
        fixture.publish_request_for(OP_RETRY, RELEASE_ID, "install", false, NEW_PAYLOAD, None);
    let published = run(&retry).expect("retry publish");
    assert_eq!(published.entries, Some(0));
    assert!(!fixture.live_leaf_path().exists());
    fixture.assert_clean_live_tree();
}

#[test]
fn publish_requires_a_matching_durable_publish_intent_journal() {
    // No journal at all: refused before any live-root inspection or mutation.
    let missing = Fixture::new();
    missing.write_inbox(RELEASE_ID, NEW_PAYLOAD);
    let intake = missing.custody_request_for(
        OPERATION_ID,
        RELEASE_ID,
        "intake",
        &sha256_hex(NEW_PAYLOAD),
        NEW_PAYLOAD.len() as u64,
        "STAGED",
    );
    run(&intake).expect("intake");
    let enable = missing.publish_request("enable", true, NEW_PAYLOAD, None);
    assert_eq!(
        run(&enable).expect_err("missing journal intent"),
        CustodyRefusal::JournalIntentRequired
    );
    assert!(!missing.live_leaf_path().exists());
    missing.assert_clean_live_tree();

    // STAGED journal (pre-intent phase): also refused before any mutation.
    let staged = Fixture::new();
    staged.write_inbox(RELEASE_ID, NEW_PAYLOAD);
    let intake = staged.custody_request_for(
        OPERATION_ID,
        RELEASE_ID,
        "intake",
        &sha256_hex(NEW_PAYLOAD),
        NEW_PAYLOAD.len() as u64,
        "STAGED",
    );
    run(&intake).expect("intake");
    let enable = staged.publish_request("enable", true, NEW_PAYLOAD, None);
    assert_eq!(
        run(&enable).expect_err("pre-intent journal"),
        CustodyRefusal::JournalIntentRequired
    );
    assert!(!staged.live_leaf_path().exists());
    staged.assert_clean_live_tree();
}
