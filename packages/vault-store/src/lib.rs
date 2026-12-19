//! Vault blobs and metadata on the native filesystem, shared by the desktop app and the CLI.
//!
//! Writes are a real temp-plus-rename, so a crash mid-write leaves the previous bytes intact rather
//! than a torn value. The `.bak` snapshot is still taken before every overwrite, because the failure
//! `readVaultBackup` exists for (issue #27) is not a torn write.
//!
//! Layout under the data dir:
//!   vaults/<vaultId>.vlt   the encrypted vault
//!   vaults/<vaultId>.bak   the previous good bytes
//!   meta.json              unencrypted metadata (settings, sync ids, ...)
//!   vault-write.lock       held by whichever process is writing (see `lock_writes`)
//!
//! Two processes can share one data dir: the desktop app and the CLI. Every write here, and every
//! read-merge-write core makes (`withVaultWriteLock`, through `hold_writes`), takes one file lock
//! for the whole data dir, so neither can write over a change the other has just made. See
//! docs/cli.md, "Sharing the desktop app's vaults".
//!
//! Every function takes the data dir rather than resolving it, so each app decides where its files
//! live and the part that can lose a vault is testable against a temp dir.

pub type CmdResult<T> = Result<T, String>;

#[cfg(feature = "credentials")]
pub mod credentials;

use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Condvar, Mutex, MutexGuard,
    },
    time::SystemTime,
};

use serde_json::{Map, Value};

/// Resolves an omitted vault id. Multi-vault gets a real registry later; today every
/// caller that omits the id means "the one vault". See docs/multiple-vaults.md.
pub const DEFAULT_VAULT_ID: &str = "default";

/// Serializes meta.json read-modify-write so two concurrent setMeta calls can't lose one.
static META_LOCK: Mutex<()> = Mutex::new(());

fn io<T>(r: std::io::Result<T>, what: &str) -> CmdResult<T> {
    r.map_err(|e| format!("{what}: {e}"))
}

fn vaults_dir(root: &Path) -> CmdResult<PathBuf> {
    let dir = root.join("vaults");
    io(fs::create_dir_all(&dir), "create vaults dir")?;
    restrict_dir(&dir)?;
    Ok(dir)
}

/// Reject anything that could escape a directory it names; ids reach here from the webview.
pub fn validate_vault_id(id: &str) -> CmdResult<()> {
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("invalid vault id: {id}"));
    }
    Ok(())
}

pub fn vault_paths(root: &Path, vault_id: Option<&str>) -> CmdResult<(PathBuf, PathBuf)> {
    let id = vault_id.unwrap_or(DEFAULT_VAULT_ID);
    validate_vault_id(id)?;
    let dir = vaults_dir(root)?;
    Ok((dir.join(format!("{id}.vlt")), dir.join(format!("{id}.bak"))))
}

/// Write via a sibling temp file and rename, so the destination is never partially written.
///
/// Owner-only, set on the TEMP file before the rename, so the bytes are never briefly readable
/// under the process umask. Everything written here is either the encrypted vault or metadata
/// that should not be world-readable (the sync group key is in it), and the default 022 umask
/// would leave both at 0644. See `restrict` below.
fn write_atomic(path: &Path, bytes: &[u8]) -> CmdResult<()> {
    // Unique to this process and call: two writers never share a temp file, so neither can rename
    // the other's half-written bytes into place. The write lock already keeps them apart; this holds
    // even against a process that doesn't take it (a desktop app from before the lock).
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("{}.{n}.tmp", std::process::id()));
    io(fs::write(&tmp, bytes), "write temp")?;
    restrict_file(&tmp)?;
    io(fs::rename(&tmp, path), "rename temp")
}

// ---- one writer at a time, across processes ----

const WRITE_LOCK: &str = "vault-write.lock";

/// Per data dir, in this process: someone is taking the lock, or holds it (the open lock file and
/// how many holders here share it).
enum Slot {
    Acquiring,
    Held { _file: File, count: usize },
}

type Slots = Option<HashMap<PathBuf, Slot>>;

static HELD: Mutex<Slots> = Mutex::new(None);
static SETTLED: Condvar = Condvar::new();

fn slots() -> CmdResult<MutexGuard<'static, Slots>> {
    HELD.lock()
        .map_err(|_| "write lock state poisoned".to_string())
}

/// The data dir's write lock, held until dropped.
pub struct WriteGuard {
    root: PathBuf,
}

