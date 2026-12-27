use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;

use minepanel_fs_helper::custody::{
    open_confined, parse_request, receipt_ok_json, refusal_json, render_request_journal, run,
    validate_journal_text, CustodyRefusal, CustodyVerb,
};
use minepanel_fs_helper::paths::PathError;

#[allow(dead_code)]
mod support;
use support::{
    mode_of, sha256_hex, Fixture, ENROLLMENT_ID, OPERATION_ID, PACKAGE_ID, PAYLOAD, RELEASE_ID,
    SERVER_ID,
};

#[test]
fn intake_publishes_sealed_store_and_journal_with_private_dirs() {
    let fixture = Fixture::new();
    fixture.write_inbox(RELEASE_ID, PAYLOAD);
    let request = fixture.intake_request();
    let outcome = run(&request).expect("intake outcome");
    assert_eq!(outcome.verb, CustodyVerb::Intake);
    assert_eq!(outcome.store, "created");
    assert_eq!(outcome.journal, Some("written"));
    assert_eq!(outcome.phase.as_deref(), Some("STAGED"));
    assert_eq!(outcome.sha256, sha256_hex(PAYLOAD));
    assert_eq!(outcome.bytes, PAYLOAD.len() as u64);

    let leaf = fixture.store_leaf(&sha256_hex(PAYLOAD));
    assert_eq!(fs::read(&leaf).expect("store leaf"), PAYLOAD);
    assert_eq!(mode_of(&leaf), 0o400);
    let leaf_meta = fs::symlink_metadata(&leaf).expect("leaf metadata");
    use std::os::unix::fs::MetadataExt;
    assert_eq!(outcome.inode, leaf_meta.ino().to_string());
    assert_eq!(outcome.device, leaf_meta.dev().to_string());
    assert_eq!(leaf_meta.nlink(), 1);

    for dir in [
        fixture.state.join(SERVER_ID),
        fixture.state.join(SERVER_ID).join("packages"),
        fixture
            .state
            .join(SERVER_ID)
            .join("packages")
            .join(PACKAGE_ID),
        fixture.state.join(SERVER_ID).join("ops"),
        fixture.state.join(SERVER_ID).join("ops").join(OPERATION_ID),
        fixture.state.join(SERVER_ID).join(".minepanel-tmp"),
        fixture
            .state
            .join(SERVER_ID)
            .join(".minepanel-tmp")
            .join(OPERATION_ID),
    ] {
        assert_eq!(mode_of(&dir), 0o700, "dir {}", dir.display());
    }
    assert!(!fixture.tmp_jar().exists(), "staging jar must be moved");

    let journal = fixture.journal_path();
    assert_eq!(mode_of(&journal), 0o600);
    let journal_text = fs::read_to_string(&journal).expect("journal text");
    validate_journal_text(&journal_text).expect("journal validates");
    assert_eq!(journal_text, render_request_journal(&request));
    assert!(journal_text.contains("\"phase\":\"STAGED\""));
    assert!(journal_text.contains("\"actual\":null"));

    let receipt = receipt_ok_json(&request, &outcome).expect("receipt");
    assert!(receipt.len() <= 1024);
    assert!(receipt.contains("\"status\":\"OK\""));
    assert!(receipt.contains("\"store\":\"created\""));
    assert!(receipt.contains("\"journal\":\"written\""));
    assert!(!receipt.contains(&fixture.root.display().to_string()));

    // A verified-identical second intake never rewrites the sealed slot: the
    // staged copy is dropped and the receipt reports the verified leaf.
    let leaf_before = fs::read(&leaf).expect("store leaf intact");
    let meta_before = fs::symlink_metadata(&leaf).expect("leaf metadata before");
    let repeat = run(&request).expect("verified repeat intake");
    assert_eq!(repeat.store, "verified");
    assert_eq!(repeat.journal, Some("verified"));
    assert_eq!(repeat.phase.as_deref(), Some("STAGED"));
    assert_eq!(repeat.inode, leaf_meta.ino().to_string());
    assert_eq!(repeat.device, leaf_meta.dev().to_string());
    assert_eq!(fs::read(&leaf).expect("store leaf intact"), leaf_before);
    let meta_after = fs::symlink_metadata(&leaf).expect("leaf metadata after");
    assert_eq!(meta_after.ino(), meta_before.ino());
    assert_eq!(meta_after.dev(), meta_before.dev());
    assert_eq!(mode_of(&leaf), 0o400);
    assert!(!fixture.tmp_jar().exists());
    let repeat_receipt = receipt_ok_json(&request, &repeat).expect("repeat receipt");
    assert!(repeat_receipt.contains("\"store\":\"verified\""));
}

