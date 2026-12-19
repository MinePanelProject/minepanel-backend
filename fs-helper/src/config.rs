use std::env;
use std::fs::{self, File};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use sha2::{Digest, Sha256};

pub const DEFAULT_BIND: &str = "0.0.0.0:8091";
pub const DEFAULT_DATA_ROOT: &str = "/data";
pub const DEFAULT_BACKUP_ROOT: &str = "/backups";
pub const DEFAULT_SECRET_FILE: &str = "/run/secrets/fs_helper_token";
pub const MAX_SECRET_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigError {
    InvalidBind,
    SecretMissing,
    SecretInvalid,
    SecretTooLarge,
    RootMissing,
    RootNotDirectory,
    RootsSame,
    RootsNested,
    RootOpenFailed,
    QuotaInvalid,
    MinFreeInvalid,
}

impl ConfigError {
    pub fn message(self) -> &'static str {
        match self {
            Self::InvalidBind => "FS_HELPER_BIND is invalid",
            Self::SecretMissing => "FS_HELPER_SECRET_FILE is unavailable",
            Self::SecretInvalid => "FS_HELPER_SECRET_FILE is empty",
            Self::SecretTooLarge => "FS_HELPER_SECRET_FILE is too large",
            Self::RootMissing => "filesystem helper root is missing",
            Self::RootNotDirectory => "filesystem helper root is not a directory",
            Self::RootsSame => "filesystem helper roots must differ",
            Self::RootsNested => "filesystem helper roots must not be nested",
            Self::RootOpenFailed => "filesystem helper root cannot be opened",
            Self::QuotaInvalid => "FS_BACKUP_QUOTA_BYTES is invalid",
            Self::MinFreeInvalid => "MIN_FREE_DISK_MB is invalid",
        }
    }
}

#[derive(Clone)]
pub struct Roots {
    pub data_root: Arc<File>,
    pub backup_root: Arc<File>,
    pub data_root_path: PathBuf,
    pub backup_root_path: PathBuf,
}

#[derive(Clone)]
pub struct Config {
    pub bind: SocketAddr,
    pub token_digest: [u8; 32],
    pub roots: Roots,
    pub backup_quota_bytes: u64,
    pub min_free_disk_mb: u64,
}

impl Config {
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_values(
            env::var("FS_HELPER_BIND").ok(),
            env::var("FS_DATA_ROOT").ok(),
            env::var("FS_BACKUP_ROOT").ok(),
            env::var("FS_HELPER_SECRET_FILE").ok(),
            env::var("FS_BACKUP_QUOTA_BYTES").ok(),
            env::var("MIN_FREE_DISK_MB").ok(),
        )
    }

    fn from_values(
        bind_value: Option<String>,
        data_value: Option<String>,
        backup_value: Option<String>,
        secret_value: Option<String>,
        quota_value: Option<String>,
        min_free_value: Option<String>,
    ) -> Result<Self, ConfigError> {
        let bind = bind_value
            .as_deref()
            .unwrap_or(DEFAULT_BIND)
            .parse::<SocketAddr>()
            .map_err(|_| ConfigError::InvalidBind)?;
        let data_root_path = PathBuf::from(data_value.as_deref().unwrap_or(DEFAULT_DATA_ROOT));
        let backup_root_path =
            PathBuf::from(backup_value.as_deref().unwrap_or(DEFAULT_BACKUP_ROOT));
        let secret_file = PathBuf::from(secret_value.as_deref().unwrap_or(DEFAULT_SECRET_FILE));

        validate_root(&data_root_path)?;
        validate_root(&backup_root_path)?;
        let data_identity =
            canonical_identity(&data_root_path).ok_or(ConfigError::RootOpenFailed)?;
        let backup_identity =
            canonical_identity(&backup_root_path).ok_or(ConfigError::RootOpenFailed)?;
        if data_identity == backup_identity {
            return Err(ConfigError::RootsSame);
        }
        if data_identity.starts_with(&backup_identity)
            || backup_identity.starts_with(&data_identity)
        {
            return Err(ConfigError::RootsNested);
        }

        let raw_secret = fs::read(&secret_file).map_err(|_| ConfigError::SecretMissing)?;
        if raw_secret.len() > MAX_SECRET_BYTES {
            return Err(ConfigError::SecretTooLarge);
        }
        let secret = trim_one_trailing_newline(raw_secret);
        if secret.is_empty() {
            return Err(ConfigError::SecretInvalid);
        }
        let token_digest: [u8; 32] = Sha256::digest(secret).into();
        let backup_quota_bytes = parse_positive_canonical_u64(quota_value.as_deref())
            .ok_or(ConfigError::QuotaInvalid)?;
        let min_free_disk_mb =
            parse_non_negative_canonical_u64(min_free_value.as_deref().unwrap_or("1024"))
                .ok_or(ConfigError::MinFreeInvalid)?;

        let data_root = File::open(&data_root_path).map_err(|_| ConfigError::RootOpenFailed)?;
        let backup_root = File::open(&backup_root_path).map_err(|_| ConfigError::RootOpenFailed)?;

        Ok(Self {
            bind,
            token_digest,
            roots: Roots {
                data_root: Arc::new(data_root),
                backup_root: Arc::new(backup_root),
                data_root_path,
                backup_root_path,
            },
            backup_quota_bytes,
            min_free_disk_mb,
        })
    }
}