impl Drop for WriteGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = slots() {
            let map = map.get_or_insert_with(HashMap::new);
            if let Some(Slot::Held { count, .. }) = map.get_mut(&self.root) {
                *count -= 1;
                if *count == 0 {
                    // Closing the file releases the operating system's lock.
                    map.remove(&self.root);
                }
            }
        }
    }
}

fn open_and_lock(root: &Path) -> CmdResult<File> {
    io(fs::create_dir_all(root), "create data dir")?;
    let path = root.join(WRITE_LOCK);
    let file = io(
        OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path),
        "open write lock",
    )?;
    restrict_file(&path)?;
    io(file.lock(), "take write lock")?;
    Ok(file)
}

/// Waits for the data dir's write lock, held until the guard drops.
///
/// Shared by every thread of this process: one takes it from the operating system, and the rest
/// join that hold rather than queueing behind it. A thread queueing behind its own process could
/// wait forever: the desktop app runs commands on its main thread, and a section core holds (through
/// `hold_writes`) needs that thread for its next write. So this keeps other processes out, not
/// other threads here. Another process waits; the operating system drops the lock if its holder
/// dies, so none is left stuck.
pub fn lock_writes(root: &Path) -> CmdResult<WriteGuard> {
    let key = root.to_path_buf();
    let mut map = slots()?;
    loop {
        match map.get_or_insert_with(HashMap::new).get_mut(&key) {
            Some(Slot::Held { count, .. }) => {
                *count += 1;
                return Ok(WriteGuard { root: key });
            }
            Some(Slot::Acquiring) => {
                map = SETTLED
                    .wait(map)
                    .map_err(|_| "write lock state poisoned".to_string())?;
            }
            None => break,
        }
    }
    map.get_or_insert_with(HashMap::new)
        .insert(key.clone(), Slot::Acquiring);
    drop(map);
    // Outside the mutex: waiting on another process mustn't stall other data dirs here.
    let taken = open_and_lock(root);
    let mut map = slots()?;
    let slots = map.get_or_insert_with(HashMap::new);
    let result = match taken {
        Ok(file) => {
            slots.insert(
                key.clone(),
                Slot::Held {
                    _file: file,
                    count: 1,
                },
            );
            Ok(WriteGuard { root: key })
        }
        Err(e) => {
            slots.remove(&key);
            Err(e)
        }
    };
    SETTLED.notify_all();
    result
}

/// Holds for core's read-merge-write sections, which span several calls: `hold_writes` returns a
/// token, `release_writes` gives it back.
static TOKENS: Mutex<Option<HashMap<u64, WriteGuard>>> = Mutex::new(None);

pub fn hold_writes(root: &Path) -> CmdResult<u64> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let guard = lock_writes(root)?;
    let token = NEXT.fetch_add(1, Ordering::Relaxed);
    TOKENS
        .lock()
        .map_err(|_| "write lock state poisoned".to_string())?
        .get_or_insert_with(HashMap::new)
        .insert(token, guard);
    Ok(token)
}

/// Releasing a token that isn't held is not an error: the section is over either way.
pub fn release_writes(token: u64) -> CmdResult<()> {
    let guard = TOKENS
        .lock()
        .map_err(|_| "write lock state poisoned".to_string())?
        .get_or_insert_with(HashMap::new)
        .remove(&token);
    drop(guard);
    Ok(())
}

// ---- one app syncs at a time ----
//
// Sharing a data dir, the desktop app and the CLI are one device in each vault's sync group, and
// two of them syncing at once would number that device's mailbox messages twice. So whichever
// syncs holds `sync.lock`. The desktop app comes first: it holds `sync-desktop.lock` while it wants
// to sync (a vault unlocked) and waits for `sync.lock`, and the CLI lets go of `sync.lock` when it
// sees that. See docs/cli.md, "Sharing the desktop app's vaults".

const SYNC_LOCK: &str = "sync.lock";
const DESKTOP_WANTS_LOCK: &str = "sync-desktop.lock";

/// A lock on a file in the data dir. Dropping it, or the process ending, lets it go.
pub struct Held {
    _file: File,
}

fn lock_file(root: &Path, name: &str) -> CmdResult<File> {
    io(fs::create_dir_all(root), "create data dir")?;
    let path = root.join(name);
    let file = io(
        OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path),
        "open lock file",
    )?;
    restrict_file(&path)?;
    Ok(file)
}

fn try_take(root: &Path, name: &str) -> CmdResult<Option<Held>> {
    let file = lock_file(root, name)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(Held { _file: file })),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(e)) => Err(format!("take {name}: {e}")),
    }
}

