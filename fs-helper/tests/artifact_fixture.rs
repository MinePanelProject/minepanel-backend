use minepanel_fs_helper::manifest::{hex_lower, manifest_sha256, ManifestV1};
use sha2::{Digest, Sha256};

const FIXTURE: &str = include_str!("fixtures/artifact-v1.json");

#[test]
fn shared_artifact_fixture_matches_strict_manifest_and_digests() {
    let value: serde_json::Value = serde_json::from_str(FIXTURE).expect("fixture json");
    let manifest: ManifestV1 =
        serde_json::from_value(value["manifest"].clone()).expect("strict manifest");
    assert_eq!(manifest.backup_id, "33333333-3333-4333-8333-333333333333");
    assert_eq!(manifest.server_id, "11111111-1111-4111-8111-111111111111");
    assert_eq!(manifest.archive_bytes, 6);
    assert_eq!(
        manifest.sha256,
        value["archiveSha256"].as_str().expect("archive sha")
    );
    assert_eq!(
        manifest_sha256(&manifest).expect("manifest sha"),
        value["manifestSha256"]
            .as_str()
            .expect("fixture manifest sha")
    );
    let archive_hex = value["archiveHex"].as_str().expect("archive hex");
    let archive: Vec<u8> = archive_hex
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            u8::from_str_radix(std::str::from_utf8(pair).expect("hex"), 16).expect("hex byte")
        })
        .collect();
    assert_eq!(
        hex_lower(&Sha256::digest(&archive)),
        value["archiveSha256"].as_str().expect("archive sha")
    );
}