#[test]
fn verify_reuses_sealed_copy_and_refuses_missing_tampered_or_unsafe() {
    let fixture = Fixture::new();
    fixture.write_inbox(RELEASE_ID, PAYLOAD);
    let intake = fixture.intake_request();
    run(&intake).expect("intake outcome");
    let sha = sha256_hex(PAYLOAD);
    let leaf = fixture.store_leaf(&sha);
    let verify = fixture.request("verify", &sha, PAYLOAD.len() as u64, "STAGED");
    let outcome = run(&verify).expect("verify outcome");
    assert_eq!(outcome.verb, CustodyVerb::Verify);
    assert_eq!(outcome.store, "verified");
    assert_eq!(outcome.journal, None);
    assert_eq!(outcome.phase, None);

    // Inbox removal does not affect reuse of the sealed off-tree copy.
    fs::remove_file(fixture.inbox.join(format!("{RELEASE_ID}.jar"))).expect("remove inbox");
    run(&verify).expect("verify without inbox");

    // Tampered bytes with the same length and mode refuse by digest.
    let mut altered = PAYLOAD.to_vec();
    altered[0] ^= 0xff;
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o600)).expect("writable");
    fs::write(&leaf, &altered).expect("tamper");
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o400)).expect("seal");
    assert_eq!(
        run(&verify).expect_err("digest mismatch"),
        CustodyRefusal::StoreHashMismatch
    );

    // Wrong mode refuses even with the right bytes.
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o600)).expect("writable");
    fs::write(&leaf, PAYLOAD).expect("restore");
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o600)).expect("unsealed");
    assert_eq!(
        run(&verify).expect_err("mode mismatch"),
        CustodyRefusal::StoreUnsafe
    );

    // Size drift refuses.
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o400)).expect("seal");
    let truncated = &PAYLOAD[..PAYLOAD.len() - 1];
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o600)).expect("writable");
    fs::write(&leaf, truncated).expect("truncate");
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o400)).expect("seal");
    assert_eq!(
        run(&verify).expect_err("size mismatch"),
        CustodyRefusal::StoreSizeMismatch
    );

    // Missing store leaf refuses with no fallback to the inbox.
    fixture.write_inbox(RELEASE_ID, PAYLOAD);
    let journal_before = fs::read_to_string(fixture.journal_path()).expect("journal before");
    fs::remove_file(&leaf).expect("remove leaf");
    assert_eq!(
        run(&verify).expect_err("missing store"),
        CustodyRefusal::StoreMissing
    );
    assert_eq!(
        fs::read_to_string(fixture.journal_path()).expect("journal after"),
        journal_before
    );
}