fn take(root: &Path, name: &str) -> CmdResult<Held> {
    let file = lock_file(root, name)?;
    io(file.lock(), "take lock")?;
    Ok(Held { _file: file })
}

/// The right to sync this data dir's vaults, or None while the other app has it. The CLI's.
pub fn try_hold_sync(root: &Path) -> CmdResult<Option<Held>> {
    try_take(root, SYNC_LOCK)
}

/// Waits for the right to sync this data dir's vaults. The desktop app's, once it wants it.
pub fn hold_sync(root: &Path) -> CmdResult<Held> {
    take(root, SYNC_LOCK)
}

/// The desktop app wanting to sync, held until dropped. Waits only while a CLI is looking.
pub fn want_sync(root: &Path) -> CmdResult<Held> {
    take(root, DESKTOP_WANTS_LOCK)
}

/// Whether the desktop app wants to sync this data dir's vaults.
pub fn desktop_wants_sync(root: &Path) -> CmdResult<bool> {
    Ok(try_take(root, DESKTOP_WANTS_LOCK)?.is_none())
}

// ---- noticing another process's writes ----

/// What changes when a vault file is replaced: an atomic write is a new file, so its inode moves.
#[derive(Clone, PartialEq, Eq, Debug)]
struct Stamp {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    ino: u64,
}

fn stamp(path: &Path) -> Option<Stamp> {
    let meta = fs::metadata(path).ok()?;
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    Some(Stamp {
        len: meta.len(),
        modified: meta.modified().ok(),
        #[cfg(unix)]
        ino: meta.ino(),
    })
}

/// Each vault file as this process last read or wrote it.
static SEEN: Mutex<Option<HashMap<PathBuf, Option<Stamp>>>> = Mutex::new(None);

fn saw(path: &Path) {
    if let Ok(mut seen) = SEEN.lock() {
        seen.get_or_insert_with(HashMap::new)
            .insert(path.to_path_buf(), stamp(path));
    }
}

/// Whether another process has written a vault this one has read, since it last read or wrote it.
/// The desktop app asks when its window comes forward, the CLI before each command, and each reloads
/// the open vault when it is true.
pub fn changed_elsewhere(root: &Path) -> CmdResult<bool> {
    let seen = SEEN
        .lock()
        .map_err(|_| "change tracking poisoned".to_string())?;
    Ok(seen
        .as_ref()
        .is_some_and(|m| m.iter().any(|(p, s)| p.starts_with(root) && stamp(p) != *s)))
}

/// Owner-only (0600). The vault blob is encrypted, but leaving it readable hands any local
/// process an offline target for the master password, and meta.json holds the sync group key
/// in the clear, which names the relay room and decrypts its signalling.
#[cfg(unix)]
pub fn restrict_file(path: &Path) -> CmdResult<()> {
    use std::os::unix::fs::PermissionsExt;
    io(
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)),
        "restrict file",
    )
}

#[cfg(not(unix))]
pub fn restrict_file(_path: &Path) -> CmdResult<()> {
    // Windows inherits the user profile's ACL, which is already owner-scoped.
    Ok(())
}

/// Owner-only (0700) on a directory we create. `~/Library/Application Support` happens to be
/// 0700 on macOS, so this is defence in depth there; on Linux the XDG data dir is commonly
/// 0755, where it is the only thing standing between another account and these files.
#[cfg(unix)]
pub fn restrict_dir(path: &Path) -> CmdResult<()> {
    use std::os::unix::fs::PermissionsExt;
    io(
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)),
        "restrict dir",
    )
}

#[cfg(not(unix))]
pub fn restrict_dir(_path: &Path) -> CmdResult<()> {
    Ok(())
}

pub fn has_vault(root: &Path, vault_id: Option<&str>) -> CmdResult<bool> {
    // Omitted id asks whether ANY vault exists, which is what the unlock screen branches on.
    if vault_id.is_none() {
        let dir = vaults_dir(root)?;
        let any = io(fs::read_dir(&dir), "read vaults dir")?
            .filter_map(Result::ok)
            .any(|e| e.path().extension().is_some_and(|x| x == "vlt"));
        return Ok(any);
    }
    Ok(vault_paths(root, vault_id)?.0.exists())
}

pub fn read_vault(root: &Path, vault_id: Option<&str>) -> CmdResult<Vec<u8>> {
    let (blob, _) = vault_paths(root, vault_id)?;
    let bytes = io(fs::read(&blob), "read vault")?;
    saw(&blob);
    Ok(bytes)
}

