use minepanel_fs_helper::protocol::{
    is_valid_minecraft_version, parse_utc_iso, BackupRequest, BackupStatus,
};

const FIXTURE: &str = include_str!("fixtures/protocol-v1.json");

#[test]
fn shared_protocol_fixture_parses_with_strict_shapes() {
    let value: serde_json::Value = serde_json::from_str(FIXTURE).expect("fixture json");
    let request: BackupRequest =
        serde_json::from_value(value["request"].clone()).expect("request fixture");
    assert_eq!(request.server_id, "11111111-1111-4111-8111-111111111111");
    assert_eq!(request.limits.entries, 100_000);
    assert_eq!(request.minecraft_version, "1.02");
    assert!(is_valid_minecraft_version(&request.minecraft_version));
    assert_eq!(request.deadline_at, "2026-12-19T10:00:00Z");
    assert_eq!(parse_utc_iso(&request.deadline_at), Some(1_797_674_400));
    assert!(value["request"].get("deadlineAt").is_some());
    let status: BackupStatus =
        serde_json::from_value(value["status"].clone()).expect("status fixture");
    assert_eq!(status.state, "RUNNING");
    assert!(status.manifest.is_none());
    assert!(status.manifest_sha256.is_none());
    let tombstone: BackupStatus =
        serde_json::from_value(value["tombstone"].clone()).expect("tombstone fixture");
    assert_eq!(tombstone.server_id, "33333333-3333-4333-8333-333333333333");
    assert_eq!(tombstone.backup_id, "44444444-4444-4444-8444-444444444444");
    assert_eq!(tombstone.state, "FAILED");
    assert_eq!(tombstone.error.as_deref(), Some("CANCELLED"));
    assert!(value["request"].get("uid").is_none());
}
