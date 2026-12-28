//! Bounded host disk/inode and project usage probe for Item 14 (design §4).
//!
//! One-shot mode (`storage-probe`): measures the host free bytes/free inodes
//! of the filesystem that holds the extension state root and the used
//! bytes/inodes of the enrolled project (the per-server private store plus the
//! profile loader tree), without writing anything. It never follows symlinks,
//! never opens files and never mutates either tree. Output is one bounded JSON
//! receipt line (or a typed refusal) with no paths.
//!
//! The counters source is injectable so the unsupported-filesystem branch and
//! the refusal matrix are unit-testable without a real quota-mounted volume.

use std::ffi::CString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::protocol::is_canonical_uuid_v4;

pub const POLICY: &str = "extensions-storage-probe-v1";
pub const STATE_ROOT_DEFAULT: &str = "/state";
pub const LOADER_ROOT_DEFAULT: &str = "/loader";
/// Bounded walk cap: a tree larger than this is refused, never silently truncated.
pub const MAX_TREE_ENTRIES: u64 = 65_536;
pub const DEFAULT_DEADLINE_SECONDS: u64 = 25;
pub const MAX_DEADLINE_SECONDS: u64 = 30;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageProbeRefusal {
    InvalidRequest,
    StateUnavailable,
    LoaderUnavailable,
    /// The filesystem cannot report the counters it was asked for (design §4).
    CountersUnsupported,
    StatfsFailed,
    UnsafeEntry,
    EntryLimit,
    ReadFailed,
    ScanTimeout,
}

impl StorageProbeRefusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidRequest => "INVALID_REQUEST",
            Self::StateUnavailable => "STATE_UNAVAILABLE",
            Self::LoaderUnavailable => "LOADER_UNAVAILABLE",
            Self::CountersUnsupported => "COUNTERS_UNSUPPORTED",
            Self::StatfsFailed => "STATFS_FAILED",
            Self::UnsafeEntry => "UNSAFE_ENTRY",
            Self::EntryLimit => "ENTRY_LIMIT",
            Self::ReadFailed => "READ_FAILED",
            Self::ScanTimeout => "SCAN_TIMEOUT",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeRequest {
    pub policy: String,
    pub server_id: String,
    pub state_root: PathBuf,
    pub loader_root: PathBuf,
    pub deadline_seconds: u64,
}

/// Raw `statvfs` view of the host filesystem counters (design §4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FsStat {
    pub fragment_size: u64,
    pub blocks: u64,
    pub blocks_available: u64,
    pub files: u64,
    pub files_available: u64,
}

/// Why the host counters source could not answer the `statvfs(3)` call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StatfsError;

/// Injectable host counters source: the real one calls `statvfs(3)`.
pub trait HostFsCounters {
    fn statfs(&self, path: &Path) -> Result<FsStat, StatfsError>;
}

#[derive(Debug, Clone, Copy)]
pub struct RealHostFsCounters;