pub fn write_vault(root: &Path, blob: &[u8], vault_id: Option<&str>) -> CmdResult<()> {
    let (path, backup) = vault_paths(root, vault_id)?;
    let _writing = lock_writes(root)?;
    // Snapshot the previous good bytes first; the contract is that a crash mid-write
    // still leaves something recoverable.
    if path.exists() {
        let previous = io(fs::read(&path), "read vault for snapshot")?;
        write_atomic(&backup, &previous)?;
    }
    write_atomic(&path, blob)?;
    saw(&path);
    Ok(())
}

pub fn read_vault_backup(root: &Path, vault_id: Option<&str>) -> CmdResult<Option<Vec<u8>>> {
    let (_, backup) = vault_paths(root, vault_id)?;
    if !backup.exists() {
        return Ok(None);
    }
    io(fs::read(&backup), "read vault backup").map(Some)
}

/// `<id>.quarantine.json`: its temp file is `<id>.quarantine.tmp`, never the vault's `<id>.tmp`.
fn quarantine_path(root: &Path, vault_id: Option<&str>) -> CmdResult<PathBuf> {
    let (path, _) = vault_paths(root, vault_id)?;
    Ok(path.with_extension("quarantine.json"))
}

/// Entries the vault couldn't decrypt, kept sealed as JSON. None when there are none.
pub fn read_quarantine(root: &Path, vault_id: Option<&str>) -> CmdResult<Option<String>> {
    let path = quarantine_path(root, vault_id)?;
    if !path.exists() {
        return Ok(None);
    }
    io(fs::read_to_string(&path), "read quarantine").map(Some)
}

pub fn write_quarantine(root: &Path, json: &str, vault_id: Option<&str>) -> CmdResult<()> {
    let _writing = lock_writes(root)?;
    write_atomic(&quarantine_path(root, vault_id)?, json.as_bytes())
}

pub fn restore_vault_backup(root: &Path, vault_id: Option<&str>) -> CmdResult<bool> {
    let (path, backup) = vault_paths(root, vault_id)?;
    let _writing = lock_writes(root)?;
    if !backup.exists() {
        return Ok(false);
    }
    let bytes = io(fs::read(&backup), "read vault backup")?;
    // Deliberately no fresh snapshot: the caller is recovering, and overwriting the
    // backup with the bad live bytes would destroy the only good copy.
    write_atomic(&path, &bytes)?;
    saw(&path);
    Ok(true)
}

pub fn delete_vault(root: &Path, vault_id: &str) -> CmdResult<()> {
    let _writing = lock_writes(root)?;
    let (path, backup) = vault_paths(root, Some(vault_id))?;
    let quarantine = quarantine_path(root, Some(vault_id))?;
    for p in [&path, &backup, &quarantine] {
        if p.exists() {
            io(fs::remove_file(p), "delete vault file")?;
        }
    }
    saw(&path);
    Ok(())
}

// ---- metadata ----

fn meta_path(root: &Path) -> PathBuf {
    root.join("meta.json")
}

fn read_meta(root: &Path) -> CmdResult<Map<String, Value>> {
    let path = meta_path(root);
    if !path.exists() {
        return Ok(Map::new());
    }
    let raw = io(fs::read(&path), "read meta")?;
    match serde_json::from_slice::<Value>(&raw) {
        Ok(Value::Object(m)) => Ok(m),
        // A corrupt meta.json must not brick the app; it holds settings, never vault data.
        _ => Ok(Map::new()),
    }
}

fn write_meta(root: &Path, meta: Map<String, Value>) -> CmdResult<()> {
    let bytes =
        serde_json::to_vec(&Value::Object(meta)).map_err(|e| format!("encode meta: {e}"))?;
    write_atomic(&meta_path(root), &bytes)
}

pub fn get_meta(root: &Path, key: &str) -> CmdResult<Option<Value>> {
    Ok(read_meta(root)?.get(key).cloned())
}

pub fn set_meta(root: &Path, key: String, value: Value) -> CmdResult<()> {
    let _guard = META_LOCK
        .lock()
        .map_err(|_| "meta lock poisoned".to_string())?;
    let _writing = lock_writes(root)?;
    let mut meta = read_meta(root)?;
    meta.insert(key, value);
    write_meta(root, meta)
}

pub fn remove_meta(root: &Path, key: &str) -> CmdResult<()> {
    let _guard = META_LOCK
        .lock()
        .map_err(|_| "meta lock poisoned".to_string())?;
    let _writing = lock_writes(root)?;
    let mut meta = read_meta(root)?;
    meta.remove(key);
    write_meta(root, meta)
}

