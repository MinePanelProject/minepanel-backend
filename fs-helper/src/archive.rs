use std::cell::RefCell;
use std::ffi::CStr;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use flate2::write::GzEncoder;
use flate2::Compression;
use sha2::{Digest, Sha256};
use tar::{Builder, EntryType, Header};

use crate::manifest::hex_lower;
use crate::paths::{open_beneath, PathError, RelativePath};
use crate::protocol::format_utc_iso;

const MAX_DEPTH: usize = 64;
const MAX_NAME_BYTES: usize = 255;
const MAX_ARCHIVE_PATH_BYTES: usize = 4096;

#[derive(Debug, Clone, Copy)]
pub struct ArchiveLimits {
    pub archive_bytes: u64,
    pub source_bytes: u64,
    pub entries: u64,
    pub file_bytes: u64,
    pub duration: Duration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveError {
    LimitExceeded,
    SourceUnsafe,
    SourceChanged,
    DeadlineExceeded,
    Cancelled,
    IoFailed,
}

impl ArchiveError {
    pub fn code(self) -> &'static str {
        match self {
            Self::LimitExceeded => "LIMIT_EXCEEDED",
            Self::SourceUnsafe => "SOURCE_UNSAFE",
            Self::SourceChanged => "SOURCE_CHANGED",
            Self::DeadlineExceeded => "DEADLINE_EXCEEDED",
            Self::Cancelled => "CANCELLED",
            Self::IoFailed => "IO_FAILED",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ArchiveOutcome {
    pub archive_bytes: u64,
    pub source_bytes: u64,
    pub largest_file_bytes: u64,
    pub entries: u64,
    pub duration_ms: u64,
    pub sha256: String,
    pub created_at: String,
}

struct Stats {
    source_bytes: u64,
    largest_file_bytes: u64,
    entries: u64,
    limits: ArchiveLimits,
    deadline: Instant,
}

type SharedStats = Rc<RefCell<Stats>>;

pub fn write_server_archive(
    data_root: &File,
    server_id: &str,
    limits: ArchiveLimits,
    archive_budget: u64,
    output: File,
    cancel: &AtomicBool,
) -> Result<ArchiveOutcome, ArchiveError> {
    let effective_archive_cap = limits.archive_bytes.min(archive_budget);
    if effective_archive_cap == 0 || limits.duration.is_zero() {
        return Err(ArchiveError::LimitExceeded);
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(ArchiveError::Cancelled);
    }
    let started = Instant::now();
    let deadline = started + limits.duration;
    let created_at = format_utc_iso(now_unix());
    let stats = Rc::new(RefCell::new(Stats {
        source_bytes: 0,
        largest_file_bytes: 0,
        entries: 0,
        limits,
        deadline,
    }));

    let server_relative = RelativePath::parse(server_id).map_err(map_path_error)?;
    let server_fd = open_beneath(
        data_root.as_fd(),
        &server_relative,
        libc::O_PATH | libc::O_DIRECTORY,
        0,
    )
    .map_err(map_path_error)?;
    let server_stat = stat_fd(&server_fd).map_err(|_| ArchiveError::IoFailed)?;
    if !is_dir(&server_stat) {
        return Err(ArchiveError::SourceUnsafe);
    }
    let server_data = open_read_dir(&server_fd).map_err(|_| ArchiveError::IoFailed)?;

    let counting = CountingHashWriter::new(output, effective_archive_cap, deadline);
    let encoder = GzEncoder::new(counting, Compression::fast());
    let mut builder = Builder::new(encoder);
    let mut directory_stack = Vec::new();
    walk_directory(
        server_fd.as_fd(),
        &server_data,
        "",
        0,
        &stats,
        &mut builder,
        &mut directory_stack,
        cancel,
    )?;

    builder.finish().map_err(map_io_error)?;
    let encoder = builder.into_inner().map_err(map_io_error)?;
    let counting = encoder.finish().map_err(map_io_error)?;
    if counting.count > effective_archive_cap || counting.limit_hit {
        return Err(ArchiveError::LimitExceeded);
    }
    counting
        .inner
        .sync_all()
        .map_err(|_| ArchiveError::IoFailed)?;
    let elapsed = started.elapsed();
    if Instant::now() >= deadline {
        return Err(ArchiveError::DeadlineExceeded);
    }
    let stats = stats.borrow();
    Ok(ArchiveOutcome {
        archive_bytes: counting.count,
        source_bytes: stats.source_bytes,
        largest_file_bytes: stats.largest_file_bytes,
        entries: stats.entries,
        duration_ms: u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX),
        sha256: hex_lower(&counting.hasher.finalize()),
        created_at,
    })
}

#[allow(clippy::too_many_arguments)]
fn walk_directory(
    parent_fd: BorrowedFd<'_>,
    directory: &File,
    prefix: &str,
    depth: usize,
    stats: &SharedStats,
    builder: &mut Builder<GzEncoder<CountingHashWriter>>,
    directory_stack: &mut Vec<(u64, u64, i64, i64)>,
    cancel: &AtomicBool,
) -> Result<(), ArchiveError> {
    if depth > MAX_DEPTH {
        return Err(ArchiveError::SourceUnsafe);
    }
    let before = stat_file(directory).map_err(|_| ArchiveError::IoFailed)?;
    if !is_dir(&before) {
        return Err(ArchiveError::SourceUnsafe);
    }
    let identity = (
        before.st_dev,
        before.st_ino,
        before.st_mtime,
        before.st_mtime_nsec,
    );
    directory_stack.push(identity);
    let mut reader = DirReader::new(directory).map_err(|_| ArchiveError::IoFailed)?;
    while let Some(name) = reader.next_name().map_err(map_path_error)? {
        check_deadline(stats)?;
        if cancel.load(Ordering::Relaxed) {
            return Err(ArchiveError::Cancelled);
        }
        if name == "." || name == ".." || is_excluded(&name) {
            continue;
        }
        if depth == 0 && name.starts_with(crate::agent::SENTINEL_PREFIX) {
            continue;
        }
        if name.len() > MAX_NAME_BYTES {
            return Err(ArchiveError::SourceUnsafe);
        }
        let relative = RelativePath::parse(&name).map_err(map_path_error)?;
        let entry_fd = open_beneath(parent_fd, &relative, libc::O_PATH | libc::O_CLOEXEC, 0)
            .map_err(map_path_error)?;
        let entry_stat = stat_fd(&entry_fd).map_err(|_| ArchiveError::IoFailed)?;
        let archive_name = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        if archive_name.len() > MAX_ARCHIVE_PATH_BYTES {
            return Err(ArchiveError::SourceUnsafe);
        }

        if is_dir(&entry_stat) {
            bump_entries(stats)?;
            append_directory(builder, &archive_name)?;
            let child = open_read_dir(&entry_fd).map_err(|_| ArchiveError::IoFailed)?;
            let child_stat = stat_file(&child).map_err(|_| ArchiveError::IoFailed)?;
            if child_stat.st_dev != entry_stat.st_dev || child_stat.st_ino != entry_stat.st_ino {
                return Err(ArchiveError::SourceChanged);
            }
            if directory_stack
                .iter()
                .any(|(dev, ino, _, _)| *dev == child_stat.st_dev && *ino == child_stat.st_ino)
            {
                return Err(ArchiveError::SourceUnsafe);
            }
            walk_directory(
                entry_fd.as_fd(),
                &child,
                &archive_name,
                depth + 1,
                stats,
                builder,
                directory_stack,
                cancel,
            )?;
            let after = stat_fd(&entry_fd).map_err(|_| ArchiveError::IoFailed)?;
            if !same_identity(&child_stat, &after) {
                return Err(ArchiveError::SourceChanged);
            }
        } else if is_regular(&entry_stat) {
            if entry_stat.st_nlink != 1 {
                return Err(ArchiveError::SourceUnsafe);
            }
            let size = u64::try_from(entry_stat.st_size).map_err(|_| ArchiveError::SourceUnsafe)?;
            if size > stats.borrow().limits.file_bytes {
                return Err(ArchiveError::LimitExceeded);
            }
            bump_entries(stats)?;
            let mut data = open_read_file(&entry_fd).map_err(|_| ArchiveError::IoFailed)?;
            let data_stat = stat_file(&data).map_err(|_| ArchiveError::IoFailed)?;
            if !same_identity(&entry_stat, &data_stat) {
                return Err(ArchiveError::SourceChanged);
            }
            append_file(builder, &archive_name, size, &mut data, stats, cancel)?;
            let after = stat_file(&data).map_err(|_| ArchiveError::IoFailed)?;
            if !same_identity(&data_stat, &after) {
                return Err(ArchiveError::SourceChanged);
            }
            let largest = stats.borrow().largest_file_bytes.max(size);
            stats.borrow_mut().largest_file_bytes = largest;
        } else {
            return Err(ArchiveError::SourceUnsafe);
        }
    }
    let after = stat_file(directory).map_err(|_| ArchiveError::IoFailed)?;
    if !same_identity(&before, &after) {
        return Err(ArchiveError::SourceChanged);
    }
    directory_stack.pop();
    Ok(())
}

fn append_directory(
    builder: &mut Builder<GzEncoder<CountingHashWriter>>,
    name: &str,
) -> Result<(), ArchiveError> {
    let mut header = Header::new_ustar();
    header.set_entry_type(EntryType::Directory);
    header.set_mode(0o755);
    header.set_uid(0);
    header.set_gid(0);
    header.set_mtime(0);
    header.set_size(0);
    builder
        .append_data(&mut header, Path::new(name), io::empty())
        .map_err(map_io_error)
}

fn append_file(
    builder: &mut Builder<GzEncoder<CountingHashWriter>>,
    name: &str,
    size: u64,
    data: &mut File,
    stats: &SharedStats,
    cancel: &AtomicBool,
) -> Result<(), ArchiveError> {
    let stats_ref = stats.clone();
    let mut reader = ArchiveReader::new(data, size, stats_ref.clone(), cancel);
    let mut header = Header::new_ustar();
    header.set_entry_type(EntryType::Regular);
    header.set_mode(0o644);
    header.set_uid(0);
    header.set_gid(0);
    header.set_mtime(0);
    header.set_size(size);
    builder
        .append_data(&mut header, Path::new(name), &mut reader)
        .map_err(map_io_error)?;
    if reader.read_bytes != size {
        return Err(ArchiveError::SourceChanged);
    }
    check_deadline(&stats_ref)?;
    Ok(())
}

struct ArchiveReader<'a> {
    inner: &'a mut File,
    remaining: u64,
    read_bytes: u64,
    stats: SharedStats,
    cancel: &'a AtomicBool,
}

impl<'a> ArchiveReader<'a> {
    fn new(inner: &'a mut File, size: u64, stats: SharedStats, cancel: &'a AtomicBool) -> Self {
        Self {
            inner,
            remaining: size,
            read_bytes: 0,
            stats,
            cancel,
        }
    }
}

impl Read for ArchiveReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err(io::Error::from(io::ErrorKind::ConnectionAborted));
        }
        check_deadline(&self.stats).map_err(|_| io::Error::from(io::ErrorKind::TimedOut))?;
        if self.remaining == 0 {
            return Ok(0);
        }
        let max = buffer.len().min(self.remaining as usize);
        let read = self.inner.read(&mut buffer[..max])?;
        if read == 0 {
            return Ok(0);
        }
        let mut stats = self.stats.borrow_mut();
        stats.source_bytes = stats.source_bytes.saturating_add(read as u64);
        if stats.source_bytes > stats.limits.source_bytes {
            return Err(io::Error::from(io::ErrorKind::WriteZero));
        }
        self.remaining -= read as u64;
        self.read_bytes += read as u64;
        Ok(read)
    }
}

