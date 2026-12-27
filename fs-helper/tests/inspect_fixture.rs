use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::PathBuf;

use flate2::write::DeflateEncoder;
use flate2::{Compression, Crc};
use minepanel_fs_helper::inspect::{
    inspect_request, receipt_ok_json, InspectProfile, InspectRefusal, InspectRequest,
};
use sha2::{Digest, Sha256};

const SERVER_ID: &str = "11111111-1111-4111-8111-111111111111";
const OPERATION_ID: &str = "22222222-2222-4222-8222-222222222222";

const PLUGIN_YML: &str = "name: ExamplePlugin\nversion: 1.0.0\nmain: com.example.ExamplePlugin\napi-version: '1.21'\ndepend: [BasePlugin]\nsoftdepend:\n  - SoftPlugin\n";
const FABRIC_MOD: &str = "{\"schemaVersion\":1,\"id\":\"examplemod\",\"version\":\"1.1.0\",\"environment\":\"server\",\"entrypoints\":{\"main\":[\"com.example.ExampleMod\"]},\"depends\":{\"fabricloader\":\">=0.20.0\",\"minecraft\":\"1.21.1\",\"basemod\":\"1.0.0\"},\"breaks\":{\"badmod\":\"*\"}}";

struct Entry {
    name: Vec<u8>,
    data: Vec<u8>,
    method: u16,
    mode: u32,
    flags: u16,
    crc_override: Option<u32>,
    declared_size: Option<u32>,
}

impl Entry {
    fn file(name: &str, data: &[u8]) -> Self {
        Self {
            name: name.as_bytes().to_vec(),
            data: data.to_vec(),
            method: 0,
            mode: 0o100644,
            flags: 0,
            crc_override: None,
            declared_size: None,
        }
    }
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = Crc::new();
    crc.update(data);
    crc.sum()
}

fn deflate(data: &[u8]) -> Vec<u8> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(data).expect("deflate write");
    encoder.finish().expect("deflate finish")
}

fn make_zip(entries: &[Entry]) -> Vec<u8> {
    let mut locals: Vec<u8> = Vec::new();
    let mut centrals: Vec<u8> = Vec::new();
    let mut offset: u32 = 0;
    for entry in entries {
        let compressed = if entry.method == 8 {
            deflate(&entry.data)
        } else {
            entry.data.clone()
        };
        let crc = entry.crc_override.unwrap_or_else(|| crc32(&entry.data));
        let declared = entry.declared_size.unwrap_or(entry.data.len() as u32);
        let mut local = vec![0u8; 30];
        local[0..4].copy_from_slice(&0x0403_4b50u32.to_le_bytes());
        local[4..6].copy_from_slice(&20u16.to_le_bytes());
        local[6..8].copy_from_slice(&entry.flags.to_le_bytes());
        local[8..10].copy_from_slice(&entry.method.to_le_bytes());
        local[14..18].copy_from_slice(&crc.to_le_bytes());
        local[18..22].copy_from_slice(&(compressed.len() as u32).to_le_bytes());
        local[22..26].copy_from_slice(&declared.to_le_bytes());
        local[26..28].copy_from_slice(&(entry.name.len() as u16).to_le_bytes());
        local.extend_from_slice(&entry.name);
        local.extend_from_slice(&compressed);
        locals.extend_from_slice(&local);
        let mut central = vec![0u8; 46];
        central[0..4].copy_from_slice(&0x0201_4b50u32.to_le_bytes());
        central[4..6].copy_from_slice(&0x031eu16.to_le_bytes());
        central[6..8].copy_from_slice(&20u16.to_le_bytes());
        central[8..10].copy_from_slice(&entry.flags.to_le_bytes());
        central[10..12].copy_from_slice(&entry.method.to_le_bytes());
        central[16..20].copy_from_slice(&crc.to_le_bytes());
        central[20..24].copy_from_slice(&(compressed.len() as u32).to_le_bytes());
        central[24..28].copy_from_slice(&declared.to_le_bytes());
        central[28..30].copy_from_slice(&(entry.name.len() as u16).to_le_bytes());
        central[38..42].copy_from_slice(&((entry.mode & 0xffff) << 16).to_le_bytes());
        central[42..46].copy_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(&entry.name);
        centrals.extend_from_slice(&central);
        offset += local.len() as u32;
    }
    let mut out = locals;
    out.extend_from_slice(&centrals);
    let mut eocd = vec![0u8; 22];
    eocd[0..4].copy_from_slice(&0x0605_4b50u32.to_le_bytes());
    eocd[8..10].copy_from_slice(&(entries.len() as u16).to_le_bytes());
    eocd[10..12].copy_from_slice(&(entries.len() as u16).to_le_bytes());
    eocd[12..16].copy_from_slice(&(centrals.len() as u32).to_le_bytes());
    eocd[16..20].copy_from_slice(&offset.to_le_bytes());
    out.extend_from_slice(&eocd);
    out
}