pub fn export_bytes(path: &Path, bytes: &[u8]) -> CmdResult<()> {
    io(fs::write(path, bytes), "export bytes")
}

#[cfg(test)]
mod tests {
    use crate as ops;
    use serde_json::json;
    use std::{fs, path::Path};
    use tempfile::TempDir;

    fn root() -> TempDir {
        tempfile::tempdir().expect("temp dir")
    }

    fn vlt(dir: &Path, id: &str) -> std::path::PathBuf {
        dir.join("vaults").join(format!("{id}.vlt"))
    }

    fn bak(dir: &Path, id: &str) -> std::path::PathBuf {
        dir.join("vaults").join(format!("{id}.bak"))
    }

    #[cfg(unix)]
    #[test]
    fn what_is_written_is_owner_only() {
        // The vault blob is encrypted, but a readable copy is an offline target for the master
        // password, and meta.json carries the sync group key in the clear. pairing.json and the
        // socket were already restricted; these were not, and inherited a 022 umask as 0644.
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        ops::write_vault(dir.path(), b"blob", Some("v1")).unwrap();
        ops::set_meta(
            dir.path(),
            "sync.group".into(),
            serde_json::json!({ "groupKey": "k" }),
        )
        .unwrap();

        let (vault, _) = ops::vault_paths(dir.path(), Some("v1")).unwrap();
        for path in [vault, dir.path().join("meta.json")] {
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "{path:?} is {mode:o}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_backup_copy_is_owner_only_too() {
        // The snapshot is a second full copy of the same bytes, so leaving it readable would
        // undo the line above.
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        ops::write_vault(dir.path(), b"first", Some("v1")).unwrap();
        ops::write_vault(dir.path(), b"second", Some("v1")).unwrap();

        let (_, backup) = ops::vault_paths(dir.path(), Some("v1")).unwrap();
        let mode = fs::metadata(&backup).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "backup is {mode:o}");
    }

    #[cfg(unix)]
    #[test]
    fn the_vaults_directory_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        ops::write_vault(dir.path(), b"blob", Some("v1")).unwrap();

        let mode = fs::metadata(dir.path().join("vaults"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700, "vaults dir is {mode:o}");
    }

    #[test]
    fn write_then_read_round_trips() {
        let d = root();
        ops::write_vault(d.path(), b"v1", None).unwrap();
        assert_eq!(ops::read_vault(d.path(), None).unwrap(), b"v1");
    }

    #[test]
    fn writing_into_a_fresh_dir_bootstraps_it() {
        let d = root();
        // Nothing exists yet: no vaults/ dir, no blob. The first write has to create both.
        assert!(!d.path().join("vaults").exists());
        ops::write_vault(d.path(), b"first", None).unwrap();
        assert!(vlt(d.path(), "default").exists());
    }

    #[test]
    fn overwriting_snapshots_the_previous_bytes() {
        let d = root();
        ops::write_vault(d.path(), b"v1", None).unwrap();
        ops::write_vault(d.path(), b"v2", None).unwrap();
        assert_eq!(ops::read_vault(d.path(), None).unwrap(), b"v2");
        assert_eq!(fs::read(bak(d.path(), "default")).unwrap(), b"v1");
    }

    #[test]
    fn the_first_write_leaves_no_backup() {
        let d = root();
        ops::write_vault(d.path(), b"v1", None).unwrap();
        // Nothing was overwritten, so there is nothing to recover to.
        assert!(!bak(d.path(), "default").exists());
        assert_eq!(ops::read_vault_backup(d.path(), None).unwrap(), None);
    }

    #[test]
    fn reading_the_backup_does_not_restore_it() {
        // Issue #27: the caller needs to inspect the snapshot and decide whether it is
        // actually better than what is live. Reading must not touch the live blob.
        let d = root();
        ops::write_vault(d.path(), b"v1", None).unwrap();
        ops::write_vault(d.path(), b"v2", None).unwrap();

        let snapshot = ops::read_vault_backup(d.path(), None).unwrap();

        assert_eq!(snapshot.as_deref(), Some(&b"v1"[..]));
        assert_eq!(ops::read_vault(d.path(), None).unwrap(), b"v2");
    }

