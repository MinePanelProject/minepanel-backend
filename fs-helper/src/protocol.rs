use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u8 = 1;
pub const HARD_ARCHIVE_BYTES: u64 = 10_000_000_000;
pub const HARD_SOURCE_BYTES: u64 = 30_000_000_000;
pub const HARD_ENTRIES: u64 = 100_000;
pub const HARD_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub const HARD_DURATION_MS: u64 = 30 * 60 * 1000;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct BackupLimits {
    #[serde(rename = "archiveBytes")]
    pub archive_bytes: u64,
    #[serde(rename = "sourceBytes")]
    pub source_bytes: u64,
    pub entries: u64,
    #[serde(rename = "fileBytes")]
    pub file_bytes: u64,
    #[serde(rename = "durationMs")]
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct BackupRequest {
    #[serde(rename = "serverId")]
    pub server_id: String,
    #[serde(rename = "backupId")]
    pub backup_id: String,
    #[serde(rename = "minecraftVersion")]
    pub minecraft_version: String,
    #[serde(rename = "deadlineAt")]
    pub deadline_at: String,
    pub limits: BackupLimits,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackupStatus {
    pub version: u8,
    #[serde(rename = "serverId")]
    pub server_id: String,
    #[serde(rename = "backupId")]
    pub backup_id: String,
    pub state: String,
    pub manifest: Option<crate::manifest::ManifestV1>,
    #[serde(rename = "manifestSha256")]
    pub manifest_sha256: Option<String>,
    pub error: Option<String>,
}

impl BackupStatus {
    pub fn new(server_id: &str, backup_id: &str, state: &str) -> Self {
        Self {
            version: PROTOCOL_VERSION,
            server_id: server_id.to_string(),
            backup_id: backup_id.to_string(),
            state: state.to_string(),
            manifest: None,
            manifest_sha256: None,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionError {
    pub version: u8,
    pub error: String,
}

pub fn error_response(code: &str) -> SessionError {
    SessionError {
        version: PROTOCOL_VERSION,
        error: code.to_string(),
    }
}

pub fn is_canonical_uuid_v4(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        match index {
            8 | 13 | 18 | 23 => {
                if *byte != b'-' {
                    return false;
                }
            }
            _ => {
                if !byte.is_ascii_digit() && !(b'a'..=b'f').contains(byte) {
                    return false;
                }
            }
        }
    }
    bytes[14] == b'4' && matches!(bytes[19], b'8' | b'9' | b'a' | b'b')
}

pub fn is_valid_minecraft_version(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    let parts: Vec<&str> = value.split('.').collect();
    if !(2..=3).contains(&parts.len()) {
        return false;
    }
    parts.iter().all(|part| {
        !part.is_empty()
            && part.bytes().all(|byte| byte.is_ascii_digit())
            && (part == &"0" || !part.starts_with('0'))
    })
}

pub fn parse_utc_iso(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    if bytes.len() != 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[19] != b'Z'
    {
        return None;
    }
    let parse = |start: usize| -> Option<i64> {
        let slice = value.get(start..start + 2)?;
        if !slice.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        slice.parse::<i64>().ok()
    };
    let year_slice = value.get(0..4)?;
    if !year_slice.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let year = year_slice.parse::<i64>().ok()?;
    let month = parse(5)?;
    let day = parse(8)?;
    let hour = parse(11)?;
    let minute = parse(14)?;
    let second = parse(17)?;
    if !(1..=12).contains(&month) || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let max_day = days_in_month(year, month);
    if day < 1 || day > max_day {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3_600 + minute * 60 + second)
}

pub fn format_utc_iso(timestamp: i64) -> String {
    let days = timestamp.div_euclid(86_400);
    let seconds = timestamp.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        seconds / 3_600,
        (seconds % 3_600) / 60,
        seconds % 60
    )
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 => 29,
        2 => 28,
        _ => 0,
    }
}

fn days_from_civil(mut year: i64, month: i64, day: i64) -> i64 {
    year -= i64::from(month <= 2);
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    (year + i64::from(month <= 2), month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uuid_v4_validation_is_canonical_lower_case() {
        assert!(is_canonical_uuid_v4("11111111-1111-4111-8111-111111111111"));
        assert!(!is_canonical_uuid_v4(
            "11111111-1111-4111-8111-11111111111A"
        ));
        assert!(!is_canonical_uuid_v4(
            "11111111-1111-3111-8111-111111111111"
        ));
        assert!(!is_canonical_uuid_v4(
            "11111111-1111-4111-c111-111111111111"
        ));
        assert!(!is_canonical_uuid_v4("11111111-1111-4111-8111-11111111111"));
    }

    #[test]
    fn minecraft_version_is_bounded_numeric() {
        assert!(is_valid_minecraft_version("1.21"));
        assert!(is_valid_minecraft_version("1.21.1"));
        assert!(!is_valid_minecraft_version("1"));
        assert!(!is_valid_minecraft_version("1.21.1.1"));
        assert!(!is_valid_minecraft_version("1.021"));
        assert!(!is_valid_minecraft_version("1.x"));
        assert!(!is_valid_minecraft_version(""));
    }

    #[test]
    fn utc_iso_roundtrip_and_deadline_shape() {
        assert_eq!(parse_utc_iso("2026-12-19T08:00:00Z"), Some(1_797_667_200));
        assert_eq!(format_utc_iso(1_797_667_200), "2026-12-19T08:00:00Z");
        assert_eq!(parse_utc_iso("2026-02-29T00:00:00Z"), None);
        assert_eq!(parse_utc_iso("2026-12-19T08:00:00+00:00"), None);
        assert_eq!(parse_utc_iso("2026-12-19T24:00:00Z"), None);
    }

    #[test]
    fn error_or_status_shapes_are_stable() {
        let error = serde_json::to_value(error_response("BUSY")).expect("error json");
        assert_eq!(error, serde_json::json!({"version": 1, "error": "BUSY"}));
        let status = serde_json::to_value(BackupStatus::new(
            "11111111-1111-4111-8111-111111111111",
            "22222222-2222-4222-8222-222222222222",
            "RUNNING",
        ))
        .expect("status json");
        assert_eq!(status["version"], 1);
        assert!(status.get("manifest").is_some());
        assert!(status["manifest"].is_null());
        assert!(status["manifestSha256"].is_null());
    }
}