#[test]
fn intake_refuses_digest_length_mismatch_and_existing_stage_slot() {
    let fixture = Fixture::new();
    fixture.write_inbox(RELEASE_ID, PAYLOAD);

    let wrong_sha = fixture.request("intake", &"0".repeat(64), PAYLOAD.len() as u64, "STAGED");
    assert_eq!(
        run(&wrong_sha).expect_err("digest mismatch"),
        CustodyRefusal::InboxHashMismatch
    );
    assert!(!fixture.store_leaf(&sha256_hex(PAYLOAD)).exists());
    assert!(!fixture.journal_path().exists());
    assert!(!fixture.tmp_jar().exists());

    let short = fixture.request("intake", &sha256_hex(PAYLOAD), 4, "STAGED");
    assert_eq!(
        run(&short).expect_err("declared length smaller"),
        CustodyRefusal::InboxSizeMismatch
    );
    let long = fixture.request("intake", &sha256_hex(PAYLOAD), 4096, "STAGED");
    assert_eq!(
        run(&long).expect_err("declared length larger"),
        CustodyRefusal::InboxSizeMismatch
    );
    assert!(!fixture.store_leaf(&sha256_hex(PAYLOAD)).exists());
    assert!(!fixture.journal_path().exists());

    // A leftover private staging slot is never overwritten.
    let tmp_dir = fixture
        .state
        .join(SERVER_ID)
        .join(".minepanel-tmp")
        .join(OPERATION_ID);
    fs::create_dir_all(tmp_dir.join("..")).expect("tmp parent");
    fs::create_dir_all(fixture.state.join(SERVER_ID)).expect("server dir");
    fs::set_permissions(
        fixture.state.join(SERVER_ID),
        fs::Permissions::from_mode(0o700),
    )
    .expect("server dir mode");
    fs::set_permissions(
        fixture.state.join(SERVER_ID).join(".minepanel-tmp"),
        fs::Permissions::from_mode(0o700),
    )
    .expect("tmp parent mode");
    fs::create_dir_all(&tmp_dir).expect("tmp dir");
    fs::set_permissions(&tmp_dir, fs::Permissions::from_mode(0o700)).expect("tmp dir mode");
    fs::write(fixture.tmp_jar(), b"partial").expect("partial stage");
    fs::set_permissions(fixture.tmp_jar(), fs::Permissions::from_mode(0o600))
        .expect("partial mode");
    let request = fixture.intake_request();
    assert_eq!(
        run(&request).expect_err("existing stage slot"),
        CustodyRefusal::StageExists
    );
    assert_eq!(
        fs::read(fixture.tmp_jar()).expect("partial intact"),
        b"partial"
    );
    assert!(!fixture.store_leaf(&sha256_hex(PAYLOAD)).exists());
}

#[test]
fn intake_refuses_symlinks_and_foreign_modes() {
    let fixture = Fixture::new();
    let outside = fixture.root.join("outside");
    fs::create_dir_all(&outside).expect("outside dir");
    let outside_jar = outside.join("real.jar");
    fs::write(&outside_jar, PAYLOAD).expect("outside jar");
    fs::set_permissions(&outside_jar, fs::Permissions::from_mode(0o440)).expect("outside mode");

    let leaf = fixture.inbox.join(format!("{RELEASE_ID}.jar"));
    symlink(&outside_jar, &leaf).expect("symlink leaf");
    let request = fixture.intake_request();
    assert_eq!(
        run(&request).expect_err("symlink inbox leaf"),
        CustodyRefusal::InboxUnsafe
    );
    fs::remove_file(&leaf).expect("remove symlink");

    // Group-writable inbox file refuses.
    fixture.write_inbox(RELEASE_ID, PAYLOAD);
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o660)).expect("group writable");
    assert_eq!(
        run(&request).expect_err("group writable inbox"),
        CustodyRefusal::InboxUnsafe
    );
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o440)).expect("restore inbox mode");

    // Symlinked server directory refuses.
    symlink(&outside, fixture.state.join(SERVER_ID)).expect("symlink server dir");
    assert_eq!(
        run(&request).expect_err("symlink server dir"),
        CustodyRefusal::StateDirUnsafe
    );
    fs::remove_file(fixture.state.join(SERVER_ID)).expect("remove server symlink");

    // Symlinked packages directory refuses.
    let server_dir = fixture.state.join(SERVER_ID);
    fs::create_dir(&server_dir).expect("server dir");
    fs::set_permissions(&server_dir, fs::Permissions::from_mode(0o700)).expect("server mode");
    symlink(&outside, server_dir.join("packages")).expect("symlink packages");
    assert_eq!(
        run(&request).expect_err("symlink packages dir"),
        CustodyRefusal::StateDirUnsafe
    );
    fs::remove_file(server_dir.join("packages")).expect("remove packages symlink");

    // A non-private existing directory refuses.
    fs::create_dir(server_dir.join("packages")).expect("packages dir");
    fs::set_permissions(
        server_dir.join("packages"),
        fs::Permissions::from_mode(0o755),
    )
    .expect("packages mode");
    assert_eq!(
        run(&request).expect_err("non-private packages dir"),
        CustodyRefusal::StateDirUnsafe
    );
    assert!(!fixture.store_leaf(&sha256_hex(PAYLOAD)).exists());
    assert!(!fixture.journal_path().exists());
}