    #[test]
    fn restoring_does_not_snapshot_over_the_good_copy() {
        // The whole point of issue #27. The live blob decodes fine but is sealed under a key
        // its slots do not wrap, so the user restores. If restore took a snapshot first the
        // way an ordinary write does, it would overwrite the only good copy with the bad
        // bytes, and a second restore would hand back the corruption.
        let d = root();
        ops::write_vault(d.path(), b"good", None).unwrap();
        ops::write_vault(d.path(), b"bad", None).unwrap();
        assert_eq!(fs::read(bak(d.path(), "default")).unwrap(), b"good");

        assert!(ops::restore_vault_backup(d.path(), None).unwrap());

        assert_eq!(ops::read_vault(d.path(), None).unwrap(), b"good");
        // Still the good bytes, so restoring twice is safe.
        assert_eq!(fs::read(bak(d.path(), "default")).unwrap(), b"good");
        assert!(ops::restore_vault_backup(d.path(), None).unwrap());
        assert_eq!(ops::read_vault(d.path(), None).unwrap(), b"good");
    }

    #[test]
    fn restoring_reports_false_when_there_is_nothing_to_restore() {
        let d = root();
        ops::write_vault(d.path(), b"only", None).unwrap();
        assert!(!ops::restore_vault_backup(d.path(), None).unwrap());
        // And leaves the live blob alone.
        assert_eq!(ops::read_vault(d.path(), None).unwrap(), b"only");
    }

    #[test]
    fn vaults_do_not_collide() {
        let d = root();
        ops::write_vault(d.path(), b"alpha", Some("a")).unwrap();
        ops::write_vault(d.path(), b"beta", Some("b")).unwrap();
        assert_eq!(ops::read_vault(d.path(), Some("a")).unwrap(), b"alpha");
        assert_eq!(ops::read_vault(d.path(), Some("b")).unwrap(), b"beta");
    }

    #[test]
    fn a_vaults_backup_is_its_own() {
        let d = root();
        ops::write_vault(d.path(), b"a1", Some("a")).unwrap();
        ops::write_vault(d.path(), b"a2", Some("a")).unwrap();
        ops::write_vault(d.path(), b"b1", Some("b")).unwrap();
        // b has never been overwritten, so it has no snapshot even though a does.
        assert_eq!(
            ops::read_vault_backup(d.path(), Some("a"))
                .unwrap()
                .as_deref(),
            Some(&b"a1"[..])
        );
        assert_eq!(ops::read_vault_backup(d.path(), Some("b")).unwrap(), None);
    }

    #[test]
    fn rejects_ids_that_would_escape_the_vaults_dir() {
        // Ids arrive from the webview, so this is the boundary check rather than a nicety.
        let d = root();
        for bad in [
            "..",
            "../evil",
            "a/b",
            "a\\b",
            "/etc/passwd",
            "",
            "a.b",
            "with space",
            "unicode\u{202e}",
        ] {
            let err = ops::vault_paths(d.path(), Some(bad));
            assert!(err.is_err(), "id {bad:?} should have been rejected");
        }
    }

    #[test]
    fn accepts_the_id_shapes_the_app_actually_mints() {
        let d = root();
        for ok in ["default", "vault-1", "vault_2", "AbC123"] {
            assert!(
                ops::vault_paths(d.path(), Some(ok)).is_ok(),
                "id {ok:?} should have been accepted"
            );
        }
    }

    #[test]
    fn has_vault_without_an_id_asks_whether_any_exists() {
        let d = root();
        assert!(!ops::has_vault(d.path(), None).unwrap());
        ops::write_vault(d.path(), b"x", Some("somethingelse")).unwrap();
        // Not the default id, but the unlock screen still needs to know a vault is present.
        assert!(ops::has_vault(d.path(), None).unwrap());
        assert!(!ops::has_vault(d.path(), Some("default")).unwrap());
    }

    #[test]
    fn a_lone_backup_does_not_count_as_a_vault() {
        let d = root();
        ops::write_vault(d.path(), b"v1", None).unwrap();
        ops::write_vault(d.path(), b"v2", None).unwrap();
        fs::remove_file(vlt(d.path(), "default")).unwrap();
        // The .bak is still there, but there is no vault to open.
        assert!(!ops::has_vault(d.path(), None).unwrap());
    }

    #[test]
    fn a_vaults_quarantine_round_trips_and_goes_with_the_vault() {
        let d = root();
        ops::write_vault(d.path(), b"v1", Some("q")).unwrap();
        ops::write_quarantine(d.path(), "[]", Some("q")).unwrap();
        assert_eq!(
            ops::read_quarantine(d.path(), Some("q")).unwrap(),
            Some("[]".to_string())
        );
        assert_eq!(ops::read_quarantine(d.path(), Some("other")).unwrap(), None);

        ops::delete_vault(d.path(), "q").unwrap();
        assert_eq!(ops::read_quarantine(d.path(), Some("q")).unwrap(), None);
    }