fn paper_zip(plugin_yml: &str) -> Vec<u8> {
    make_zip(&[
        Entry::file("plugin.yml", plugin_yml.as_bytes()),
        Entry {
            method: 8,
            ..Entry::file("com/example/ExamplePlugin.class", &[0xca, 0xfe, 0xba, 0xbe])
        },
    ])
}

fn fabric_zip(mod_json: &str) -> Vec<u8> {
    make_zip(&[
        Entry::file("fabric.mod.json", mod_json.as_bytes()),
        Entry {
            method: 8,
            ..Entry::file("com/example/ExampleMod.class", &[0xca, 0xfe])
        },
    ])
}

struct SlotGuard {
    path: PathBuf,
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn write_slot(bytes: &[u8], suffix: &str) -> SlotGuard {
    use std::os::unix::fs::PermissionsExt;
    let mut path = std::env::temp_dir();
    path.push(format!(
        "minepanel-inspect-{}-{}-{}.jar",
        std::process::id(),
        suffix,
        unique_nonce()
    ));
    fs::write(&path, bytes).expect("write slot");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).expect("seal slot");
    SlotGuard { path }
}

fn unique_nonce() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.subsec_nanos() as u64)
        .unwrap_or(0)
}

fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

fn request_for(slot: &SlotGuard, bytes: &[u8], profile: InspectProfile) -> InspectRequest {
    let mut env: BTreeMap<&str, String> = BTreeMap::new();
    env.insert("FS_INSPECT_SLOT", slot.path.display().to_string());
    env.insert("FS_INSPECT_SHA256", sha256_hex(bytes));
    env.insert("FS_INSPECT_BYTES", bytes.len().to_string());
    env.insert("FS_INSPECT_SERVER_ID", SERVER_ID.to_string());
    env.insert("FS_INSPECT_OPERATION_ID", OPERATION_ID.to_string());
    env.insert("FS_INSPECT_POLICY", "extensions-inspect-v1".to_string());
    env.insert("FS_INSPECT_PROFILE", profile.as_str().to_string());
    env.insert("FS_INSPECT_MC_VERSION", "1.21.1".to_string());
    match profile {
        InspectProfile::Paper => {
            env.insert("FS_INSPECT_VERSION", "1.0.0".to_string());
            env.insert("FS_INSPECT_LOADER_IDS", "ExamplePlugin".to_string());
            env.insert("FS_INSPECT_REQUIRES", "BasePlugin".to_string());
            env.insert("FS_INSPECT_CONFLICTS", String::new());
        }
        InspectProfile::Fabric => {
            env.insert("FS_INSPECT_VERSION", "1.1.0".to_string());
            env.insert("FS_INSPECT_LOADER_IDS", "examplemod".to_string());
            env.insert("FS_INSPECT_REQUIRES", "basemod".to_string());
            env.insert("FS_INSPECT_CONFLICTS", "badmod".to_string());
        }
    }
    minepanel_fs_helper::inspect::parse_request(&|name| env.get(name).cloned()).expect("request")
}

fn validate(bytes: &[u8], profile: InspectProfile) -> Result<(), InspectRefusal> {
    let slot = write_slot(bytes, "validate");
    let request = request_for(&slot, bytes, profile);
    inspect_request(&request).map(|_| ())
}

