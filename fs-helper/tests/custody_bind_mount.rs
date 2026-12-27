//! Bind-mounted custody inbox leaf fixture (the real container mount topology).
//!
//! `unshare(CLONE_NEWUSER)` is refused with `EINVAL` from a multithreaded
//! process, and libtest runs every `#[test]` on a worker thread, so this proof
//! is a harness-less test binary: `main` re-executes itself and the child body
//! runs on the single main thread. The child reports a distinct
//! machine-checkable outcome (`verified`, or `skipped` carrying the refusal
//! errno). The parent accepts a skip ONLY after an independent fresh-process
//! capability probe also shows unprivileged user namespaces are unavailable in
//! this environment, and then prints an explicit loud
//! `SKIPPED: unprivileged-userns-unavailable (errno N)` line. Every other
//! outcome (probe works but the child skipped, a failed child, a missing
//! verified marker) fails the run, so the mount-topology proof can never be
//! green and vacuous.

use std::fs;
use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
use std::path::Path;
use std::process::Command;

use minepanel_fs_helper::custody::{run, CustodyRefusal};
use minepanel_fs_helper::paths::{open_beneath_with, RelativePath};

#[allow(dead_code)]
mod support;
use support::{mode_of, sha256_hex, Fixture, PAYLOAD, RELEASE_ID};

const CHILD_ENV: &str = "FS_HELPER_CUSTODY_BIND_MOUNT_CHILD";
const PROBE_ENV: &str = "FS_HELPER_CUSTODY_BIND_MOUNT_PROBE";
const VERIFIED_MARKER: &str = "bind-mount custody fixture: verified";
const SKIP_MARKER: &str = "bind-mount custody fixture: skipped:";
const FAILED_MARKER: &str = "bind-mount custody fixture: failed:";
const PROBE_PREFIX: &str = "bind-mount custody fixture probe:";
const KERNEL_STATE_UNAVAILABLE: &str = "userns-unavailable";
const KERNEL_STATE_OK: &str = "userns-ok";
const KERNEL_STATE_MAPPING_FAILED: &str = "userns-mapping-failed";
const SECOND_RELEASE_ID: &str = "77777777-7777-4777-8777-777777777777";
const SECOND_OPERATION_ID: &str = "88888888-8888-4888-8888-888888888888";

/// Why entering a private user+mount namespace failed.
enum NamespaceFailure {
    /// `unshare(CLONE_NEWUSER | CLONE_NEWNS)` was refused by the kernel.
    Unavailable(i32),
    /// The user namespace opened but an id mapping write failed.
    Mapping(i32),
}

/// Result of the parent's independent capability probe.
enum ProbeOutcome {
    NamespaceEntered,
    Unavailable(i32),
    Other(String),
}

fn main() {
    if std::env::var_os(PROBE_ENV).is_some() {
        probe_main();
        return;
    }
    if std::env::var_os(CHILD_ENV).is_some() {
        child_main();
        return;
    }
    parent_main();
}

fn parent_main() {
    let exe = std::env::current_exe().expect("current exe");
    let output = Command::new(&exe)
        .env(CHILD_ENV, "1")
        .output()
        .expect("spawn bind-mount child");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let status = output.status;

    if status.success() && stdout.contains(VERIFIED_MARKER) {
        println!("{VERIFIED_MARKER}");
        return;
    }
    if status.success() && stdout.contains(SKIP_MARKER) {
        match run_probe(&exe) {
            ProbeOutcome::Unavailable(errno) => {
                println!("SKIPPED: unprivileged-userns-unavailable (errno {errno})");
                return;
            }
            ProbeOutcome::NamespaceEntered => panic!(
                "bind-mount child skipped its assertions although an independent capability probe \
                 entered an unprivileged user namespace in a fresh process: child stdout={stdout} \
                 stderr={stderr}"
            ),
            ProbeOutcome::Other(detail) => panic!(
                "bind-mount child skipped its assertions and the capability probe did not confirm \
                 an unavailable unprivileged user namespace ({detail}): child stdout={stdout} \
                 stderr={stderr}"
            ),
        }
    }
    panic!(
        "bind-mount child did not verify the mount topology: status={status} stdout={stdout} \
         stderr={stderr}"
    );
}