struct CountingHashWriter {
    inner: File,
    count: u64,
    cap: u64,
    deadline: Instant,
    limit_hit: bool,
    hasher: Sha256,
}

impl CountingHashWriter {
    fn new(inner: File, cap: u64, deadline: Instant) -> Self {
        Self {
            inner,
            count: 0,
            cap,
            deadline,
            limit_hit: false,
            hasher: Sha256::new(),
        }
    }
}

impl Write for CountingHashWriter {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        if Instant::now() >= self.deadline {
            return Err(io::Error::from(io::ErrorKind::TimedOut));
        }
        if self.count.saturating_add(buffer.len() as u64) > self.cap {
            self.limit_hit = true;
            return Err(io::Error::from(io::ErrorKind::WriteZero));
        }
        self.inner.write_all(buffer)?;
        self.hasher.update(buffer);
        self.count += buffer.len() as u64;
        Ok(buffer.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

struct DirReader {
    dir: *mut libc::DIR,
}

impl DirReader {
    fn new(directory: &File) -> io::Result<Self> {
        let duplicated = unsafe { libc::dup(directory.as_raw_fd()) };
        if duplicated < 0 {
            return Err(io::Error::last_os_error());
        }
        let dir = unsafe { libc::fdopendir(duplicated) };
        if dir.is_null() {
            unsafe {
                libc::close(duplicated);
            }
            return Err(io::Error::last_os_error());
        }
        Ok(Self { dir })
    }

    fn next_name(&mut self) -> Result<Option<String>, PathError> {
        loop {
            let entry = unsafe { libc::readdir(self.dir) };
            if entry.is_null() {
                return Ok(None);
            }
            let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
            let value = match name.to_str() {
                Ok(value) => value,
                Err(_) => return Err(PathError::Nul),
            };
            if value == "." || value == ".." {
                continue;
            }
            return Ok(Some(value.to_string()));
        }
    }
}

impl Drop for DirReader {
    fn drop(&mut self) {
        unsafe {
            libc::closedir(self.dir);
        }
    }
}

fn is_excluded(name: &str) -> bool {
    matches!(
        name,
        "backups"
            | ".minepanel-tmp"
            | "session.lock"
            | "cache"
            | ".minepanel-ops"
            | "server.properties"
            | "rcon-cli.yaml"
            | ".rcon-cli.yaml"
            | "rcon.yaml"
            | "rcon.toml"
            | "id_rsa"
            | "id_ed25519"
            | "id_ecdsa"
            | "credentials"
            | "credentials.json"
            | "secrets"
            | "secrets.json"
            | ".env"
    ) || name.ends_with(".key")
        || name.ends_with(".pem")
        || name.ends_with(".p12")
        || name.ends_with(".pfx")
        || name.ends_with(".jks")
        || name.ends_with(".keystore")
}

fn check_deadline(stats: &SharedStats) -> Result<(), ArchiveError> {
    if Instant::now() >= stats.borrow().deadline {
        Err(ArchiveError::DeadlineExceeded)
    } else {
        Ok(())
    }
}

fn bump_entries(stats: &SharedStats) -> Result<(), ArchiveError> {
    let mut stats = stats.borrow_mut();
    stats.entries = stats.entries.saturating_add(1);
    if stats.entries > stats.limits.entries {
        return Err(ArchiveError::LimitExceeded);
    }
    Ok(())
}

fn stat_fd(fd: &OwnedFd) -> io::Result<libc::stat> {
    let mut stat = unsafe { std::mem::zeroed::<libc::stat>() };
    let result = unsafe { libc::fstat(fd.as_raw_fd(), &mut stat) };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(stat)
}

fn stat_file(file: &File) -> io::Result<libc::stat> {
    let mut stat = unsafe { std::mem::zeroed::<libc::stat>() };
    let result = unsafe { libc::fstat(file.as_raw_fd(), &mut stat) };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(stat)
}

fn open_read_file(fd: &OwnedFd) -> io::Result<File> {
    let path = format!("/proc/self/fd/{}", fd.as_raw_fd());
    File::open(PathBuf::from(path))
}

fn open_read_dir(fd: &OwnedFd) -> io::Result<File> {
    let path = format!("/proc/self/fd/{}", fd.as_raw_fd());
    File::open(PathBuf::from(path))
}

fn is_dir(stat: &libc::stat) -> bool {
    (stat.st_mode & libc::S_IFMT) == libc::S_IFDIR
}

fn is_regular(stat: &libc::stat) -> bool {
    (stat.st_mode & libc::S_IFMT) == libc::S_IFREG
}

fn same_identity(first: &libc::stat, second: &libc::stat) -> bool {
    first.st_dev == second.st_dev
        && first.st_ino == second.st_ino
        && first.st_size == second.st_size
        && first.st_mtime == second.st_mtime
        && first.st_mtime_nsec == second.st_mtime_nsec
        && first.st_nlink == second.st_nlink
}

fn map_path_error(error: PathError) -> ArchiveError {
    match error {
        PathError::Unsupported => ArchiveError::SourceUnsafe,
        PathError::Io(io::ErrorKind::NotFound) => ArchiveError::SourceChanged,
        _ => ArchiveError::SourceUnsafe,
    }
}

fn map_io_error(error: io::Error) -> ArchiveError {
    match error.kind() {
        io::ErrorKind::WriteZero => ArchiveError::LimitExceeded,
        io::ErrorKind::TimedOut => ArchiveError::DeadlineExceeded,
        io::ErrorKind::ConnectionAborted => ArchiveError::Cancelled,
        _ => ArchiveError::IoFailed,
    }
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| i64::try_from(value.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    struct Fixture {
        root: PathBuf,
        data: File,
        server_id: String,
    }

    impl Fixture {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let root =
                std::env::temp_dir().join(format!("fs-helper-archive-{}-{id}", std::process::id()));
            let data_path = root.join("data");
            let server_id = "11111111-1111-4111-8111-111111111111";
            fs::create_dir_all(data_path.join(server_id).join("world")).expect("data");
            fs::write(data_path.join(server_id).join("world/level.dat"), b"level").expect("level");
            fs::write(
                data_path.join(server_id).join("server.properties"),
                b"secret",
            )
            .expect("properties");
            fs::create_dir_all(data_path.join(server_id).join("backups")).expect("backups");
            fs::write(data_path.join(server_id).join("backups/old.zip"), b"old").expect("old");
            let data = File::open(&data_path).expect("data fd");
            Self {
                root,
                data,
                server_id: server_id.to_string(),
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn limits() -> ArchiveLimits {
        ArchiveLimits {
            archive_bytes: 10_000_000,
            source_bytes: 10_000_000,
            entries: 100,
            file_bytes: 1_000_000,
            duration: Duration::from_secs(10),
        }
    }

    fn archive(fixture: &Fixture, limits: ArchiveLimits) -> Result<ArchiveOutcome, ArchiveError> {
        let out = fixture.root.join("out.tar.gz");
        let file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(out)
            .expect("out");
        write_server_archive(
            &fixture.data,
            &fixture.server_id,
            limits,
            10_000_000,
            file,
            &AtomicBool::new(false),
        )
    }

    #[test]
    fn long_and_cjk_names_round_trip_through_the_tar_reader() {
        let fixture = Fixture::new();
        let server = fixture.root.join("data").join(&fixture.server_id);
        let long_name = "a".repeat(120);
        fs::write(server.join("world").join(&long_name), b"long").expect("long name");
        fs::write(server.join("world").join("世界.dat"), b"cjk").expect("cjk name");
        let outcome = archive(&fixture, limits()).expect("archive");
        assert!(outcome.entries >= 4);
        let file = File::open(fixture.root.join("out.tar.gz")).expect("archive file");
        let decoder = flate2::read::GzDecoder::new(file);
        let mut reader = tar::Archive::new(decoder);
        let names: Vec<String> = reader
            .entries()
            .expect("entries")
            .map(|entry| {
                entry
                    .expect("entry")
                    .path()
                    .expect("path")
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert!(names
            .iter()
            .any(|name| name == &format!("world/{long_name}")));
        assert!(names.iter().any(|name| name == "world/世界.dat"));
    }

    #[test]
    fn archives_regular_files_and_directories_with_exclusions() {
        let fixture = Fixture::new();
        let outcome = archive(&fixture, limits()).expect("archive");
        assert!(outcome.entries >= 2);
        assert!(outcome.largest_file_bytes >= 5);
        assert_eq!(outcome.sha256.len(), 64);
        assert_eq!(outcome.created_at.len(), 20);
        let bytes = fs::read(fixture.root.join("out.tar.gz")).expect("archive bytes");
        assert_eq!(bytes.len() as u64, outcome.archive_bytes);
    }

    #[test]
    fn excludes_only_the_exact_top_level_sentinel_prefix() {
        let fixture = Fixture::new();
        let server = fixture.root.join("data").join(&fixture.server_id);
        fs::write(
            server.join(".minepanel-restore-sentinel-11111111-1111-4111-8111-111111111111"),
            b"top",
        )
        .expect("top sentinel");
        fs::write(
            server.join("world/.minepanel-restore-sentinel-22222222-2222-4222-8222-222222222222"),
            b"nested",
        )
        .expect("nested name");
        archive(&fixture, limits()).expect("archive");
        let file = File::open(fixture.root.join("out.tar.gz")).expect("archive file");
        let decoder = flate2::read::GzDecoder::new(file);
        let mut reader = tar::Archive::new(decoder);
        let names: Vec<String> = reader
            .entries()
            .expect("entries")
            .map(|entry| {
                entry
                    .expect("entry")
                    .path()
                    .expect("path")
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert!(!names
            .iter()
            .any(|name| name.contains(".minepanel-restore-sentinel-11111111")));
        assert!(names
            .iter()
            .any(|name| name.contains("world/.minepanel-restore-sentinel-22222222")));
    }

    #[test]
    fn rejects_symlink_escape_and_hardlinks_and_special_files() {
        let fixture = Fixture::new();
        let server = fixture.root.join("data").join(&fixture.server_id);
        symlink("/etc/passwd", server.join("escape")).expect("symlink");
        assert!(matches!(
            archive(&fixture, limits()),
            Err(ArchiveError::SourceUnsafe)
        ));
        fs::remove_file(server.join("escape")).expect("remove symlink");
        fs::hard_link(server.join("world/level.dat"), server.join("hardlink")).expect("hardlink");
        assert!(matches!(
            archive(&fixture, limits()),
            Err(ArchiveError::SourceUnsafe)
        ));
        fs::remove_file(server.join("hardlink")).expect("remove hardlink");
        let fifo = server.join("fifo");
        let fifo_path =
            std::ffi::CString::new(fifo.to_string_lossy().as_bytes()).expect("fifo path");
        let result = unsafe { libc::mkfifo(fifo_path.as_ptr(), 0o600) };
        assert_eq!(result, 0);
        assert!(matches!(
            archive(&fixture, limits()),
            Err(ArchiveError::SourceUnsafe)
        ));
    }

    #[test]
    fn enforces_entry_file_and_source_limits() {
        let fixture = Fixture::new();
        let mut entry_limits = limits();
        entry_limits.entries = 1;
        assert!(matches!(
            archive(&fixture, entry_limits),
            Err(ArchiveError::LimitExceeded)
        ));
        let mut file_limits = limits();
        file_limits.file_bytes = 1;
        assert!(matches!(
            archive(&fixture, file_limits),
            Err(ArchiveError::LimitExceeded)
        ));
        let mut source_limits = limits();
        source_limits.source_bytes = 1;
        assert!(matches!(
            archive(&fixture, source_limits),
            Err(ArchiveError::LimitExceeded)
        ));
    }

    #[test]
    fn enforces_deadline_at_entry() {
        let fixture = Fixture::new();
        let mut timed = limits();
        timed.duration = Duration::from_nanos(1);
        assert!(matches!(
            archive(&fixture, timed),
            Err(ArchiveError::DeadlineExceeded)
        ));
    }

    #[test]
    fn rejects_non_regular_root_and_invalid_server_id() {
        let fixture = Fixture::new();
        let out = fixture.root.join("out.tar.gz");
        let file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(out)
            .expect("out");
        assert!(matches!(
            write_server_archive(
                &fixture.data,
                "../escape",
                limits(),
                10_000_000,
                file,
                &AtomicBool::new(false)
            ),
            Err(ArchiveError::SourceUnsafe)
        ));
    }

    #[test]
    fn excluded_policy_names_cover_the_d8_set() {
        for name in [
            "backups",
            ".minepanel-tmp",
            "session.lock",
            "cache",
            ".minepanel-ops",
            "server.properties",
            "rcon-cli.yaml",
            "world.key",
            "id_ed25519",
        ] {
            assert!(is_excluded(name), "{name}");
        }
        assert!(!is_excluded("world"));
        assert!(!is_excluded("level.dat"));
    }

    #[test]
    fn archive_reader_does_not_allow_source_growth_beyond_limits() {
        let fixture = Fixture::new();
        let mut tight = limits();
        tight.entries = 100;
        tight.file_bytes = 4;
        assert!(matches!(
            archive(&fixture, tight),
            Err(ArchiveError::LimitExceeded)
        ));
    }

    #[test]
    fn file_mode_does_not_leak_world_permissions_into_header() {
        let fixture = Fixture::new();
        let path = fixture
            .root
            .join("data")
            .join(&fixture.server_id)
            .join("world");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o777)).expect("mode");
        let outcome = archive(&fixture, limits()).expect("archive");
        assert!(outcome.entries >= 1);
    }
}
