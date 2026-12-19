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
    RootOpenFailed,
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
            Self::RootOpenFailed => "filesystem helper root cannot be opened",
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
}

impl Config {
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_values(
            env::var("FS_HELPER_BIND").ok(),
            env::var("FS_DATA_ROOT").ok(),
            env::var("FS_BACKUP_ROOT").ok(),
            env::var("FS_HELPER_SECRET_FILE").ok(),
        )
    }

    fn from_values(
        bind_value: Option<String>,
        data_value: Option<String>,
        backup_value: Option<String>,
        secret_value: Option<String>,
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
        if canonical_identity(&data_root_path) == canonical_identity(&backup_root_path) {
            return Err(ConfigError::RootsSame);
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
        })
    }
}

fn trim_one_trailing_newline(mut bytes: Vec<u8>) -> Vec<u8> {
    if bytes.last() == Some(&b'\n') {
        bytes.pop();
    }
    bytes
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
        );
        assert!(matches!(result, Err(ConfigError::RootsSame)));
    }

    #[test]
    fn accepts_the_three_default_roots_with_a_secret_file() {
        let fixture = Fixture::new();
        let config = Config::from_values(
            Some("127.0.0.1:8091".to_string()),
            Some(fixture.data.to_string_lossy().into_owned()),
            Some(fixture.backups.to_string_lossy().into_owned()),
            Some(fixture.secret.to_string_lossy().into_owned()),
        )
        .expect("valid config");
        assert_eq!(config.bind.port(), 8091);
        assert_ne!(config.token_digest, [0_u8; 32]);
    }
}
