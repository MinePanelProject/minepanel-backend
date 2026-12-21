use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::protocol::is_canonical_uuid_v4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostError {
    ArgsInvalid,
    IdsInvalid,
    PidInvalid,
    PidfdUnavailable,
    ProcRootUnavailable,
    TargetMissing,
    IdentityMismatch,
    SentinelMismatch,
    ProcessChanged,
    BootIdMismatch,
    ProofWriteFailed,
}

impl HostError {
    pub fn code(self) -> &'static str {
        match self {
            Self::ArgsInvalid => "ARGS_INVALID",
            Self::IdsInvalid => "IDS_INVALID",
            Self::PidInvalid => "PID_INVALID",
            Self::PidfdUnavailable => "PIDFD_UNAVAILABLE",
            Self::ProcRootUnavailable => "PROC_ROOT_UNAVAILABLE",
            Self::TargetMissing => "TARGET_MISSING",
            Self::IdentityMismatch => "IDENTITY_MISMATCH",
            Self::SentinelMismatch => "SENTINEL_MISMATCH",
            Self::ProcessChanged => "PROCESS_CHANGED",
            Self::BootIdMismatch => "BOOT_ID_MISMATCH",
            Self::ProofWriteFailed => "PROOF_WRITE_FAILED",
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct HostBootProof {
    pub version: u8,
    pub deployment_id: String,
    pub boot_id: String,
    pub restore_id: String,
    pub server_id: String,
    pub attempt: u64,
    pub pid: u32,
    pub started_at: String,
    pub pid_start_time: u64,
    pub device: u64,
    pub inode: u64,
    pub sentinel: String,
    pub sentinel_inode: u64,
    pub checked_at: String,
    pub receipt_sha256: String,
}

pub struct HostVerifyRequest {
    pub pid: u32,
    pub server_id: String,
    pub restore_id: String,
    pub attempt: u64,
    pub data_root: PathBuf,
    pub expected_device: u64,
    pub expected_inode: u64,
    pub sentinel: String,
    pub sentinel_inode: u64,
    pub deployment_id: String,
    pub boot_id: String,
    pub started_at: String,
}

pub fn verify(request: &HostVerifyRequest) -> Result<HostBootProof, HostError> {
    if !is_canonical_uuid_v4(&request.restore_id)
        || !is_canonical_uuid_v4(&request.server_id)
        || request.attempt == 0
        || request.pid == 0
        || request.deployment_id.is_empty()
        || request.boot_id.is_empty()
        || request.started_at.is_empty()
        || request.sentinel != format!("{}{}", crate::agent::SENTINEL_PREFIX, request.restore_id)
    {
        return Err(HostError::IdsInvalid);
    }
    if let Some(current) = current_boot_id() {
        if current != request.boot_id {
            return Err(HostError::BootIdMismatch);
        }
    }
    let pidfd = open_pidfd(request.pid).ok_or(HostError::PidfdUnavailable)?;
    let start_time = read_start_time(request.pid).ok_or(HostError::PidInvalid)?;
    let proc_root = PathBuf::from(format!("/proc/{}/root", request.pid));
    let proc_meta = fs::metadata(&proc_root).map_err(|_| HostError::ProcRootUnavailable)?;
    if !proc_meta.is_dir() {
        return Err(HostError::ProcRootUnavailable);
    }
    let relative_root = request
        .data_root
        .strip_prefix("/")
        .map_err(|_| HostError::TargetMissing)?;
    let server = proc_root.join(relative_root).join(&request.server_id);
    let meta = fs::symlink_metadata(&server).map_err(|_| HostError::TargetMissing)?;
    if meta.dev() != request.expected_device || meta.ino() != request.expected_inode {
        eprintln!(
            "identity mismatch server={} expected_dev={} expected_ino={} observed_dev={} observed_ino={}",
            server.display(),
            request.expected_device,
            request.expected_inode,
            meta.dev(),
            meta.ino()
        );
        return Err(HostError::IdentityMismatch);
    }
    let sentinel = server.join(&request.sentinel);
    let sentinel_meta = fs::symlink_metadata(&sentinel).map_err(|_| HostError::SentinelMismatch)?;
    if sentinel_meta.ino() != request.sentinel_inode || sentinel_meta.file_type().is_symlink() {
        eprintln!(
            "sentinel mismatch path={} expected_ino={} observed_ino={} symlink={}",
            sentinel.display(),
            request.sentinel_inode,
            sentinel_meta.ino(),
            sentinel_meta.file_type().is_symlink()
        );
        return Err(HostError::SentinelMismatch);
    }
    if read_start_time(request.pid) != Some(start_time) || !pidfd_alive(&pidfd, request.pid) {
        return Err(HostError::ProcessChanged);
    }
    let checked_at = iso_now();
    let mut proof = HostBootProof {
        version: 1,
        deployment_id: request.deployment_id.clone(),
        boot_id: request.boot_id.clone(),
        restore_id: request.restore_id.clone(),
        server_id: request.server_id.clone(),
        attempt: request.attempt,
        pid: request.pid,
        started_at: request.started_at.clone(),
        pid_start_time: start_time,
        device: meta.dev(),
        inode: meta.ino(),
        sentinel: request.sentinel.clone(),
        sentinel_inode: sentinel_meta.ino(),
        checked_at,
        receipt_sha256: String::new(),
    };
    proof.receipt_sha256 = receipt_hash(&proof)?;
    Ok(proof)
}

pub fn write_receipt(directory: &Path, proof: &HostBootProof) -> Result<PathBuf, HostError> {
    let meta = fs::symlink_metadata(directory).map_err(|_| HostError::ProofWriteFailed)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(HostError::ProofWriteFailed);
    }
    let name = format!("boot-{}-{}.json", proof.restore_id, proof.attempt);
    let path = directory.join(&name);
    let temp = directory.join(format!(".{name}.tmp-{}", std::process::id()));
    let bytes = serde_json::to_vec(proof).map_err(|_| HostError::ProofWriteFailed)?;
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o644)
        .open(&temp)
        .map_err(|_| HostError::ProofWriteFailed)?;
    file.write_all(&bytes)
        .map_err(|_| HostError::ProofWriteFailed)?;
    file.sync_all().map_err(|_| HostError::ProofWriteFailed)?;
    drop(file);
    fs::rename(&temp, &path).map_err(|_| HostError::ProofWriteFailed)?;
    File::open(directory)
        .and_then(|directory| directory.sync_all())
        .map_err(|_| HostError::ProofWriteFailed)?;
    Ok(path)
}

