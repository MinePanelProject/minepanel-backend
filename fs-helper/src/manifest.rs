use std::collections::HashSet;

use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

pub const MANIFEST_VERSION: u8 = 1;
pub const EXCLUSION_POLICY: &str = "d8-v1";
const MANIFEST_FIELDS: &[&str] = &[
    "manifestVersion",
    "backupId",
    "serverId",
    "version",
    "createdAt",
    "format",
    "archiveBytes",
    "sourceBytes",
    "largestFileBytes",
    "entries",
    "durationMs",
    "sha256",
    "exclusionPolicy",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManifestV1 {
    pub manifest_version: u8,
    pub backup_id: String,
    pub server_id: String,
    pub version: String,
    pub created_at: String,
    pub format: String,
    pub archive_bytes: u64,
    pub source_bytes: u64,
    pub largest_file_bytes: u64,
    pub entries: u64,
    pub duration_ms: u64,
    pub sha256: String,
    pub exclusion_policy: String,
}

impl<'de> Deserialize<'de> for ManifestV1 {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct ManifestVisitor;
        impl<'de> Visitor<'de> for ManifestVisitor {
            type Value = ManifestV1;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("the exact manifest v1 object")
            }

            fn visit_map<V>(self, mut map: V) -> Result<ManifestV1, V::Error>
            where
                V: MapAccess<'de>,
            {
                let mut seen = HashSet::new();
                let mut manifest_version = None;
                let mut backup_id = None;
                let mut server_id = None;
                let mut version = None;
                let mut created_at = None;
                let mut format = None;
                let mut archive_bytes = None;
                let mut source_bytes = None;
                let mut largest_file_bytes = None;
                let mut entries = None;
                let mut duration_ms = None;
                let mut sha256 = None;
                let mut exclusion_policy = None;
                while let Some(key) = map.next_key::<String>()? {
                    if !seen.insert(key.clone()) {
                        return Err(de::Error::custom("duplicate manifest field"));
                    }
                    match key.as_str() {
                        "manifestVersion" => manifest_version = Some(map.next_value::<u8>()?),
                        "backupId" => backup_id = Some(map.next_value::<String>()?),
                        "serverId" => server_id = Some(map.next_value::<String>()?),
                        "version" => version = Some(map.next_value::<String>()?),
                        "createdAt" => created_at = Some(map.next_value::<String>()?),
                        "format" => format = Some(map.next_value::<String>()?),
                        "archiveBytes" => archive_bytes = Some(map.next_value::<u64>()?),
                        "sourceBytes" => source_bytes = Some(map.next_value::<u64>()?),
                        "largestFileBytes" => largest_file_bytes = Some(map.next_value::<u64>()?),
                        "entries" => entries = Some(map.next_value::<u64>()?),
                        "durationMs" => duration_ms = Some(map.next_value::<u64>()?),
                        "sha256" => sha256 = Some(map.next_value::<String>()?),
                        "exclusionPolicy" => exclusion_policy = Some(map.next_value::<String>()?),
                        _ => return Err(de::Error::unknown_field(&key, MANIFEST_FIELDS)),
                    }
                }
                Ok(ManifestV1 {
                    manifest_version: manifest_version
                        .ok_or_else(|| de::Error::missing_field("manifestVersion"))?,
                    backup_id: backup_id.ok_or_else(|| de::Error::missing_field("backupId"))?,
                    server_id: server_id.ok_or_else(|| de::Error::missing_field("serverId"))?,
                    version: version.ok_or_else(|| de::Error::missing_field("version"))?,
                    created_at: created_at.ok_or_else(|| de::Error::missing_field("createdAt"))?,
                    format: format.ok_or_else(|| de::Error::missing_field("format"))?,
                    archive_bytes: archive_bytes
                        .ok_or_else(|| de::Error::missing_field("archiveBytes"))?,
                    source_bytes: source_bytes
                        .ok_or_else(|| de::Error::missing_field("sourceBytes"))?,
                    largest_file_bytes: largest_file_bytes
                        .ok_or_else(|| de::Error::missing_field("largestFileBytes"))?,
                    entries: entries.ok_or_else(|| de::Error::missing_field("entries"))?,
                    duration_ms: duration_ms
                        .ok_or_else(|| de::Error::missing_field("durationMs"))?,
                    sha256: sha256.ok_or_else(|| de::Error::missing_field("sha256"))?,
                    exclusion_policy: exclusion_policy
                        .ok_or_else(|| de::Error::missing_field("exclusionPolicy"))?,
                })
            }
        }
        deserializer.deserialize_map(ManifestVisitor)
    }
}

pub fn parse_manifest_bytes(bytes: &[u8]) -> Result<ManifestV1, serde_json::Error> {
    serde_json::from_slice(bytes)
}

pub fn manifest_bytes(manifest: &ManifestV1) -> Result<Vec<u8>, serde_json::Error> {
    serde_json::to_vec(manifest)
}

pub fn manifest_sha256(manifest: &ManifestV1) -> Result<String, serde_json::Error> {
    let bytes = manifest_bytes(manifest)?;
    Ok(hex_lower(&Sha256::digest(bytes)))
}

pub fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> ManifestV1 {
        ManifestV1 {
            manifest_version: 1,
            backup_id: "11111111-1111-4111-8111-111111111111".into(),
            server_id: "22222222-2222-4222-8222-222222222222".into(),
            version: "1.21.1".into(),
            created_at: "2026-12-19T08:00:00Z".into(),
            format: "tar.gz".into(),
            archive_bytes: 12,
            source_bytes: 34,
            largest_file_bytes: 9,
            entries: 5,
            duration_ms: 7,
            sha256: "a".repeat(64),
            exclusion_policy: "d8-v1".into(),
        }
    }

    #[test]
    fn manifest_uses_the_exact_v1_shape() {
        let value = serde_json::to_value(sample()).expect("manifest json");
        assert_eq!(value["manifestVersion"], 1);
        assert_eq!(value["backupId"], "11111111-1111-4111-8111-111111111111");
        assert_eq!(value["serverId"], "22222222-2222-4222-8222-222222222222");
        assert_eq!(value["format"], "tar.gz");
        assert_eq!(value["exclusionPolicy"], "d8-v1");
        assert_eq!(value["sha256"].as_str().expect("sha").len(), 64);
        assert!(value.get("uid").is_none());
        assert!(value.get("gid").is_none());
    }

    #[test]
    fn manifest_sha_is_over_exact_compact_utf8_bytes() {
        let manifest = sample();
        let bytes = manifest_bytes(&manifest).expect("bytes");
        let expected = hex_lower(&Sha256::digest(&bytes));
        assert_eq!(manifest_sha256(&manifest).expect("sha"), expected);
        assert_eq!(bytes, serde_json::to_vec(&manifest).expect("serde"));
    }

    #[test]
    fn manifest_rejects_duplicate_and_unknown_fields() {
        let duplicate = br#"{"manifestVersion":1,"manifestVersion":1}"#;
        assert!(parse_manifest_bytes(duplicate).is_err());
        let unknown = br#"{"manifestVersion":1,"unknown":true}"#;
        assert!(parse_manifest_bytes(unknown).is_err());
    }

    #[test]
    fn hex_lower_is_lower_case_and_fixed_width() {
        assert_eq!(hex_lower(&[0x00, 0x0a, 0xff]), "000aff");
    }
}