#[test]
fn intake_refuses_inbox_churn_and_leaves_no_partial_slot() {
    let fixture = Fixture::new();
    let large = vec![0x5au8; 4 * 1024 * 1024];
    fixture.write_inbox(RELEASE_ID, &large);
    // Make the inbox owner-writable so the concurrent writer can append.
    let leaf = fixture.inbox.join(format!("{RELEASE_ID}.jar"));
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o600)).expect("writable inbox");

    let stop = Arc::new(AtomicBool::new(false));
    let writer_flag = Arc::clone(&stop);
    let writer_path = leaf.clone();
    let writer = thread::spawn(move || {
        while !writer_flag.load(Ordering::Relaxed) {
            use std::io::Write;
            if let Ok(mut file) = fs::OpenOptions::new().append(true).open(&writer_path) {
                let _ = file.write_all(&[0u8; 4096]);
            }
            thread::yield_now();
        }
    });
    let request = fixture.request("intake", &sha256_hex(&large), large.len() as u64, "STAGED");
    let outcome = run(&request);
    stop.store(true, Ordering::Relaxed);
    writer.join().expect("writer join");
    let refusal = outcome.expect_err("churned inbox must refuse");
    assert!(
        matches!(
            refusal,
            CustodyRefusal::InboxChanged
                | CustodyRefusal::InboxSizeMismatch
                | CustodyRefusal::InboxHashMismatch
        ),
        "unexpected refusal: {refusal:?}"
    );
    assert!(!fixture.store_leaf(&sha256_hex(&large)).exists());
    assert!(!fixture.journal_path().exists());
    assert!(!fixture.tmp_jar().exists());
}