impl HostFsCounters for RealHostFsCounters {
    fn statfs(&self, path: &Path) -> Result<FsStat, StatfsError> {
        let raw = path.as_os_str().as_encoded_bytes();
        let c_path = CString::new(raw).map_err(|_| StatfsError)?;
        let mut stat = unsafe { std::mem::zeroed::<libc::statvfs>() };
        // SAFETY: c_path is a valid NUL-terminated path and stat is a valid
        // out-parameter owned by this frame.
        let result = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
        if result != 0 {
            return Err(StatfsError);
        }
        Ok(FsStat {
            fragment_size: stat.f_frsize,
            blocks: stat.f_blocks,
            blocks_available: stat.f_bavail,
            files: stat.f_files,
            files_available: stat.f_favail,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostCounters {
    pub free_bytes: u64,
    pub free_inodes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TreeUsage {
    pub bytes: u64,
    pub inodes: u64,
    pub top_level_entries: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProbeOutcome {
    pub host_free_bytes: u64,
    pub host_free_inodes: u64,
    pub project_used_bytes: u64,
    pub project_used_inodes: u64,
    pub loader_entries: u64,
}

fn parse_deadline_seconds(raw: Option<String>) -> u64 {
    raw.and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0 && *value <= MAX_DEADLINE_SECONDS)
        .unwrap_or(DEFAULT_DEADLINE_SECONDS)
}

fn parse_root(raw: Option<String>, default: &str, name: &str) -> Result<PathBuf, String> {
    let value = raw.unwrap_or_else(|| default.to_string());
    if value.is_empty()
        || !value.starts_with('/')
        || value == "/"
        || value.ends_with('/')
        || value.split('/').any(|part| part == "." || part == "..")
    {
        return Err(format!("{name} is invalid"));
    }
    Ok(PathBuf::from(value))
}

pub fn parse_request(env: &dyn Fn(&str) -> Option<String>) -> Result<ProbeRequest, String> {
    let policy = env("FS_STORAGE_PROBE_POLICY").unwrap_or_default();
    if policy != POLICY {
        return Err("FS_STORAGE_PROBE_POLICY is invalid".to_string());
    }
    let server_id = env("FS_STORAGE_PROBE_SERVER_ID").unwrap_or_default();
    if !is_canonical_uuid_v4(&server_id) {
        return Err("FS_STORAGE_PROBE_SERVER_ID is invalid".to_string());
    }
    let state_root = parse_root(
        env("FS_STORAGE_PROBE_STATE_ROOT"),
        STATE_ROOT_DEFAULT,
        "FS_STORAGE_PROBE_STATE_ROOT",
    )?;
    let loader_root = parse_root(
        env("FS_STORAGE_PROBE_LOADER_ROOT"),
        LOADER_ROOT_DEFAULT,
        "FS_STORAGE_PROBE_LOADER_ROOT",
    )?;
    let deadline_seconds = parse_deadline_seconds(env("FS_STORAGE_PROBE_DEADLINE_SECONDS"));
    Ok(ProbeRequest {
        policy,
        server_id,
        state_root,
        loader_root,
        deadline_seconds,
    })
}

/// Host free bytes/inodes. A filesystem that reports zero-sized fragments, zero
/// blocks or an unknown inode table cannot answer the floor question: it is a
/// refusal, never an "assume ok".
pub fn host_counters(
    source: &dyn HostFsCounters,
    root: &Path,
) -> Result<HostCounters, StorageProbeRefusal> {
    let stat = source
        .statfs(root)
        .map_err(|_| StorageProbeRefusal::StatfsFailed)?;
    if stat.fragment_size == 0 || stat.blocks == 0 || stat.files == 0 {
        return Err(StorageProbeRefusal::CountersUnsupported);
    }
    Ok(HostCounters {
        free_bytes: stat.blocks_available.saturating_mul(stat.fragment_size),
        free_inodes: stat.files_available,
    })
}

/// Bounded recursive usage of one tree. Every file and directory entry counts
/// as an inode (pending, retained, displaced and orphan files all count);
/// symlinks and special files refuse the measurement.
pub fn tree_usage(
    root: &Path,
    missing: StorageProbeRefusal,
    max_entries: u64,
    deadline: Instant,
) -> Result<TreeUsage, StorageProbeRefusal> {
    let root_meta = fs::symlink_metadata(root).map_err(|_| missing)?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return Err(StorageProbeRefusal::UnsafeEntry);
    }
    let mut usage = TreeUsage::default();
    let mut stack = vec![root.to_path_buf()];
    while let Some(directory) = stack.pop() {
        if Instant::now() > deadline {
            return Err(StorageProbeRefusal::ScanTimeout);
        }
        let iterator = fs::read_dir(&directory).map_err(|_| StorageProbeRefusal::ReadFailed)?;
        for entry in iterator {
            if Instant::now() > deadline {
                return Err(StorageProbeRefusal::ScanTimeout);
            }
            let entry = entry.map_err(|_| StorageProbeRefusal::ReadFailed)?;
            if usage.inodes >= max_entries {
                return Err(StorageProbeRefusal::EntryLimit);
            }
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|_| StorageProbeRefusal::ReadFailed)?;
            usage.inodes = usage.inodes.saturating_add(1);
            if directory == root {
                usage.top_level_entries = usage.top_level_entries.saturating_add(1);
            }
            if meta.file_type().is_symlink() {
                return Err(StorageProbeRefusal::UnsafeEntry);
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                usage.bytes = usage.bytes.saturating_add(meta.len());
            } else {
                return Err(StorageProbeRefusal::UnsafeEntry);
            }
        }
    }
    Ok(usage)
}

/// The per-server store subtree under the verified state root: a missing leaf
/// is a legitimate empty store (design §3), any other error is unavailable.
fn optional_state_usage(leaf: &Path, deadline: Instant) -> Result<TreeUsage, StorageProbeRefusal> {
    match fs::symlink_metadata(leaf) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(TreeUsage::default()),
        Err(_) => Err(StorageProbeRefusal::StateUnavailable),
        Ok(_) => tree_usage(
            leaf,
            StorageProbeRefusal::StateUnavailable,
            MAX_TREE_ENTRIES,
            deadline,
        ),
    }
}

pub fn run_with(
    request: &ProbeRequest,
    counters: &dyn HostFsCounters,
) -> Result<ProbeOutcome, StorageProbeRefusal> {
    if request.policy != POLICY
        || request.deadline_seconds == 0
        || request.deadline_seconds > MAX_DEADLINE_SECONDS
        || !is_canonical_uuid_v4(&request.server_id)
    {
        return Err(StorageProbeRefusal::InvalidRequest);
    }
    let deadline = Instant::now() + Duration::from_secs(request.deadline_seconds);
    let host = host_counters(counters, &request.state_root)?;
    let state = optional_state_usage(&request.state_root.join(&request.server_id), deadline)?;
    let loader = tree_usage(
        &request.loader_root,
        StorageProbeRefusal::LoaderUnavailable,
        MAX_TREE_ENTRIES,
        deadline,
    )?;
    Ok(ProbeOutcome {
        host_free_bytes: host.free_bytes,
        host_free_inodes: host.free_inodes,
        project_used_bytes: state.bytes.saturating_add(loader.bytes),
        project_used_inodes: state.inodes.saturating_add(loader.inodes),
        loader_entries: loader.top_level_entries,
    })
}

pub fn run(request: &ProbeRequest) -> Result<ProbeOutcome, StorageProbeRefusal> {
    run_with(request, &RealHostFsCounters)
}

pub fn receipt_ok_json(request: &ProbeRequest, outcome: &ProbeOutcome) -> Result<String, String> {
    serde_json::to_string(&serde_json::json!({
        "version": 1,
        "status": "OK",
        "policy": request.policy,
        "serverId": request.server_id,
        "hostFreeBytes": outcome.host_free_bytes,
        "hostFreeInodes": outcome.host_free_inodes,
        "projectUsedBytes": outcome.project_used_bytes,
        "projectUsedInodes": outcome.project_used_inodes,
        "loaderEntries": outcome.loader_entries,
    }))
    .map_err(|_| "storage-probe receipt serialization failed".to_string())
}

pub fn refusal_json(reason: StorageProbeRefusal) -> String {
    format!(
        "{{\"version\":1,\"status\":\"REFUSED\",\"reason\":\"{}\"}}",
        reason.code()
    )
}

/// CLI entry point: 0 ok, 1 typed refusal, 2 usage/configuration refusal.
pub fn run_cli(args: &[String], env: &dyn Fn(&str) -> Option<String>, euid: u32, egid: u32) -> i32 {
    if !args.is_empty() {
        eprintln!("storage-probe mode takes no arguments");
        return 2;
    }
    if euid != 1000 || egid != 1000 {
        eprintln!("storage-probe mode requires uid:gid 1000:1000");
        return 2;
    }
    let request = match parse_request(env) {
        Ok(value) => value,
        Err(message) => {
            eprintln!("storage-probe configuration error: {message}");
            return 2;
        }
    };
    match run(&request) {
        Ok(outcome) => match receipt_ok_json(&request, &outcome) {
            Ok(line) => {
                println!("{line}");
                0
            }
            Err(_) => {
                eprintln!("storage-probe receipt serialization failed");
                2
            }
        },
        Err(refusal) => {
            println!("{}", refusal_json(refusal));
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    struct Fixture {
        root: PathBuf,
        state_root: PathBuf,
        loader_root: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let root =
                std::env::temp_dir().join(format!("fs-helper-storage-{}-{id}", std::process::id()));
            let state_root = root.join("state");
            let loader_root = root.join("loader");
            fs::create_dir_all(state_root.join("11111111-1111-4111-8111-111111111111/packages"))
                .expect("state");
            fs::create_dir_all(&loader_root).expect("loader");
            Self {
                root,
                state_root,
                loader_root,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    const SERVER_ID: &str = "11111111-1111-4111-8111-111111111111";

    fn request(state_root: &Path, loader_root: &Path) -> ProbeRequest {
        ProbeRequest {
            policy: POLICY.to_string(),
            server_id: SERVER_ID.to_string(),
            state_root: state_root.to_path_buf(),
            loader_root: loader_root.to_path_buf(),
            deadline_seconds: DEFAULT_DEADLINE_SECONDS,
        }
    }

    struct FixedCounters(FsStat);

    impl HostFsCounters for FixedCounters {
        fn statfs(&self, _path: &Path) -> Result<FsStat, StatfsError> {
            Ok(self.0)
        }
    }

    struct FailingCounters;

    impl HostFsCounters for FailingCounters {
        fn statfs(&self, _path: &Path) -> Result<FsStat, StatfsError> {
            Err(StatfsError)
        }
    }

    const OK_STAT: FsStat = FsStat {
        fragment_size: 4096,
        blocks: 1_000_000,
        blocks_available: 262_144,
        files: 1_048_576,
        files_available: 4_096,
    };

    fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: Vec<(String, String)> = pairs
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect();
        move |name: &str| {
            map.iter()
                .rev()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.clone())
        }
    }

    #[test]
    fn parse_request_accepts_the_canonical_shape_and_refuses_bad_input() {
        let env = env_of(&[
            ("FS_STORAGE_PROBE_POLICY", POLICY),
            ("FS_STORAGE_PROBE_SERVER_ID", SERVER_ID),
            ("FS_STORAGE_PROBE_STATE_ROOT", "/states"),
            ("FS_STORAGE_PROBE_LOADER_ROOT", "/loader"),
            ("FS_STORAGE_PROBE_DEADLINE_SECONDS", "25"),
        ]);
        let parsed = parse_request(&env).expect("request");
        assert_eq!(parsed.state_root, PathBuf::from("/states"));
        assert_eq!(parsed.deadline_seconds, 25);
        for (key, value) in [
            ("FS_STORAGE_PROBE_POLICY", "other-policy"),
            ("FS_STORAGE_PROBE_SERVER_ID", "not-a-uuid"),
            ("FS_STORAGE_PROBE_STATE_ROOT", "relative"),
            ("FS_STORAGE_PROBE_STATE_ROOT", "/state/../etc"),
            ("FS_STORAGE_PROBE_LOADER_ROOT", "/loader/"),
        ] {
            let bad = env_of(&[
                ("FS_STORAGE_PROBE_POLICY", POLICY),
                ("FS_STORAGE_PROBE_SERVER_ID", SERVER_ID),
                (key, value),
            ]);
            assert!(
                parse_request(&bad).is_err(),
                "{key}={value} must be refused"
            );
        }
    }

    #[test]
    fn host_counters_report_free_bytes_and_inodes() {
        let counters = host_counters(&FixedCounters(OK_STAT), Path::new("/state")).expect("ok");
        assert_eq!(counters.free_bytes, 262_144 * 4096);
        assert_eq!(counters.free_inodes, 4_096);
    }

    #[test]
    fn unsupported_filesystem_fails_closed_with_a_distinct_reason() {
        let no_inodes = FsStat {
            files: 0,
            files_available: 0,
            ..OK_STAT
        };
        assert_eq!(
            host_counters(&FixedCounters(no_inodes), Path::new("/state")).unwrap_err(),
            StorageProbeRefusal::CountersUnsupported
        );
        let zero_fragment = FsStat {
            fragment_size: 0,
            ..OK_STAT
        };
        assert_eq!(
            host_counters(&FixedCounters(zero_fragment), Path::new("/state")).unwrap_err(),
            StorageProbeRefusal::CountersUnsupported
        );
        assert_eq!(
            host_counters(&FailingCounters, Path::new("/state")).unwrap_err(),
            StorageProbeRefusal::StatfsFailed
        );
        assert_eq!(
            StorageProbeRefusal::CountersUnsupported.code(),
            "COUNTERS_UNSUPPORTED"
        );
    }

    #[test]
    fn tree_usage_counts_bytes_inodes_and_top_level_entries() {
        let fixture = Fixture::new();
        fs::write(fixture.loader_root.join("mp-a.jar"), b"1234").expect("a");
        fs::write(fixture.loader_root.join("mp-b.jar"), b"12").expect("b");
        fs::create_dir(fixture.loader_root.join("sub")).expect("sub");
        fs::write(fixture.loader_root.join("sub/c.bin"), b"123").expect("c");
        let usage = tree_usage(
            &fixture.loader_root,
            StorageProbeRefusal::LoaderUnavailable,
            MAX_TREE_ENTRIES,
            Instant::now() + Duration::from_secs(5),
        )
        .expect("usage");
        assert_eq!(usage.bytes, 9);
        assert_eq!(usage.inodes, 4);
        assert_eq!(usage.top_level_entries, 3);
    }

    #[test]
    fn tree_usage_refuses_symlinks_entry_cap_and_missing_roots() {
        let fixture = Fixture::new();
        symlink("/etc/passwd", fixture.loader_root.join("link")).expect("link");
        assert_eq!(
            tree_usage(
                &fixture.loader_root,
                StorageProbeRefusal::LoaderUnavailable,
                MAX_TREE_ENTRIES,
                Instant::now() + Duration::from_secs(5),
            )
            .unwrap_err(),
            StorageProbeRefusal::UnsafeEntry
        );
        fs::remove_file(fixture.loader_root.join("link")).expect("unlink");
        fs::write(fixture.loader_root.join("one"), b"1").expect("one");
        fs::write(fixture.loader_root.join("two"), b"2").expect("two");
        assert_eq!(
            tree_usage(
                &fixture.loader_root,
                StorageProbeRefusal::LoaderUnavailable,
                1,
                Instant::now() + Duration::from_secs(5),
            )
            .unwrap_err(),
            StorageProbeRefusal::EntryLimit
        );
        assert_eq!(
            tree_usage(
                &fixture.root.join("absent"),
                StorageProbeRefusal::LoaderUnavailable,
                MAX_TREE_ENTRIES,
                Instant::now() + Duration::from_secs(5),
            )
            .unwrap_err(),
            StorageProbeRefusal::LoaderUnavailable
        );
    }

    #[test]
    fn run_with_measures_the_project_across_store_and_loader() {
        let fixture = Fixture::new();
        let store_leaf = fixture
            .state_root
            .join(SERVER_ID)
            .join("packages/mp-a/jar.bin");
        fs::create_dir_all(store_leaf.parent().expect("parent")).expect("store dir");
        fs::write(&store_leaf, b"0123456789").expect("store file");
        fs::write(fixture.loader_root.join("mp-a.jar"), b"123456").expect("loader file");
        let outcome = run_with(
            &request(&fixture.state_root, &fixture.loader_root),
            &FixedCounters(OK_STAT),
        )
        .expect("outcome");
        assert_eq!(outcome.host_free_bytes, 262_144 * 4096);
        assert_eq!(outcome.host_free_inodes, 4_096);
        assert_eq!(outcome.project_used_bytes, 16);
        // State leaf: packages + mp-a + jar.bin (3); loader: mp-a.jar (1).
        assert_eq!(outcome.project_used_inodes, 4);
        assert_eq!(outcome.loader_entries, 1);
    }

    #[test]
    fn run_with_accepts_an_empty_store_and_refuses_a_missing_loader() {
        let fixture = Fixture::new();
        fs::remove_dir_all(fixture.state_root.join(SERVER_ID)).expect("drop store");
        let empty = run_with(
            &request(&fixture.state_root, &fixture.loader_root),
            &FixedCounters(OK_STAT),
        )
        .expect("empty store");
        assert_eq!(empty.project_used_bytes, 0);
        assert_eq!(empty.project_used_inodes, 0);
        let missing_loader = run_with(
            &request(&fixture.state_root, &fixture.root.join("absent")),
            &FixedCounters(OK_STAT),
        )
        .unwrap_err();
        assert_eq!(missing_loader, StorageProbeRefusal::LoaderUnavailable);
        let unsupported = run_with(
            &request(&fixture.state_root, &fixture.loader_root),
            &FixedCounters(FsStat {
                files: 0,
                ..OK_STAT
            }),
        )
        .unwrap_err();
        assert_eq!(unsupported, StorageProbeRefusal::CountersUnsupported);
    }

    #[test]
    fn receipt_and_refusal_lines_are_exact_and_path_free() {
        let fixture = Fixture::new();
        fs::write(fixture.loader_root.join("mp-a.jar"), b"1234").expect("leaf");
        let parsed = request(&fixture.state_root, &fixture.loader_root);
        let outcome = run_with(&parsed, &FixedCounters(OK_STAT)).expect("outcome");
        let receipt = receipt_ok_json(&parsed, &outcome).expect("receipt");
        assert_eq!(
            receipt,
            format!(
                "{{\"hostFreeBytes\":{},\"hostFreeInodes\":4096,\"loaderEntries\":1,\
                 \"policy\":\"extensions-storage-probe-v1\",\"projectUsedBytes\":4,\
                 \"projectUsedInodes\":2,\"serverId\":\"{SERVER_ID}\",\"status\":\"OK\",\
                 \"version\":1}}",
                OK_STAT.blocks_available * OK_STAT.fragment_size
            )
        );
        assert!(!receipt.contains('/'));
        assert_eq!(
            refusal_json(StorageProbeRefusal::EntryLimit),
            "{\"version\":1,\"status\":\"REFUSED\",\"reason\":\"ENTRY_LIMIT\"}"
        );
    }

    #[test]
    fn run_cli_refusal_and_usage_exit_codes() {
        let fixture = Fixture::new();
        let ok_env = env_of(&[
            ("FS_STORAGE_PROBE_POLICY", POLICY),
            ("FS_STORAGE_PROBE_SERVER_ID", SERVER_ID),
            (
                "FS_STORAGE_PROBE_STATE_ROOT",
                fixture.state_root.to_str().expect("path"),
            ),
            (
                "FS_STORAGE_PROBE_LOADER_ROOT",
                fixture.loader_root.to_str().expect("path"),
            ),
        ]);
        // uid gate refuses before any measurement.
        assert_eq!(run_cli(&[], &ok_env, 0, 0), 2);
        assert_eq!(run_cli(&["extra".to_string()], &ok_env, 1000, 1000), 2);
        assert_eq!(run_cli(&[], &env_of(&[]), 1000, 1000), 2);
        // A missing loader tree is a typed refusal, not a success.
        let missing_env = env_of(&[
            ("FS_STORAGE_PROBE_POLICY", POLICY),
            ("FS_STORAGE_PROBE_SERVER_ID", SERVER_ID),
            (
                "FS_STORAGE_PROBE_STATE_ROOT",
                fixture.state_root.to_str().expect("path"),
            ),
            (
                "FS_STORAGE_PROBE_LOADER_ROOT",
                fixture.root.join("absent").to_str().expect("path"),
            ),
        ]);
        assert_eq!(run_cli(&[], &missing_env, 1000, 1000), 1);
    }
}