#[test]
fn accepts_valid_paper_and_fabric_archives() {
    let paper = paper_zip(PLUGIN_YML);
    let slot = write_slot(&paper, "paper");
    let request = request_for(&slot, &paper, InspectProfile::Paper);
    let outcome = inspect_request(&request).expect("paper outcome");
    assert_eq!(outcome.descriptor.kind, "paper_plugin_yml");
    assert_eq!(
        outcome.descriptor.loader_ids,
        vec!["ExamplePlugin".to_string()]
    );
    assert_eq!(outcome.descriptor.requires, vec!["BasePlugin".to_string()]);
    assert_eq!(outcome.descriptor.entry_class, "com.example.ExamplePlugin");
    assert_eq!(outcome.zip_entries, 2);
    let receipt = receipt_ok_json(&request, &outcome).expect("receipt");
    assert!(receipt.contains("\"status\":\"OK\""));

    let fabric = fabric_zip(FABRIC_MOD);
    let slot = write_slot(&fabric, "fabric");
    let request = request_for(&slot, &fabric, InspectProfile::Fabric);
    let outcome = inspect_request(&request).expect("fabric outcome");
    assert_eq!(outcome.descriptor.kind, "fabric_mod_json");
    assert_eq!(
        outcome.descriptor.loader_ids,
        vec!["examplemod".to_string()]
    );
    assert_eq!(outcome.descriptor.requires, vec!["basemod".to_string()]);
    assert_eq!(outcome.descriptor.conflicts, vec!["badmod".to_string()]);
}

#[test]
fn rejects_hostile_entry_names_and_layouts() {
    let cases: Vec<Vec<u8>> = vec![
        make_zip(&[Entry::file("../escape.txt", b"x")]),
        make_zip(&[Entry::file("/absolute.txt", b"x")]),
        make_zip(&[Entry::file("dir\\file.txt", b"x")]),
        make_zip(&[Entry::file("nul\0name", b"x")]),
        make_zip(&[Entry::file("caf\u{e9}.txt", b"x")]),
        make_zip(&[
            Entry::file("plugin.yml", PLUGIN_YML.as_bytes()),
            Entry {
                mode: 0o120777,
                ..Entry::file("link", b"x")
            },
        ]),
        make_zip(&[
            Entry::file("plugin.yml", PLUGIN_YML.as_bytes()),
            Entry {
                mode: 0o100755,
                ..Entry::file("exec.txt", b"x")
            },
        ]),
        make_zip(&[
            Entry::file("plugin.yml", PLUGIN_YML.as_bytes()),
            Entry::file("plugin.yml", PLUGIN_YML.as_bytes()),
        ]),
        make_zip(&[
            Entry::file("plugin.yml", PLUGIN_YML.as_bytes()),
            Entry::file("Plugin.yml", PLUGIN_YML.as_bytes()),
        ]),
        make_zip(&[
            Entry::file("plugin.yml", PLUGIN_YML.as_bytes()),
            Entry::file("nested/lib.jar", b"x"),
        ]),
        make_zip(&[
            Entry::file("plugin.yml", PLUGIN_YML.as_bytes()),
            Entry::file("plugin.yml/inner", b"x"),
        ]),
        make_zip(&[Entry {
            flags: 0x0001,
            ..Entry::file("plugin.yml", PLUGIN_YML.as_bytes())
        }]),
        make_zip(&[Entry {
            method: 99,
            ..Entry::file("plugin.yml", PLUGIN_YML.as_bytes())
        }]),
    ];
    let expected = [
        InspectRefusal::ZipNameInvalid,
        InspectRefusal::ZipNameInvalid,
        InspectRefusal::ZipNameInvalid,
        InspectRefusal::ZipNameInvalid,
        InspectRefusal::ZipNameInvalid,
        InspectRefusal::ZipSpecialFile,
        InspectRefusal::ZipUnsafeMode,
        InspectRefusal::ZipDuplicateName,
        InspectRefusal::ZipCaseCollision,
        InspectRefusal::ZipNestedArchive,
        InspectRefusal::ZipPathConflict,
        InspectRefusal::ZipEncrypted,
        InspectRefusal::ZipCompressionUnsupported,
    ];
    for (index, bytes) in cases.iter().enumerate() {
        assert_eq!(
            validate(bytes, InspectProfile::Paper),
            Err(expected[index]),
            "case {index}"
        );
    }
}

