use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;

use minepanel_fs_helper::manifest::{
    manifest_bytes, manifest_sha256, ManifestV1, EXCLUSION_POLICY, MANIFEST_VERSION,
};
use minepanel_fs_helper::verify::{
    pair_verify_receipt_ok_json, pair_verify_refusal_json, parse_pair_verify_request,
    run_pair_verify, PairVerifyRefusal, PairVerifyRequest, ARCHIVE_NAME, MANIFEST_NAME,
    VERIFY_POLICY,
};
use sha2::{Digest, Sha256};

const SERVER_ID: &str = "11111111-1111-4111-8111-111111111111";
const BACKUP_ID: &str = "22222222-2222-4222-8222-222222222222";
const ENROLLMENT_ID: &str = "44444444-4444-4444-8444-444444444444";
const OPERATION_ID: &str = "55555555-5555-4555-8555-555555555555";

fn hex(bytes: &[u8]) -> String {
    bytes
        .iter()
        .fold(String::with_capacity(64), |mut output, byte| {
            use std::fmt::Write as _;
            let _ = write!(output, "{byte:02x}");
            output
        })
}

fn manifest_for(archive: &[u8]) -> ManifestV1 {
    ManifestV1 {
        manifest_version: MANIFEST_VERSION,
        backup_id: BACKUP_ID.to_string(),
        server_id: SERVER_ID.to_string(),
        version: "1.21.1".to_string(),
        created_at: "2026-12-19T10:00:00Z".to_string(),
        format: "tar.gz".to_string(),
        archive_bytes: archive.len() as u64,
        source_bytes: 5,
        largest_file_bytes: 5,
        entries: 1,
        duration_ms: 1,
        sha256: hex(&Sha256::digest(archive)),
        exclusion_policy: EXCLUSION_POLICY.to_string(),
    }
}

