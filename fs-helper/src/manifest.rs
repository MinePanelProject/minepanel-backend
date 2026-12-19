use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const MANIFEST_VERSION: u8 = 1;
pub const EXCLUSION_POLICY: &str = "d8-v1";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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
    fn hex_lower_is_lower_case_and_fixed_width() {
        assert_eq!(hex_lower(&[0x00, 0x0a, 0xff]), "000aff");
    }
}