/// Independent capability probe: a fresh process that attempts the same
/// unshare and id mapping as the child, so a skip is only accepted when this
/// environment genuinely forbids unprivileged user namespaces.
fn run_probe(exe: &Path) -> ProbeOutcome {
    let output = Command::new(exe)
        .env(PROBE_ENV, "1")
        .output()
        .expect("spawn unprivileged-userns capability probe");
    if !output.status.success() {
        return ProbeOutcome::Other(format!("probe exited with {}", output.status));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    if let Some(line) = stdout
        .lines()
        .find(|line| line.contains(KERNEL_STATE_UNAVAILABLE))
    {
        if let Some(errno) = parse_probe_errno(line) {
            return ProbeOutcome::Unavailable(errno);
        }
        return ProbeOutcome::Other(format!("probe reported no errno: {line}"));
    }
    if stdout
        .lines()
        .any(|line| line.contains(PROBE_PREFIX) && line.contains(KERNEL_STATE_OK))
    {
        return ProbeOutcome::NamespaceEntered;
    }
    ProbeOutcome::Other(format!(
        "probe printed no recognized outcome: stdout={stdout}"
    ))
}

fn parse_probe_errno(line: &str) -> Option<i32> {
    let (_, value) = line.split_once("errno=")?;
    value.trim().parse::<i32>().ok()
}

fn probe_main() {
    match enter_user_mount_namespace() {
        Ok(()) => println!("{PROBE_PREFIX} {KERNEL_STATE_OK}"),
        Err(NamespaceFailure::Unavailable(errno)) => {
            println!("{PROBE_PREFIX} {KERNEL_STATE_UNAVAILABLE} errno={errno}");
        }
        Err(NamespaceFailure::Mapping(errno)) => {
            println!("{PROBE_PREFIX} {KERNEL_STATE_MAPPING_FAILED} errno={errno}");
        }
    }
}

fn child_main() {
    match enter_user_mount_namespace() {
        Ok(()) => {}
        Err(NamespaceFailure::Unavailable(errno)) => {
            println!("{SKIP_MARKER} {KERNEL_STATE_UNAVAILABLE} errno={errno}");
            return;
        }
        Err(NamespaceFailure::Mapping(errno)) => {
            eprintln!("{FAILED_MARKER} user namespace id mapping failed errno={errno}");
            std::process::exit(1);
        }
    }
    bind_mount_child_body();
    println!("{VERIFIED_MARKER}");
}

fn c_path(path: &Path) -> std::ffi::CString {
    std::ffi::CString::new(path.to_str().expect("utf8 path")).expect("cstring")
}

fn bind_mount(source: &Path, target: &Path) -> bool {
    // SAFETY: both paths are valid NUL-terminated strings; MS_BIND inside the
    // private child mount namespace never affects the caller.
    let rc = unsafe {
        libc::mount(
            c_path(source).as_ptr(),
            c_path(target).as_ptr(),
            std::ptr::null(),
            libc::MS_BIND,
            std::ptr::null(),
        )
    };
    rc == 0
}

fn detach_mount(target: &Path) {
    // SAFETY: MNT_DETACH on a path inside the child namespace; failure is
    // irrelevant to the assertions.
    unsafe {
        libc::umount2(c_path(target).as_ptr(), libc::MNT_DETACH);
    }
}

/// Enters a private user+mount namespace so the fixture can bind-mount the
/// inbox leaf without privileges. Reports the kernel refusal errno when
/// unprivileged user namespaces are unavailable.
fn enter_user_mount_namespace() -> Result<(), NamespaceFailure> {
    // Capture the parent uid/gid BEFORE unshare: inside a fresh user namespace
    // the unmapped caller reads as 65534, and mapping that id is refused, which
    // used to make every run take the skip path.
    // SAFETY: getuid/getgid take no arguments and have no side effects.
    let uid = unsafe { libc::getuid() };
    // SAFETY: same.
    let gid = unsafe { libc::getgid() };
    // SAFETY: unshare(2) affects only the calling process, which is single
    // threaded here because `main` is the only thread.
    if unsafe { libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS) } != 0 {
        let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
        return Err(NamespaceFailure::Unavailable(errno));
    }
    if let Err(error) = fs::write("/proc/self/setgroups", "deny") {
        return Err(NamespaceFailure::Mapping(error.raw_os_error().unwrap_or(0)));
    }
    if let Err(error) = fs::write("/proc/self/uid_map", format!("0 {uid} 1\n")) {
        return Err(NamespaceFailure::Mapping(error.raw_os_error().unwrap_or(0)));
    }
    if let Err(error) = fs::write("/proc/self/gid_map", format!("0 {gid} 1\n")) {
        return Err(NamespaceFailure::Mapping(error.raw_os_error().unwrap_or(0)));
    }
    // SAFETY: makes the inherited mounts private in the new child namespace.
    unsafe {
        libc::mount(
            std::ptr::null(),
            c_path(Path::new("/")).as_ptr(),
            std::ptr::null(),
            libc::MS_REC | libc::MS_PRIVATE,
            std::ptr::null(),
        );
    }
    Ok(())
}