#[test]
fn journal_refuses_regression_malformed_oversize_seal_and_identity() {
    let fixture = Fixture::new();
    fixture.write_inbox(RELEASE_ID, PAYLOAD);
    let sha = sha256_hex(PAYLOAD);
    run(&fixture.intake_request()).expect("intake outcome");
    let journal = fixture.journal_path();

    let advance = fixture.request("journal", &sha, PAYLOAD.len() as u64, "PUBLISH_INTENT");
    let outcome = run(&advance).expect("journal advance");
    assert_eq!(outcome.journal, Some("written"));
    assert_eq!(outcome.phase.as_deref(), Some("PUBLISH_INTENT"));
    let text = fs::read_to_string(&journal).expect("journal text");
    assert!(text.contains("\"phase\":\"PUBLISH_INTENT\""));

    // Idempotent same-phase write reports verified without rewriting.
    let repeat = run(&advance).expect("journal repeat");
    assert_eq!(repeat.journal, Some("verified"));
    assert_eq!(fs::read_to_string(&journal).expect("journal text"), text);

    let regress = fixture.request("journal", &sha, PAYLOAD.len() as u64, "STAGED");
    assert_eq!(
        run(&regress).expect_err("phase regression"),
        CustodyRefusal::JournalPhaseRegression
    );
    let earlier = fixture.request("journal", &sha, PAYLOAD.len() as u64, "ADMITTED");
    assert_eq!(
        run(&earlier).expect_err("phase regression to admitted"),
        CustodyRefusal::JournalPhaseRegression
    );
    let mut different_orientation =
        fixture.request("journal", &sha, PAYLOAD.len() as u64, "PUBLISH_INTENT");
    different_orientation.expected = Some(minepanel_fs_helper::custody::CustodyFingerprint {
        leaf: format!("mp-{PACKAGE_ID}.jar"),
        inode: "77".to_string(),
        device: "78".to_string(),
        bytes: PAYLOAD.len() as u64,
        sha256: sha.clone(),
    });
    assert_eq!(
        run(&different_orientation).expect_err("same phase different orientation"),
        CustodyRefusal::JournalPhaseRegression
    );

    // Terminal phases cannot be superseded.
    let success = fixture.request("journal", &sha, PAYLOAD.len() as u64, "SUCCEEDED");
    run(&success).expect("terminal phase");
    let failed = fixture.request("journal", &sha, PAYLOAD.len() as u64, "FAILED");
    assert_eq!(
        run(&failed).expect_err("terminal regression"),
        CustodyRefusal::JournalPhaseRegression
    );

    // Bad seal refuses.
    let running = fixture.request("journal", &sha, PAYLOAD.len() as u64, "RUNNING");
    let valid_text = render_request_journal(&running);
    let mut tampered = valid_text.clone();
    let seal_start = tampered.rfind("\"seal\":\"").expect("seal field") + 8;
    tampered.replace_range(seal_start..seal_start + 1, "0");
    fs::set_permissions(&journal, fs::Permissions::from_mode(0o600)).expect("writable");
    fs::write(&journal, &tampered).expect("tampered journal");
    assert_eq!(
        run(&running).expect_err("seal mismatch"),
        CustodyRefusal::JournalSeal
    );

    // Malformed JSON refuses.
    fs::write(&journal, b"not-json").expect("malformed journal");
    assert_eq!(
        run(&running).expect_err("malformed"),
        CustodyRefusal::JournalMalformed
    );

    // Non-canonical JSON (whitespace) refuses.
    let canoned = format!("{}\n", valid_text);
    fs::write(&journal, canoned.as_bytes()).expect("non-canonical journal");
    assert_eq!(
        run(&running).expect_err("non-canonical"),
        CustodyRefusal::JournalMalformed
    );

    // Oversize journal refuses.
    fs::write(&journal, vec![b'a'; 4097]).expect("oversize journal");
    assert_eq!(
        run(&running).expect_err("oversize"),
        CustodyRefusal::JournalTooLarge
    );

    // Wrong mode refuses.
    fs::write(&journal, valid_text.as_bytes()).expect("valid journal");
    fs::set_permissions(&journal, fs::Permissions::from_mode(0o644)).expect("loose mode");
    assert_eq!(
        run(&running).expect_err("loose journal mode"),
        CustodyRefusal::JournalSchema
    );
    fs::set_permissions(&journal, fs::Permissions::from_mode(0o600)).expect("restore mode");

    // Another operation's valid journal at this path refuses by identity.
    let mut foreign_request = running.clone();
    foreign_request.operation_id = "66666666-6666-4666-8666-666666666666".to_string();
    let foreign = render_request_journal(&foreign_request);
    fs::write(&journal, foreign.as_bytes()).expect("foreign journal");
    assert_eq!(
        run(&running).expect_err("foreign journal"),
        CustodyRefusal::JournalIdentityMismatch
    );
}

#[test]
fn journal_fixture_matches_shared_contract() {
    let fixture = Fixture::new();
    let mut env: BTreeMap<&str, String> = BTreeMap::new();
    env.insert("FS_CUSTODY_POLICY", "extensions-custody-v1".to_string());
    env.insert("FS_CUSTODY_SERVER_ID", SERVER_ID.to_string());
    env.insert("FS_CUSTODY_ENROLLMENT_ID", ENROLLMENT_ID.to_string());
    env.insert("FS_CUSTODY_OPERATION_ID", OPERATION_ID.to_string());
    env.insert("FS_CUSTODY_PACKAGE_ID", PACKAGE_ID.to_string());
    env.insert("FS_CUSTODY_RELEASE_ID", RELEASE_ID.to_string());
    env.insert("FS_CUSTODY_SHA256", "b".repeat(64));
    env.insert("FS_CUSTODY_BYTES", "1024".to_string());
    env.insert("FS_CUSTODY_PHASE", "STAGED".to_string());
    env.insert("FS_CUSTODY_EXPECTED_LEAF", format!("mp-{PACKAGE_ID}.jar"));
    env.insert("FS_CUSTODY_EXPECTED_INODE", "12345".to_string());
    env.insert("FS_CUSTODY_EXPECTED_DEVICE", "2049".to_string());
    env.insert("FS_CUSTODY_EXPECTED_BYTES", "1024".to_string());
    env.insert("FS_CUSTODY_EXPECTED_SHA256", "b".repeat(64));
    env.insert("FS_CUSTODY_INBOX_ROOT", fixture.inbox.display().to_string());
    env.insert("FS_CUSTODY_STATE_ROOT", fixture.state.display().to_string());
    let request = parse_request("journal", &|name| env.get(name).cloned()).expect("request");
    assert_eq!(
        render_request_journal(&request),
        include_str!("fixtures/extensions-custody-journal-v1.json")
    );
    let fixture_text = include_str!("fixtures/extensions-custody-journal-v1.json");
    validate_journal_text(fixture_text).expect("fixture validates");
    assert!(
        receipt_ok_json(&request, &run(&request).expect("journal write"))
            .expect("receipt")
            .contains("\"phase\":\"STAGED\"")
    );
}