fn trim_one_trailing_newline(mut bytes: Vec<u8>) -> Vec<u8> {
    if bytes.last() == Some(&b'\n') {
        bytes.pop();
    }
    bytes
}

fn parse_positive_canonical_u64(value: Option<&str>) -> Option<u64> {
    let value = value?;
    if value.is_empty() || (value != "0" && value.starts_with('0')) {
        return None;
    }
    if !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let parsed = value.parse::<u64>().ok()?;
    if parsed == 0 {
        None
    } else {
        Some(parsed)
    }
}

fn parse_non_negative_canonical_u64(value: &str) -> Option<u64> {
    if value.is_empty() || (value != "0" && value.starts_with('0')) {
        return None;
    }
    if !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse::<u64>().ok()
}

fn validate_root(path: &Path) -> Result<(), ConfigError> {
    let metadata = fs::metadata(path).map_err(|_| ConfigError::RootMissing)?;
    if !metadata.is_dir() {
        return Err(ConfigError::RootNotDirectory);
    }
    Ok(())
}

fn canonical_identity(path: &Path) -> Option<PathBuf> {
    fs::canonicalize(path).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    struct Fixture {
        root: PathBuf,
        data: PathBuf,
        backups: PathBuf,
        secret: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let root =
                env::temp_dir().join(format!("fs-helper-config-{}-{id}", std::process::id()));
            let data = root.join("data");
            let backups = root.join("backups");
            let secret = root.join("token");
            fs::create_dir_all(&data).expect("data fixture");
            fs::create_dir_all(&backups).expect("backup fixture");
            let mut file = fs::File::create(&secret).expect("secret fixture");
            file.write_all(b"a-valid-test-token\n")
                .expect("secret write");
            fs::set_permissions(&secret, fs::Permissions::from_mode(0o600)).expect("secret mode");
            Self {
                root,
                data,
                backups,
                secret,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn trims_only_one_trailing_newline() {
        assert_eq!(trim_one_trailing_newline(b"token\n".to_vec()), b"token");
        assert_eq!(trim_one_trailing_newline(b"token\n\n".to_vec()), b"token\n");
        assert_eq!(trim_one_trailing_newline(b"token".to_vec()), b"token");
    }

    #[test]
    fn rejects_missing_roots_and_equal_roots() {
        let missing = env::temp_dir().join(format!("fs-helper-missing-{}", std::process::id()));
        assert_eq!(
            validate_root(&missing).unwrap_err(),
            ConfigError::RootMissing
        );

        let fixture = Fixture::new();
        let result = Config::from_values(
            Some("127.0.0.1:8091".to_string()),
            Some(fixture.data.to_string_lossy().into_owned()),
            Some(fixture.data.to_string_lossy().into_owned()),
            Some(fixture.secret.to_string_lossy().into_owned()),
            Some("1000000".to_string()),
            Some("0".to_string()),
        );
        assert!(matches!(result, Err(ConfigError::RootsSame)));
    }

    #[test]
    fn rejects_nested_roots_in_both_directions() {
        let fixture = Fixture::new();
        let nested_data = fixture.root.join("data/nested");
        fs::create_dir_all(&nested_data).expect("nested data");
        let result = Config::from_values(
            Some("127.0.0.1:8091".to_string()),
            Some(nested_data.to_string_lossy().into_owned()),
            Some(fixture.root.join("data").to_string_lossy().into_owned()),
            Some(fixture.secret.to_string_lossy().into_owned()),
            Some("1000000".to_string()),
            Some("0".to_string()),
        );
        assert!(matches!(result, Err(ConfigError::RootsNested)));
        let reverse = Config::from_values(
            Some("127.0.0.1:8091".to_string()),
            Some(fixture.root.join("data").to_string_lossy().into_owned()),
            Some(nested_data.to_string_lossy().into_owned()),
            Some(fixture.secret.to_string_lossy().into_owned()),
            Some("1000000".to_string()),
            Some("0".to_string()),
        );
        assert!(matches!(reverse, Err(ConfigError::RootsNested)));
    }

    #[test]
    fn accepts_the_three_default_roots_with_a_secret_file() {
        let fixture = Fixture::new();
        let config = Config::from_values(
            Some("127.0.0.1:8091".to_string()),
            Some(fixture.data.to_string_lossy().into_owned()),
            Some(fixture.backups.to_string_lossy().into_owned()),
            Some(fixture.secret.to_string_lossy().into_owned()),
            Some("1000000".to_string()),
            Some("0".to_string()),
        )
        .expect("valid config");
        assert_eq!(config.bind.port(), 8091);
        assert_ne!(config.token_digest, [0_u8; 32]);
    }
}