#[test]
fn rejects_corrupt_headers_sizes_and_caps() {
    assert_eq!(
        validate(&crc_override_zip(), InspectProfile::Paper),
        Err(InspectRefusal::ZipCrcMismatch)
    );
    assert_eq!(
        validate(&paper_zip(PLUGIN_YML)[..10], InspectProfile::Paper),
        Err(InspectRefusal::ZipEocdInvalid)
    );
    let empty_probe = paper_zip(PLUGIN_YML);
    let empty_slot = write_slot(&empty_probe, "empty");
    let empty_request = request_for(&empty_slot, &empty_probe, InspectProfile::Paper);
    assert_eq!(
        minepanel_fs_helper::inspect::validate_archive(&[], &empty_request),
        Err(InspectRefusal::ArtifactEmpty)
    );
    let huge_size = make_zip(&[Entry {
        declared_size: Some(65 * 1024 * 1024),
        ..Entry::file("plugin.yml", PLUGIN_YML.as_bytes())
    }]);
    assert_eq!(
        validate(&huge_size, InspectProfile::Paper),
        Err(InspectRefusal::ZipEntryTooLarge)
    );
    let huge_descriptor = vec![b'a'; 64 * 1024 + 1];
    let zip = make_zip(&[Entry::file("plugin.yml", &huge_descriptor)]);
    assert_eq!(
        validate(&zip, InspectProfile::Paper),
        Err(InspectRefusal::DescriptorTooLarge)
    );
    let wrong_size = make_zip(&[Entry {
        declared_size: Some(5),
        ..Entry::file("plugin.yml", PLUGIN_YML.as_bytes())
    }]);
    assert_eq!(
        validate(&wrong_size, InspectProfile::Paper),
        Err(InspectRefusal::ZipSizeMismatch)
    );
}

fn crc_override_zip() -> Vec<u8> {
    make_zip(&[Entry {
        crc_override: Some(0),
        ..Entry::file("plugin.yml", PLUGIN_YML.as_bytes())
    }])
}

#[test]
fn rejects_invalid_descriptors() {
    let cases: Vec<(Vec<u8>, InspectRefusal)> = vec![
        (
            make_zip(&[Entry::file("com/example/Main.class", b"x")]),
            InspectRefusal::DescriptorMissing,
        ),
        (
            make_zip(&[Entry::file("plugin.yml", &[0xff, 0xfe, 0xfd])]),
            InspectRefusal::DescriptorInvalidUtf8,
        ),
        (
            paper_zip("name: !Custom example\nversion: 1.0.0\nmain: a.B\n"),
            InspectRefusal::DescriptorUnsupported,
        ),
        (
            paper_zip("name: &anchor example\nversion: 1.0.0\nmain: a.B\n"),
            InspectRefusal::DescriptorUnsupported,
        ),
        (
            paper_zip("name: *alias\nversion: 1.0.0\nmain: a.B\n"),
            InspectRefusal::DescriptorUnsupported,
        ),
        (
            paper_zip("name: Example\nname: Duplicate\nversion: 1.0.0\nmain: a.B\n"),
            InspectRefusal::DescriptorInvalid,
        ),
        (
            paper_zip("name: Example\nversion: 1.0.0\nmain: a.B\n\tapi-version: 1.21\n"),
            InspectRefusal::DescriptorInvalid,
        ),
        (
            paper_zip("name: Example\nversion: 1.0.0\nmain: a.B\nlibraries: [g:a:1]\n"),
            InspectRefusal::DescriptorUnsupported,
        ),
        (
            paper_zip("name: Example\nversion: 1.0.0\nmain: a.B\napi-version: '1.20'\n"),
            InspectRefusal::DescriptorMismatch,
        ),
        (
            paper_zip("name: Example\nversion: 1.0.0\nmain: a.B\nunknown-key: x\n"),
            InspectRefusal::DescriptorUnsupported,
        ),
    ];
    for (index, (bytes, expected)) in cases.iter().enumerate() {
        assert_eq!(
            validate(bytes, InspectProfile::Paper),
            Err(*expected),
            "case {index}"
        );
    }
}

#[test]
fn rejects_invalid_fabric_descriptors() {
    let duplicate_keys = "{\"schemaVersion\":1,\"id\":\"examplemod\",\"id\":\"other\",\"version\":\"1.1.0\",\"entrypoints\":{\"main\":[\"a.B\"]},\"depends\":{\"basemod\":\"1.0.0\"},\"breaks\":{\"badmod\":\"*\"}}";
    let nested_jars = "{\"schemaVersion\":1,\"id\":\"examplemod\",\"version\":\"1.1.0\",\"entrypoints\":{\"main\":[\"a.B\"]},\"jars\":[{\"file\":\"nested.jar\"}],\"depends\":{\"basemod\":\"1.0.0\"},\"breaks\":{\"badmod\":\"*\"}}";
    let client_only = "{\"schemaVersion\":1,\"id\":\"examplemod\",\"version\":\"1.1.0\",\"environment\":\"client\",\"entrypoints\":{\"main\":[\"a.B\"]},\"depends\":{\"basemod\":\"1.0.0\"},\"breaks\":{\"badmod\":\"*\"}}";
    let missing_entrypoint = "{\"schemaVersion\":1,\"id\":\"examplemod\",\"version\":\"1.1.0\",\"depends\":{\"basemod\":\"1.0.0\"},\"breaks\":{\"badmod\":\"*\"}}";
    let cases = [
        (duplicate_keys, InspectRefusal::DescriptorInvalid),
        (nested_jars, InspectRefusal::DescriptorUnsupported),
        (client_only, InspectRefusal::DescriptorUnsupported),
        (missing_entrypoint, InspectRefusal::DescriptorInvalid),
    ];
    for (index, (text, expected)) in cases.iter().enumerate() {
        let bytes = fabric_zip(text);
        assert_eq!(
            validate(&bytes, InspectProfile::Fabric),
            Err(*expected),
            "case {index}"
        );
    }
}