#[test]
fn rejects_invalid_requests_cross_mount_and_traversal() {
    let fixture = Fixture::new();
    let mut env: BTreeMap<&str, String> = BTreeMap::new();
    assert!(parse_request("intake", &|name| env.get(name).cloned()).is_err());
    let base = fixture.intake_request();
    env.insert("FS_CUSTODY_POLICY", base.policy.clone());
    env.insert("FS_CUSTODY_SERVER_ID", SERVER_ID.to_string());
    env.insert("FS_CUSTODY_ENROLLMENT_ID", ENROLLMENT_ID.to_string());
    env.insert("FS_CUSTODY_OPERATION_ID", OPERATION_ID.to_string());
    env.insert("FS_CUSTODY_PACKAGE_ID", PACKAGE_ID.to_string());
    env.insert("FS_CUSTODY_RELEASE_ID", RELEASE_ID.to_string());
    env.insert("FS_CUSTODY_SHA256", sha256_hex(PAYLOAD));
    env.insert("FS_CUSTODY_BYTES", PAYLOAD.len().to_string());
    env.insert("FS_CUSTODY_PHASE", "STAGED".to_string());
    env.insert("FS_CUSTODY_INBOX_ROOT", fixture.inbox.display().to_string());
    env.insert("FS_CUSTODY_STATE_ROOT", fixture.state.display().to_string());
    assert!(parse_request("intake", &|name| env.get(name).cloned()).is_ok());
    assert!(parse_request("bogus", &|name| env.get(name).cloned()).is_err());

    let mut case = env.clone();
    case.insert("FS_CUSTODY_POLICY", "other".to_string());
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());
    let mut case = env.clone();
    case.insert("FS_CUSTODY_SERVER_ID", "UP".to_string());
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());
    let mut case = env.clone();
    case.insert("FS_CUSTODY_SHA256", "zz".to_string());
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());
    let mut case = env.clone();
    case.insert("FS_CUSTODY_BYTES", "0".to_string());
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());
    let mut case = env.clone();
    case.insert("FS_CUSTODY_BYTES", (32 * 1024 * 1024u64 + 1).to_string());
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());
    let mut case = env.clone();
    case.insert("FS_CUSTODY_PHASE", "BOGUS".to_string());
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());
    let mut case = env.clone();
    case.insert("FS_CUSTODY_STATE_ROOT", "/var/../etc".to_string());
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());
    let mut case = env.clone();
    case.insert("FS_CUSTODY_STATE_ROOT", "relative/state".to_string());
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());
    let mut case = env.clone();
    case.insert("FS_CUSTODY_INBOX_ROOT", "/".to_string());
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());
    let mut case = env.clone();
    case.insert("FS_CUSTODY_INBOX_ROOT", "/inbox/".to_string());
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());
    let mut case = env.clone();
    case.insert("FS_CUSTODY_EXPECTED_LEAF", "not-a-leaf".to_string());
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());
    let mut case = env.clone();
    case.insert("FS_CUSTODY_EXPECTED_LEAF", format!("mp-{PACKAGE_ID}.jar"));
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());
    let mut case = env.clone();
    case.insert("FS_CUSTODY_EXPECTED_INODE", "1".to_string());
    assert!(parse_request("intake", &|name| case.get(name).cloned()).is_err());

    let mut invalid_deadline = base.clone();
    invalid_deadline.deadline_seconds = 0;
    assert_eq!(
        run(&invalid_deadline).expect_err("zero deadline"),
        CustodyRefusal::InvalidRequest
    );

    let root = fs::File::open("/").expect("root");
    use std::os::fd::AsFd;
    let crossed = open_confined(root.as_fd(), "proc/self/status", libc::O_RDONLY, 0);
    assert!(crossed.is_err(), "cross-mount lookup must refuse");
    assert!(matches!(
        crossed,
        Err(PathError::Io(_)) | Err(PathError::Unsupported)
    ));
    let absolute = open_confined(root.as_fd(), "/etc/passwd", libc::O_RDONLY, 0);
    assert_eq!(absolute.err(), Some(PathError::Absolute));
    let traversal = open_confined(root.as_fd(), "etc/../../etc/passwd", libc::O_RDONLY, 0);
    assert_eq!(traversal.err(), Some(PathError::DotComponent));
}