    #[test]
    fn a_lone_quarantine_does_not_count_as_a_vault() {
        let d = root();
        ops::write_quarantine(d.path(), "[]", Some("q")).unwrap();
        assert!(!ops::has_vault(d.path(), Some("q")).unwrap());
        assert!(!ops::has_vault(d.path(), None).unwrap());
    }

    #[test]
    fn deleting_removes_the_blob_and_its_backup() {
        let d = root();
        ops::write_vault(d.path(), b"v1", Some("gone")).unwrap();
        ops::write_vault(d.path(), b"v2", Some("gone")).unwrap();
        assert!(bak(d.path(), "gone").exists());

        ops::delete_vault(d.path(), "gone").unwrap();

        assert!(!vlt(d.path(), "gone").exists());
        assert!(!bak(d.path(), "gone").exists());
    }

    #[test]
    fn deleting_a_vault_that_is_not_there_is_not_an_error() {
        let d = root();
        assert!(ops::delete_vault(d.path(), "never-existed").is_ok());
    }

    #[test]
    fn writing_leaves_no_temp_file_behind() {
        // A stray .tmp would be a partially written vault sitting next to the real one.
        let d = root();
        ops::write_vault(d.path(), b"v1", None).unwrap();
        ops::write_vault(d.path(), b"v2", None).unwrap();
        let leftovers: Vec<_> = fs::read_dir(d.path().join("vaults"))
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.path().extension().is_some_and(|x| x == "tmp"))
            .collect();
        assert!(leftovers.is_empty(), "left {} temp files", leftovers.len());
    }

    #[test]
    fn a_stale_temp_file_is_ignored_and_overwritten() {
        // What a crash between write and rename actually leaves behind. The live blob is
        // still the previous good bytes, and the next write must not trip over the debris.
        let d = root();
        ops::write_vault(d.path(), b"v1", None).unwrap();
        fs::write(d.path().join("vaults").join("default.tmp"), b"torn").unwrap();

        assert_eq!(ops::read_vault(d.path(), None).unwrap(), b"v1");
        ops::write_vault(d.path(), b"v2", None).unwrap();
        assert_eq!(ops::read_vault(d.path(), None).unwrap(), b"v2");
    }

    #[test]
    fn meta_round_trips_and_removes() {
        let d = root();
        assert_eq!(ops::get_meta(d.path(), "missing").unwrap(), None);

        ops::set_meta(d.path(), "k".into(), json!({ "a": 1 })).unwrap();
        assert_eq!(ops::get_meta(d.path(), "k").unwrap(), Some(json!({"a": 1})));

        ops::set_meta(d.path(), "other".into(), json!("keep")).unwrap();
        ops::remove_meta(d.path(), "k").unwrap();

        assert_eq!(ops::get_meta(d.path(), "k").unwrap(), None);
        // Removing one key must not take the rest of the file with it.
        assert_eq!(
            ops::get_meta(d.path(), "other").unwrap(),
            Some(json!("keep"))
        );
    }

    #[test]
    fn corrupt_meta_reads_as_empty_rather_than_failing() {
        // meta.json holds settings, never vault data, so a damaged one must not brick the
        // app the way a hard error on boot would.
        let d = root();
        fs::create_dir_all(d.path()).unwrap();
        fs::write(d.path().join("meta.json"), b"{not json").unwrap();

        assert_eq!(ops::get_meta(d.path(), "anything").unwrap(), None);
        // And it recovers: the next write replaces the damaged file.
        ops::set_meta(d.path(), "k".into(), json!(1)).unwrap();
        assert_eq!(ops::get_meta(d.path(), "k").unwrap(), Some(json!(1)));
    }

    #[test]
    fn meta_holding_a_json_array_reads_as_empty() {
        // Valid JSON, wrong shape. Same contract as corrupt: degrade, do not fail.
        let d = root();
        fs::write(d.path().join("meta.json"), b"[1,2,3]").unwrap();
        assert_eq!(ops::get_meta(d.path(), "k").unwrap(), None);
    }

    #[test]
    fn export_writes_the_bytes_verbatim() {
        let d = root();
        let out = d.path().join("export.bramble");
        ops::export_bytes(&out, b"encrypted").unwrap();
        assert_eq!(fs::read(&out).unwrap(), b"encrypted");
    }

    #[test]
    fn a_held_write_lock_keeps_another_process_out_until_released() {
        // Another process opens the lock file afresh, as a second open here does: the lock is per
        // open file, so this is exactly what the desktop app or the CLI sees from outside.
        let d = root();
        let token = ops::hold_writes(d.path()).unwrap();
        let other = fs::OpenOptions::new()
            .write(true)
            .open(d.path().join("vault-write.lock"))
            .unwrap();
        assert!(
            other.try_lock().is_err(),
            "another process got the lock while it was held"
        );
        // Re-entrant here: a write inside the held section doesn't wait on itself.
        ops::write_vault(d.path(), b"inside", None).unwrap();
        ops::set_meta(d.path(), "k".into(), json!(1)).unwrap();
        assert!(
            other.try_lock().is_err(),
            "the inner write let the lock go early"
        );
        ops::release_writes(token).unwrap();
        other.try_lock().expect("free once released");
        // Releasing twice is harmless.
        ops::release_writes(token).unwrap();
    }

    #[test]
    fn writes_wait_while_another_process_holds_the_lock() {
        let d = root();
        ops::write_vault(d.path(), b"v1", None).unwrap();
        let other = fs::OpenOptions::new()
            .write(true)
            .open(d.path().join("vault-write.lock"))
            .unwrap();
        other.lock().unwrap();
        let dir = d.path().to_path_buf();
        let writer = std::thread::spawn(move || ops::write_vault(&dir, b"v2", None));
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert_eq!(
            ops::read_vault(d.path(), None).unwrap(),
            b"v1",
            "wrote while locked out"
        );
        other.unlock().unwrap();
        writer.join().unwrap().unwrap();
        assert_eq!(ops::read_vault(d.path(), None).unwrap(), b"v2");
    }

    #[test]
    fn one_app_holds_the_right_to_sync_and_the_other_gets_it_once_let_go() {
        // Each call opens the lock file afresh, as the other app would: the lock is per open file.
        let d = root();
        let cli = ops::try_hold_sync(d.path())
            .unwrap()
            .expect("free at first");
        assert!(
            ops::try_hold_sync(d.path()).unwrap().is_none(),
            "a second holder"
        );
        let dir = d.path().to_path_buf();
        let desktop = std::thread::spawn(move || ops::hold_sync(&dir).map(|_| ()));
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(!desktop.is_finished(), "took it while the CLI held it");
        drop(cli);
        desktop.join().unwrap().unwrap();
        assert!(ops::try_hold_sync(d.path()).unwrap().is_some());
    }

    #[test]
    fn the_cli_sees_the_desktop_app_wanting_to_sync_only_while_it_does() {
        let d = root();
        assert!(!ops::desktop_wants_sync(d.path()).unwrap());
        let wants = ops::want_sync(d.path()).unwrap();
        assert!(ops::desktop_wants_sync(d.path()).unwrap());
        // Looking leaves it as it was.
        assert!(ops::desktop_wants_sync(d.path()).unwrap());
        drop(wants);
        assert!(!ops::desktop_wants_sync(d.path()).unwrap());
        // And looking takes nothing the desktop app then waits on.
        let _again = ops::want_sync(d.path()).unwrap();
    }

    #[test]
    fn a_write_by_another_process_is_noticed_and_reading_catches_up() {
        let d = root();
        ops::write_vault(d.path(), b"mine", Some("v")).unwrap();
        assert!(!ops::changed_elsewhere(d.path()).unwrap(), "its own write");
        // Another process replaces the file the way write_atomic does.
        let file = vlt(d.path(), "v");
        let tmp = file.with_extension("other.tmp");
        fs::write(&tmp, b"theirs").unwrap();
        fs::rename(&tmp, &file).unwrap();
        assert!(ops::changed_elsewhere(d.path()).unwrap());
        assert_eq!(ops::read_vault(d.path(), Some("v")).unwrap(), b"theirs");
        assert!(!ops::changed_elsewhere(d.path()).unwrap(), "read since");
        ops::delete_vault(d.path(), "v").unwrap();
        assert!(!ops::changed_elsewhere(d.path()).unwrap(), "its own delete");
    }

    #[test]
    fn threads_of_one_process_share_the_hold_instead_of_waiting_on_it() {
        // The desktop's main thread writing while its own core section holds the lock: it must go
        // on, or the section (which needs that thread) never ends.
        let d = root();
        let token = ops::hold_writes(d.path()).unwrap();
        let dir = d.path().to_path_buf();
        let other_thread =
            std::thread::spawn(move || ops::write_vault(&dir, b"from another thread", None));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !other_thread.is_finished() {
            assert!(
                std::time::Instant::now() < deadline,
                "a thread here waited on its own process"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        other_thread.join().unwrap().unwrap();
        ops::release_writes(token).unwrap();
    }
}