#[test]
fn rejects_approval_mismatches_and_slot_mismatches() {
    let paper = paper_zip(PLUGIN_YML);
    assert_eq!(
        validate(&paper, InspectProfile::Fabric),
        Err(InspectRefusal::DescriptorMissing)
    );
    let slot = write_slot(&paper, "approval");
    let mut request = request_for(&slot, &paper, InspectProfile::Paper);
    request.version = "9.9.9".to_string();
    assert_eq!(
        inspect_request(&request),
        Err(InspectRefusal::ArtifactVersionMismatch)
    );
    let mut request = request_for(&slot, &paper, InspectProfile::Paper);
    request.loader_ids = vec!["OtherPlugin".to_string()];
    assert_eq!(
        inspect_request(&request),
        Err(InspectRefusal::ArtifactIdMismatch)
    );
    let mut request = request_for(&slot, &paper, InspectProfile::Paper);
    request.requires = vec!["OtherDependency".to_string()];
    assert_eq!(
        inspect_request(&request),
        Err(InspectRefusal::ArtifactDependencyMismatch)
    );
    let mut request = request_for(&slot, &paper, InspectProfile::Paper);
    request.requires = vec!["BasePlugin".to_string()];
    request.conflicts = vec!["baseplugin".to_string()];
    assert_eq!(
        inspect_request(&request),
        Err(InspectRefusal::ArtifactConflictMismatch)
    );
    let mut request = request_for(&slot, &paper, InspectProfile::Paper);
    request.sha256 = "0".repeat(64);
    assert_eq!(
        inspect_request(&request),
        Err(InspectRefusal::SlotHashMismatch)
    );
    let mut request = request_for(&slot, &paper, InspectProfile::Paper);
    request.bytes += 1;
    assert_eq!(
        inspect_request(&request),
        Err(InspectRefusal::SlotSizeMismatch)
    );
    let mut request = request_for(&slot, &paper, InspectProfile::Paper);
    request.slot_path = PathBuf::from("/nonexistent/slot.jar");
    assert_eq!(
        inspect_request(&request),
        Err(InspectRefusal::SlotUnavailable)
    );
}

#[test]
fn parses_request_requires_exact_values() {
    let mut env: BTreeMap<&str, String> = BTreeMap::new();
    let lookup = |map: &BTreeMap<&str, String>, name: &str| map.get(name).cloned();
    assert!(minepanel_fs_helper::inspect::parse_request(&|name| lookup(&env, name)).is_err());
    env.insert("FS_INSPECT_SHA256", "a".repeat(64));
    env.insert("FS_INSPECT_BYTES", "1024".to_string());
    env.insert("FS_INSPECT_SERVER_ID", SERVER_ID.to_string());
    env.insert("FS_INSPECT_OPERATION_ID", OPERATION_ID.to_string());
    env.insert("FS_INSPECT_POLICY", "extensions-inspect-v1".to_string());
    env.insert("FS_INSPECT_PROFILE", "paper".to_string());
    env.insert("FS_INSPECT_MC_VERSION", "1.21.1".to_string());
    env.insert("FS_INSPECT_VERSION", "1.0.0".to_string());
    env.insert("FS_INSPECT_LOADER_IDS", "ExamplePlugin".to_string());
    env.insert("FS_INSPECT_REQUIRES", String::new());
    env.insert("FS_INSPECT_CONFLICTS", String::new());
    assert!(minepanel_fs_helper::inspect::parse_request(&|name| lookup(&env, name)).is_ok());
    env.insert("FS_INSPECT_POLICY", "other-policy".to_string());
    assert!(minepanel_fs_helper::inspect::parse_request(&|name| lookup(&env, name)).is_err());
}