#[test]
fn intake_repeats_verified_only_for_an_identical_sealed_leaf() {
    let fixture = Fixture::new();
    fixture.write_inbox(RELEASE_ID, PAYLOAD);
    let sha = sha256_hex(PAYLOAD);
    let bytes = PAYLOAD.len() as u64;
    let first = fixture.request_with("intake", &sha, bytes, "STAGED", OPERATION_ID, RELEASE_ID);
    run(&first).expect("first intake");
    let leaf = fixture.store_leaf(&sha);

    // A later operation re-intakes the same digest (rollback / re-apply) and
    // verifies the existing sealed leaf without rewriting it.
    let retry_op = "66666666-6666-4666-8666-666666666666";
    let retry = fixture.request_with("intake", &sha, bytes, "STAGED", retry_op, RELEASE_ID);
    let verified = run(&retry).expect("verified repeat intake");
    assert_eq!(verified.store, "verified");
    assert_eq!(verified.journal, Some("written"));
    assert_eq!(verified.phase.as_deref(), Some("STAGED"));
    let retry_journal = fixture
        .state
        .join(SERVER_ID)
        .join("ops")
        .join(retry_op)
        .join("journal.json");
    assert!(fs::read_to_string(&retry_journal)
        .expect("retry journal")
        .contains("\"phase\":\"STAGED\""));
    assert!(!fixture.tmp_jar().exists());

    // Tampered bytes with the same length refuse STORE_EXISTS and stay intact.
    let mut altered = PAYLOAD.to_vec();
    altered[0] ^= 0xff;
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o600)).expect("writable");
    fs::write(&leaf, &altered).expect("tamper");
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o400)).expect("seal");
    let refused = run(&retry).expect_err("tampered leaf must refuse");
    assert_eq!(refused, CustodyRefusal::StoreExists);
    assert!(refusal_json(refused).contains("STORE_EXISTS"));
    assert_eq!(fs::read(&leaf).expect("tampered leaf intact"), altered);
    assert!(!fixture.tmp_jar().exists());

    // Exact bytes with an unsealed mode are still a foreign leaf.
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o600)).expect("writable");
    fs::write(&leaf, PAYLOAD).expect("restore");
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o600)).expect("unsealed");
    assert_eq!(
        run(&retry).expect_err("unsealed leaf"),
        CustodyRefusal::StoreExists
    );
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o400)).expect("seal");

    // A hardlinked store leaf (nlink 2) is not the sealed copy.
    let alias = fixture.root.join("store-alias.jar");
    fs::hard_link(&leaf, &alias).expect("hard link");
    assert_eq!(
        run(&retry).expect_err("hardlinked leaf"),
        CustodyRefusal::StoreExists
    );
    fs::remove_file(&alias).expect("remove alias");

    // Once the tree is clean the same digest verifies again; the journal of
    // the same operation/phase reports verified.
    let again = run(&retry).expect("verified repeat intake");
    assert_eq!(again.store, "verified");
    assert_eq!(again.journal, Some("verified"));
}