fn receipt_hash(proof: &HostBootProof) -> Result<String, HostError> {
    let bytes = serde_json::to_vec(proof).map_err(|_| HostError::ProofWriteFailed)?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

fn open_pidfd(pid: u32) -> Option<OwnedFd> {
    // SAFETY: pidfd_open takes a numeric pid and zero flags; a non-negative
    // descriptor is immediately owned by this function.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd < 0 {
        None
    } else {
        // SAFETY: the syscall returned a fresh descriptor owned by this function.
        Some(unsafe { OwnedFd::from_raw_fd(fd as i32) })
    }
}

fn pidfd_alive(pidfd: &OwnedFd, pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    // SAFETY: pidfd is an owned, live descriptor; poll only checks readiness.
    let mut pollfd = libc::pollfd {
        fd: pidfd.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    let result = unsafe { libc::poll(&mut pollfd, 1, 0) };
    result == 0
}

fn read_start_time(pid: u32) -> Option<u64> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let end = stat.rfind(')')?;
    let rest: Vec<&str> = stat[end + 1..].split_whitespace().collect();
    rest.get(19)?.parse().ok()
}

fn current_boot_id() -> Option<String> {
    fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn iso_now() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0);
    format!("{seconds}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Child, Command};
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    struct Fixture {
        root: PathBuf,
        child: Child,
    }

    impl Fixture {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir()
                .join(format!("fs-helper-hostverify-{}-{id}", std::process::id()));
            fs::create_dir_all(root.join("11111111-1111-4111-8111-111111111111")).expect("server");
            let child = Command::new("sleep").arg("5").spawn().expect("child");
            Self { root, child }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn verifies_the_pinned_pid_root_and_sentinel_identity() {
        let fixture = Fixture::new();
        let sentinel = ".minepanel-restore-sentinel-33333333-3333-4333-8333-333333333333";
        let server = fixture.root.join("11111111-1111-4111-8111-111111111111");
        fs::write(server.join(sentinel), b"sentinel").expect("sentinel");
        let meta = fs::symlink_metadata(&server).expect("server meta");
        let sentinel_meta = fs::symlink_metadata(server.join(sentinel)).expect("sentinel meta");
        let request = HostVerifyRequest {
            pid: fixture.child.id(),
            server_id: "11111111-1111-4111-8111-111111111111".into(),
            restore_id: "33333333-3333-4333-8333-333333333333".into(),
            attempt: 1,
            data_root: fixture.root.clone(),
            expected_device: meta.dev(),
            expected_inode: meta.ino(),
            sentinel: sentinel.into(),
            sentinel_inode: sentinel_meta.ino(),
            deployment_id: "deployment".into(),
            boot_id: current_boot_id().unwrap_or_else(|| "boot".into()),
            started_at: "2026-12-20T00:00:00Z".into(),
        };
        let proof = verify(&request).expect("verify");
        assert_eq!(proof.started_at, request.started_at);
        assert_eq!(proof.inode, meta.ino());
        assert_eq!(proof.sentinel_inode, sentinel_meta.ino());
    }

    #[test]
    fn refuses_a_changed_sentinel_inode() {
        let fixture = Fixture::new();
        let sentinel = ".minepanel-restore-sentinel-33333333-3333-4333-8333-333333333333";
        let server = fixture.root.join("11111111-1111-4111-8111-111111111111");
        fs::write(server.join(sentinel), b"sentinel").expect("sentinel");
        let meta = fs::symlink_metadata(&server).expect("server meta");
        let request = HostVerifyRequest {
            pid: fixture.child.id(),
            server_id: "11111111-1111-4111-8111-111111111111".into(),
            restore_id: "33333333-3333-4333-8333-333333333333".into(),
            attempt: 1,
            data_root: fixture.root.clone(),
            expected_device: meta.dev(),
            expected_inode: meta.ino(),
            sentinel: sentinel.into(),
            sentinel_inode: 1,
            deployment_id: "deployment".into(),
            boot_id: current_boot_id().unwrap_or_else(|| "boot".into()),
            started_at: "2026-12-20T00:00:00Z".into(),
        };
        assert_eq!(verify(&request), Err(HostError::SentinelMismatch));
    }
}