fn bind_mount_child_body() {
    use std::os::fd::AsFd;
    let fixture = Fixture::new();
    let outside = fixture.root.join("outside");
    fs::create_dir_all(&outside).expect("outside dir");
    let source = outside.join("real.jar");
    fs::write(&source, PAYLOAD).expect("source jar");
    fs::set_permissions(&source, fs::Permissions::from_mode(0o440)).expect("source mode");
    let sha = sha256_hex(PAYLOAD);
    let bytes = PAYLOAD.len() as u64;
    let leaf = fixture.inbox.join(format!("{RELEASE_ID}.jar"));

    // 1) The real container topology: the single approved leaf is a bind
    //    mounted file. Intake accepts it through the narrow final-component
    //    mount exception and every fstat check still applies.
    fs::write(&leaf, b"").expect("mountpoint");
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o440)).expect("mountpoint mode");
    assert!(bind_mount(&source, &leaf), "bind mount of the inbox leaf");
    let leaf_meta = fs::symlink_metadata(&leaf).expect("leaf metadata");
    let source_meta = fs::symlink_metadata(&source).expect("source metadata");
    assert_eq!(
        leaf_meta.ino(),
        source_meta.ino(),
        "the bind mount must make the leaf resolve to the source file"
    );
    let request = fixture.request("intake", &sha, bytes, "STAGED");
    let outcome = run(&request).expect("bind-mounted leaf intake");
    assert_eq!(outcome.store, "created");
    assert_eq!(outcome.sha256, sha);
    // The outcome fingerprint identifies the sealed store leaf, which is a new
    // 0400 copy of the bytes read through the bind-mounted leaf.
    let store_leaf = fixture.store_leaf(&sha);
    let store_meta = fs::symlink_metadata(&store_leaf).expect("store metadata");
    assert_eq!(outcome.inode, store_meta.ino().to_string());
    assert_eq!(outcome.device, store_meta.dev().to_string());
    assert_eq!(fs::read(&store_leaf).expect("store leaf"), PAYLOAD);
    assert_eq!(mode_of(&store_leaf), 0o400);

    // 2) A hardlinked source (nlink 2) is still refused through the same open.
    let alias = outside.join("alias.jar");
    fs::hard_link(&source, &alias).expect("hard link");
    let second = fixture.request_with(
        "intake",
        &sha,
        bytes,
        "STAGED",
        SECOND_OPERATION_ID,
        RELEASE_ID,
    );
    assert_eq!(
        run(&second).expect_err("hardlinked bind leaf"),
        CustodyRefusal::InboxUnsafe
    );
    fs::remove_file(&alias).expect("remove alias");

    // 3) A symlinked leaf is still refused (final openat keeps O_NOFOLLOW).
    detach_mount(&leaf);
    fs::remove_file(&leaf).expect("remove mountpoint");
    symlink(&source, &leaf).expect("symlink leaf");
    assert_eq!(
        run(&second).expect_err("symlinked leaf"),
        CustodyRefusal::InboxUnsafe
    );
    fs::remove_file(&leaf).expect("remove symlink");

    // 4) A bind mount above the final component is still refused: the parent
    //    resolves with NO_XDEV even when the leaf may cross a mount.
    let nested = fixture.inbox.join("sub");
    fs::create_dir_all(&nested).expect("nested dir");
    assert!(bind_mount(&outside, &nested), "bind mount of a parent dir");
    let inbox_root = fs::File::open(&fixture.inbox).expect("inbox root fd");
    let crossed = RelativePath::parse("sub/real.jar").expect("relative path");
    assert!(open_beneath_with(inbox_root.as_fd(), &crossed, libc::O_RDONLY, 0, true).is_err());
    assert!(open_beneath_with(inbox_root.as_fd(), &crossed, libc::O_RDONLY, 0, false).is_err());

    // 5) A directory bound at the leaf position is refused: the intake fstat
    //    requires a regular file, so the exception never widens to a directory.
    let dir_leaf = fixture.inbox.join(format!("{SECOND_RELEASE_ID}.jar"));
    fs::create_dir_all(&dir_leaf).expect("dir leaf");
    assert!(
        bind_mount(&outside, &dir_leaf),
        "bind mount of a directory leaf"
    );
    let dir_request = fixture.request_with(
        "intake",
        &sha,
        bytes,
        "STAGED",
        SECOND_OPERATION_ID,
        SECOND_RELEASE_ID,
    );
    assert_eq!(
        run(&dir_request).expect_err("directory leaf"),
        CustodyRefusal::InboxUnsafe
    );
    detach_mount(&dir_leaf);
}
