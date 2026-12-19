use minepanel_fs_helper::protocol::{BackupRequest, BackupStatus};

const FIXTURE: &str = include_str!("fixtures/protocol-v1.json");

#[test]
fn shared_protocol_fixture_parses_with_strict_shapes() {
    let value: serde_json::Value = serde_json::from_str(FIXTURE).expect("fixture json");
    let request: BackupRequest =
        serde_json::from_value(value["request"].clone()).expect("request fixture");
    assert_eq!(request.server_id, "11111111-1111-4111-8111-111111111111");
    assert_eq!(request.limits.entries, 100_000);
    let status: BackupStatus =
        serde_json::from_value(value["status"].clone()).expect("status fixture");
    assert_eq!(status.state, "RUNNING");
    assert!(status.manifest.is_none());
    assert!(status.manifest_sha256.is_none());
    assert!(value["request"].get("uid").is_none());
}