struct Fixture {
    root: PathBuf,
    pair: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "fs-helper-pair-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        let pair = root.join("v1").join(SERVER_ID).join(BACKUP_ID);
        fs::create_dir_all(&pair).expect("pair dir");
        Self { root, pair }
    }

    fn write_pair(&self, manifest: &ManifestV1, archive: &[u8]) {
        fs::write(self.pair.join(ARCHIVE_NAME), archive).expect("archive");
        fs::write(
            self.pair.join(MANIFEST_NAME),
            manifest_bytes(manifest).expect("manifest bytes"),
        )
        .expect("manifest");
    }

    fn env(&self, manifest: &ManifestV1) -> BTreeMap<String, String> {
        let mut env = BTreeMap::new();
        env.insert("FS_VERIFY_POLICY".to_string(), VERIFY_POLICY.to_string());
        env.insert("FS_VERIFY_SERVER_ID".to_string(), SERVER_ID.to_string());
        env.insert("FS_VERIFY_BACKUP_ID".to_string(), BACKUP_ID.to_string());
        env.insert(
            "FS_VERIFY_ENROLLMENT_ID".to_string(),
            ENROLLMENT_ID.to_string(),
        );
        env.insert(
            "FS_VERIFY_OPERATION_ID".to_string(),
            OPERATION_ID.to_string(),
        );
        env.insert(
            "FS_VERIFY_MINECRAFT_VERSION".to_string(),
            manifest.version.clone(),
        );
        env.insert(
            "FS_VERIFY_ARCHIVE_BYTES".to_string(),
            manifest.archive_bytes.to_string(),
        );
        env.insert(
            "FS_VERIFY_SOURCE_BYTES".to_string(),
            manifest.source_bytes.to_string(),
        );
        env.insert(
            "FS_VERIFY_LARGEST_FILE_BYTES".to_string(),
            manifest.largest_file_bytes.to_string(),
        );
        env.insert(
            "FS_VERIFY_ENTRIES".to_string(),
            manifest.entries.to_string(),
        );
        env.insert(
            "FS_VERIFY_ARCHIVE_SHA256".to_string(),
            manifest.sha256.clone(),
        );
        env.insert(
            "FS_VERIFY_MANIFEST_SHA256".to_string(),
            manifest_sha256(manifest).expect("manifest sha"),
        );
        env.insert(
            "FS_VERIFY_PAIR_DIR".to_string(),
            self.pair.display().to_string(),
        );
        env.insert("FS_VERIFY_DEADLINE_SECONDS".to_string(), "30".to_string());
        env
    }

    fn request(&self, manifest: &ManifestV1) -> PairVerifyRequest {
        let env = self.env(manifest);
        parse_pair_verify_request(&|name| env.get(name).cloned()).expect("request")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn happy_path_and_typed_receipt_binding() {
    let fixture = Fixture::new();
    let archive = b"compressed-pair-archive-bytes";
    let manifest = manifest_for(archive);
    fixture.write_pair(&manifest, archive);
    let request = fixture.request(&manifest);
    let outcome = run_pair_verify(&request).expect("bounded verify");
    assert_eq!(outcome.archive_bytes, archive.len() as u64);
    assert_eq!(outcome.entries, 1);
    let receipt = pair_verify_receipt_ok_json(&request, &outcome).expect("receipt");
    let json: serde_json::Value = serde_json::from_str(&receipt).expect("receipt json");
    assert_eq!(json["version"], 1);
    assert_eq!(json["status"], "OK");
    assert_eq!(json["policy"], VERIFY_POLICY);
    assert_eq!(json["serverId"], SERVER_ID);
    assert_eq!(json["backupId"], BACKUP_ID);
    assert_eq!(json["enrollmentId"], ENROLLMENT_ID);
    assert_eq!(json["operationId"], OPERATION_ID);
    assert_eq!(json["archiveBytes"], archive.len());
    assert!(json["archiveDevice"]
        .as_str()
        .is_some_and(|v| !v.is_empty()));
    assert!(json["manifestInode"]
        .as_str()
        .is_some_and(|v| v.bytes().all(|b| b.is_ascii_digit())));
    assert!(!receipt.contains(&fixture.pair.display().to_string()));
    assert!(!receipt.contains(ARCHIVE_NAME));
    assert!(!receipt.contains(&manifest.sha256));

    // Default deadline and default pair dir parsing.
    let mut env = fixture.env(&manifest);
    env.remove("FS_VERIFY_DEADLINE_SECONDS");
    let parsed =
        parse_pair_verify_request(&|name| env.get(name).cloned()).expect("default deadline");
    assert_eq!(parsed.deadline_seconds, 120);
    let mut env = fixture.env(&manifest);
    env.remove("FS_VERIFY_PAIR_DIR");
    let parsed = parse_pair_verify_request(&|name| env.get(name).cloned()).expect("default dir");
    assert_eq!(parsed.pair_dir, PathBuf::from("/pair"));
}

#[test]
fn missing_wrong_binding_and_mismatch_refusals() {
    let fixture = Fixture::new();
    let archive = b"compressed-pair-archive-bytes";
    let manifest = manifest_for(archive);
    let request = fixture.request(&manifest);
    // Both files absent: bounded entry refuses missing.
    assert_eq!(
        run_pair_verify(&request),
        Err(PairVerifyRefusal::PairMissing)
    );
    fixture.write_pair(&manifest, archive);
    fs::remove_file(fixture.pair.join(MANIFEST_NAME)).expect("unlink manifest");
    assert_eq!(
        run_pair_verify(&request),
        Err(PairVerifyRefusal::PairMissing)
    );
    fs::write(
        fixture.pair.join(MANIFEST_NAME),
        manifest_bytes(&manifest).expect("manifest"),
    )
    .expect("manifest");
    // Truncated archive: size mismatch refusal.
    fs::write(fixture.pair.join(ARCHIVE_NAME), &archive[..3]).expect("truncate");
    assert!(matches!(
        run_pair_verify(&request),
        Err(PairVerifyRefusal::Rejected(reason)) if reason == "ARCHIVE_SIZE"
    ));
    fs::write(fixture.pair.join(ARCHIVE_NAME), archive).expect("restore archive");
    // Wrong evidence binding (serverId differs from the request).
    let mut env = fixture.env(&manifest);
    env.insert("FS_VERIFY_ARCHIVE_SHA256".to_string(), "0".repeat(64));
    let wrong_digest = parse_pair_verify_request(&|name| env.get(name).cloned()).expect("request");
    assert!(matches!(
        run_pair_verify(&wrong_digest),
        Err(PairVerifyRefusal::Rejected(reason)) if reason == "ARCHIVE_DIGEST"
    ));
    // Manifest IDs cross-check.
    let mut other = manifest_for(archive);
    other.backup_id = "99999999-9999-4999-8999-999999999999".to_string();
    fs::write(
        fixture.pair.join(MANIFEST_NAME),
        manifest_bytes(&other).expect("manifest"),
    )
    .expect("manifest");
    assert!(matches!(
        run_pair_verify(&request),
        Err(PairVerifyRefusal::Rejected(reason)) if reason == "MANIFEST_IDS"
    ));
    // Symlink refusal.
    fs::remove_file(fixture.pair.join(ARCHIVE_NAME)).expect("unlink");
    symlink("/etc/passwd", fixture.pair.join(ARCHIVE_NAME)).expect("symlink");
    assert!(run_pair_verify(&request).is_err());
    // Hardlink refusal.
    fs::remove_file(fixture.pair.join(ARCHIVE_NAME)).expect("unlink");
    fs::write(fixture.pair.join("source"), archive).expect("source");
    fs::hard_link(fixture.pair.join("source"), fixture.pair.join(ARCHIVE_NAME)).expect("hardlink");
    assert!(matches!(
        run_pair_verify(&request),
        Err(PairVerifyRefusal::Rejected(reason)) if reason == "PAIR_HARDLINK"
    ));
    // Refusal JSON shape carries only a bounded code.
    let refusal = pair_verify_refusal_json(&PairVerifyRefusal::PairChanged);
    assert_eq!(
        refusal,
        "{\"version\":1,\"status\":\"REFUSED\",\"reason\":\"PAIR_CHANGED\"}"
    );
    assert!(!refusal.contains(&fixture.pair.display().to_string()));
}

#[test]
fn oversize_and_invalid_request_env_refusals() {
    let fixture = Fixture::new();
    let archive = b"compressed-pair-archive-bytes";
    let manifest = manifest_for(archive);
    fixture.write_pair(&manifest, archive);
    let request = fixture.request(&manifest);

    // Oversize manifest (> 16 KiB) is a typed refusal.
    fs::write(fixture.pair.join(MANIFEST_NAME), vec![b'{'; 16 * 1024 + 1]).expect("oversize");
    assert!(matches!(
        run_pair_verify(&request),
        Err(PairVerifyRefusal::Rejected(reason)) if reason == "MANIFEST_OVERSIZE"
    ));
    fixture.write_pair(&manifest, archive);

    // Manifest counter cross-check against trusted row evidence.
    let mut wrong_counter = manifest.clone();
    wrong_counter.entries = 2;
    fs::write(
        fixture.pair.join(MANIFEST_NAME),
        manifest_bytes(&wrong_counter).expect("manifest"),
    )
    .expect("manifest");
    assert!(matches!(
        run_pair_verify(&request),
        Err(PairVerifyRefusal::Rejected(reason)) if reason == "MANIFEST_COUNTERS"
    ));

    // Invalid request env shapes never reach the filesystem.
    let base = fixture.env(&manifest);
    let rejects = |mutate: &dyn Fn(&mut BTreeMap<String, String>)| {
        let mut env = base.clone();
        mutate(&mut env);
        parse_pair_verify_request(&|name| env.get(name).cloned()).is_err()
    };
    assert!(rejects(&|env| {
        env.insert("FS_VERIFY_POLICY".to_string(), "other-v1".to_string());
    }));
    assert!(rejects(&|env| {
        env.insert("FS_VERIFY_SERVER_ID".to_string(), "not-a-uuid".to_string());
    }));
    assert!(rejects(&|env| {
        env.insert("FS_VERIFY_BACKUP_ID".to_string(), SERVER_ID.to_string());
    }));
    assert!(rejects(&|env| {
        env.insert("FS_VERIFY_OPERATION_ID".to_string(), "UPPER".to_string());
    }));
    assert!(rejects(&|env| {
        env.insert(
            "FS_VERIFY_MINECRAFT_VERSION".to_string(),
            "1.21.x".to_string(),
        );
    }));
    assert!(rejects(&|env| {
        env.insert("FS_VERIFY_ARCHIVE_BYTES".to_string(), "0".to_string());
    }));
    assert!(rejects(&|env| {
        env.insert(
            "FS_VERIFY_ARCHIVE_BYTES".to_string(),
            (10_000_000_001_u64).to_string(),
        );
    }));
    assert!(rejects(&|env| {
        env.insert("FS_VERIFY_ENTRIES".to_string(), "01".to_string());
    }));
    assert!(rejects(&|env| {
        env.insert("FS_VERIFY_ARCHIVE_SHA256".to_string(), "zz".repeat(32));
    }));
    assert!(rejects(&|env| {
        env.insert("FS_VERIFY_PAIR_DIR".to_string(), "/pair/..".to_string());
    }));
    assert!(rejects(&|env| {
        env.insert(
            "FS_VERIFY_PAIR_DIR".to_string(),
            "relative/pair".to_string(),
        );
    }));
    assert!(rejects(&|env| {
        env.insert("FS_VERIFY_DEADLINE_SECONDS".to_string(), "0".to_string());
    }));
    assert!(rejects(&|env| {
        env.insert("FS_VERIFY_DEADLINE_SECONDS".to_string(), "301".to_string());
    }));
    // Missing policy/key is an invalid request, not a default.
    assert!(rejects(&|env| {
        env.remove("FS_VERIFY_POLICY");
    }));
}
