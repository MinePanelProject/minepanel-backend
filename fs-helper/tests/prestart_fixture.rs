use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use minepanel_fs_helper::prestart::{
    parse_request, receipt_ok_json, refusal_json, run, PrestartRefusal, PrestartRequest,
};
use sha2::{Digest, Sha256};

const SERVER_ID: &str = "11111111-1111-4111-8111-111111111111";
const ENROLLMENT_ID: &str = "44444444-4444-4444-8444-444444444444";
const PACKAGE_A: &str = "33333333-3333-4333-8333-333333333333";
const PAYLOAD: &[u8] = b"minepanel-prestart-fixture-jar-bytes";

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

struct Fixture {
    root: PathBuf,
    loader: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("fs-helper-prestart-{}-{id}", std::process::id()));
        let loader = root.join("loader");
        fs::create_dir_all(&loader).expect("loader dir");
        fs::set_permissions(&root, fs::Permissions::from_mode(0o711)).expect("fixture mode");
        fs::set_permissions(&loader, fs::Permissions::from_mode(0o755)).expect("loader mode");
        Self { root, loader }
    }

    fn leaf(&self, package_id: &str) -> PathBuf {
        self.loader.join(format!("mp-{package_id}.jar"))
    }

    fn write_leaf(&self, package_id: &str, bytes: &[u8], mode: u32) {
        let path = self.leaf(package_id);
        fs::write(&path, bytes).expect("jar bytes");
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).expect("jar mode");
    }

    fn request(&self, expected: &[(&str, &[u8])]) -> PrestartRequest {
        let mut env: BTreeMap<String, String> = BTreeMap::new();
        env.insert(
            "FS_PRESTART_POLICY".to_string(),
            "extensions-prestart-v1".to_string(),
        );
        env.insert("FS_PRESTART_SERVER_ID".to_string(), SERVER_ID.to_string());
        env.insert(
            "FS_PRESTART_ENROLLMENT_ID".to_string(),
            ENROLLMENT_ID.to_string(),
        );
        env.insert(
            "FS_PRESTART_ROOT".to_string(),
            self.loader.display().to_string(),
        );
        env.insert(
            "FS_PRESTART_EXPECTED_COUNT".to_string(),
            expected.len().to_string(),
        );
        env.insert("FS_PRESTART_DEADLINE_SECONDS".to_string(), "20".to_string());
        for (index, (package_id, bytes)) in expected.iter().enumerate() {
            env.insert(
                format!("FS_PRESTART_EXPECTED_{index}_LEAF"),
                format!("mp-{package_id}.jar"),
            );
            env.insert(
                format!("FS_PRESTART_EXPECTED_{index}_SHA256"),
                hex(&Sha256::digest(bytes)),
            );
            env.insert(
                format!("FS_PRESTART_EXPECTED_{index}_BYTES"),
                bytes.len().to_string(),
            );
        }
        parse_request(&|name| env.get(name).cloned()).expect("prestart request")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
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

#[test]
fn happy_path_and_receipt_binding() {
    let fixture = Fixture::new();
    fixture.write_leaf(PACKAGE_A, PAYLOAD, 0o644);
    let request = fixture.request(&[(PACKAGE_A, PAYLOAD)]);
    let outcome = run(&request).expect("happy scan");
    assert_eq!(outcome.entries, 1);
    assert!(outcome
        .root_device
        .bytes()
        .all(|byte| byte.is_ascii_digit()));
    assert!(outcome.root_inode.bytes().all(|byte| byte.is_ascii_digit()));
    let line = receipt_ok_json(&request, &outcome).expect("receipt");
    assert!(line.contains("\"status\":\"OK\""));
    assert!(line.contains("\"policy\":\"extensions-prestart-v1\""));
    assert!(line.contains(&format!("\"serverId\":\"{SERVER_ID}\"")));
    assert!(line.contains(&format!("\"enrollmentId\":\"{ENROLLMENT_ID}\"")));
    assert!(line.contains("\"entries\":1"));
    assert!(!line.contains("mp-"));
    assert!(!line.contains(fixture.loader.to_str().unwrap()));
}

#[test]
fn empty_expected_requires_empty_loader_tree() {
    let fixture = Fixture::new();
    let request = fixture.request(&[]);
    let outcome = run(&request).expect("empty tree ok");
    assert_eq!(outcome.entries, 0);
    fs::write(
        fixture
            .loader
            .join("mp-55555555-5555-4555-8555-555555555555.jar"),
        b"x",
    )
    .expect("stray");
    assert_eq!(run(&request), Err(PrestartRefusal::UnexpectedEntry));
}

#[test]
fn refuses_missing_unexpected_scratch_and_executable_entries() {
    let fixture = Fixture::new();
    let request = fixture.request(&[(PACKAGE_A, PAYLOAD)]);
    assert_eq!(run(&request), Err(PrestartRefusal::MissingArtifact));

    fixture.write_leaf(PACKAGE_A, PAYLOAD, 0o644);
    fs::write(fixture.loader.join("README.txt"), b"foreign").expect("foreign");
    assert_eq!(run(&request), Err(PrestartRefusal::UnexpectedEntry));
    fs::remove_file(fixture.loader.join("README.txt")).expect("cleanup");

    fs::create_dir(fixture.loader.join(".minepanel-tmp")).expect("scratch");
    assert_eq!(run(&request), Err(PrestartRefusal::ScratchPresent));
    fs::remove_dir(fixture.loader.join(".minepanel-tmp")).expect("cleanup");

    fs::set_permissions(fixture.leaf(PACKAGE_A), fs::Permissions::from_mode(0o755))
        .expect("exec mode");
    assert_eq!(run(&request), Err(PrestartRefusal::ExecutableEntry));
}

#[test]
fn refuses_digest_size_and_layout_mismatches() {
    let fixture = Fixture::new();
    let request = fixture.request(&[(PACKAGE_A, PAYLOAD)]);
    let mut tampered = PAYLOAD.to_vec();
    tampered[0] ^= 0xff;
    fixture.write_leaf(PACKAGE_A, &tampered, 0o644);
    assert_eq!(run(&request), Err(PrestartRefusal::DigestMismatch));

    fixture.write_leaf(PACKAGE_A, b"short", 0o644);
    assert_eq!(run(&request), Err(PrestartRefusal::DigestMismatch));

    fs::remove_file(fixture.leaf(PACKAGE_A)).expect("remove");
    symlink(fixture.root.join("missing-target"), fixture.leaf(PACKAGE_A)).expect("symlink");
    assert_eq!(run(&request), Err(PrestartRefusal::BadEntry));
    fs::remove_file(fixture.leaf(PACKAGE_A)).expect("cleanup");

    fs::create_dir(fixture.leaf(PACKAGE_A)).expect("directory leaf");
    assert_eq!(run(&request), Err(PrestartRefusal::BadEntry));
}

#[test]
fn refuses_loader_entry_cap_and_unavailable_roots() {
    let fixture = Fixture::new();
    let request = fixture.request(&[]);
    for index in 0..257 {
        fs::write(fixture.loader.join(format!("entry-{index}.txt")), b"x").expect("entry");
    }
    assert_eq!(run(&request), Err(PrestartRefusal::LoaderEntryCap));

    let missing = Fixture {
        root: fixture.root.join("other"),
        loader: fixture.root.join("other").join("loader"),
    };
    let missing_request = PrestartRequest {
        loader_root: missing.loader.clone(),
        ..request
    };
    assert_eq!(
        run(&missing_request),
        Err(PrestartRefusal::LoaderUnavailable)
    );
    fs::create_dir_all(&missing.root).expect("missing parent");
    fs::create_dir_all(fixture.root.join("real")).expect("real dir");
    symlink(fixture.root.join("real"), &missing.loader).expect("root symlink");
    assert_eq!(run(&missing_request), Err(PrestartRefusal::LoaderUnsafe));
}

fn base_env() -> BTreeMap<String, String> {
    let mut env: BTreeMap<String, String> = BTreeMap::new();
    env.insert(
        "FS_PRESTART_POLICY".to_string(),
        "extensions-prestart-v1".to_string(),
    );
    env.insert("FS_PRESTART_SERVER_ID".to_string(), SERVER_ID.to_string());
    env.insert(
        "FS_PRESTART_ENROLLMENT_ID".to_string(),
        ENROLLMENT_ID.to_string(),
    );
    env.insert("FS_PRESTART_ROOT".to_string(), "/loader".to_string());
    env.insert("FS_PRESTART_EXPECTED_COUNT".to_string(), "0".to_string());
    env
}

#[test]
fn rejects_invalid_requests_and_exposes_typed_refusal_json() {
    let parse = |env: &BTreeMap<String, String>| parse_request(&|name| env.get(name).cloned());
    assert!(parse(&base_env()).is_ok());
    for (key, value) in [
        ("FS_PRESTART_POLICY", "wrong"),
        ("FS_PRESTART_SERVER_ID", "not-a-uuid"),
        ("FS_PRESTART_ENROLLMENT_ID", "not-a-uuid"),
        ("FS_PRESTART_ROOT", "/loader/../etc"),
        ("FS_PRESTART_EXPECTED_COUNT", "17"),
        ("FS_PRESTART_EXPECTED_COUNT", "01"),
    ] {
        let mut env = base_env();
        env.insert(key.to_string(), value.to_string());
        assert!(parse(&env).is_err(), "{key}={value} must be rejected");
    }
    let digest = hex(&Sha256::digest(PAYLOAD));
    let mut one = base_env();
    one.insert("FS_PRESTART_EXPECTED_COUNT".to_string(), "1".to_string());
    one.insert(
        "FS_PRESTART_EXPECTED_0_LEAF".to_string(),
        "plugin.jar".to_string(),
    );
    one.insert("FS_PRESTART_EXPECTED_0_SHA256".to_string(), digest.clone());
    one.insert("FS_PRESTART_EXPECTED_0_BYTES".to_string(), "36".to_string());
    assert!(parse(&one).is_err());
    let mut duplicate = base_env();
    duplicate.insert("FS_PRESTART_EXPECTED_COUNT".to_string(), "2".to_string());
    for index in 0..2 {
        duplicate.insert(
            format!("FS_PRESTART_EXPECTED_{index}_LEAF"),
            format!("mp-{PACKAGE_A}.jar"),
        );
        duplicate.insert(
            format!("FS_PRESTART_EXPECTED_{index}_SHA256"),
            digest.clone(),
        );
        duplicate.insert(
            format!("FS_PRESTART_EXPECTED_{index}_BYTES"),
            "36".to_string(),
        );
    }
    assert!(parse(&duplicate).is_err());
    let mut bad_size = base_env();
    bad_size.insert("FS_PRESTART_EXPECTED_COUNT".to_string(), "1".to_string());
    bad_size.insert(
        "FS_PRESTART_EXPECTED_0_LEAF".to_string(),
        format!("mp-{PACKAGE_A}.jar"),
    );
    bad_size.insert("FS_PRESTART_EXPECTED_0_SHA256".to_string(), digest);
    bad_size.insert("FS_PRESTART_EXPECTED_0_BYTES".to_string(), "0".to_string());
    assert!(parse(&bad_size).is_err());
    assert_eq!(
        refusal_json(PrestartRefusal::DigestMismatch),
        "{\"version\":1,\"status\":\"REFUSED\",\"reason\":\"DIGEST_MISMATCH\"}"
    );
}
