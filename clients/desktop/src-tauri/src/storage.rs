//! Vault blobs and metadata on the native filesystem: `#[tauri::command]` wrappers that resolve the
//! app data dir and defer to the shared filesystem layer in packages/vault-store, which holds the
//! layout, the atomic writes and the `.bak` snapshots.

use std::{path::PathBuf, sync::Mutex};

use serde_json::Value;
use tauri::{AppHandle, Manager};

type CmdResult<T> = Result<T, String>;

/// The filesystem layer, shared with the CLI (packages/vault-store). Under its old name so the rest
/// of the shell keeps reading `storage::ops`.
pub(crate) use vault_store as ops;

// ---- Tauri commands: resolve the data dir, then defer to `ops` ----
// ---- sharing the data dir with the command-line app (docs/cli.md) ----

/// Written at startup: this app takes the shared write lock, so a command-line app on this machine
/// may use these vaults too. The CLI keeps to its own folder until it sees this.
pub(crate) const SHARED_WRITES_KEY: &str = "storage.sharedWrites";

/// Written beside it: this app takes the shared sync lock too, so the CLI may sync these vaults
/// while this app isn't. The CLI leaves sync to an app without it.
pub(crate) const SHARED_SYNC_KEY: &str = "storage.sharedSync";

pub(crate) fn announce_shared_writes(root: &std::path::Path) {
    for key in [SHARED_WRITES_KEY, SHARED_SYNC_KEY] {
        if let Err(e) = ops::set_meta(root, key.into(), Value::from(1)) {
            log::warn!("couldn't record that the vaults can be shared: {e}");
        }
    }
}

/// While a vault is unlocked here: wanting to sync, then the right to, which the CLI gives up
/// within moments when it sees the want. Both go on lock. See docs/cli.md, "Sharing the desktop
/// app's vaults".
static SYNC_HOLD: Mutex<Option<(ops::Held, ops::Held)>> = Mutex::new(None);

/// Waits for the right to sync this folder's vaults. Async, so the wait is off the main thread.
#[tauri::command(async)]
pub fn storage_hold_sync(app: AppHandle) -> CmdResult<()> {
    if SYNC_HOLD
        .lock()
        .map_err(|_| "sync hold poisoned")?
        .is_some()
    {
        return Ok(());
    }
    let root = data_dir(&app)?;
    let wants = ops::want_sync(&root)?;
    let held = ops::hold_sync(&root)?;
    *SYNC_HOLD.lock().map_err(|_| "sync hold poisoned")? = Some((wants, held));
    Ok(())
}

#[tauri::command]
pub fn storage_release_sync() -> CmdResult<()> {
    SYNC_HOLD.lock().map_err(|_| "sync hold poisoned")?.take();
    Ok(())
}

/// Core's withVaultWriteLock, across processes. Async so the wait for another process's write
/// happens off the main thread.
#[tauri::command(async)]
pub fn storage_hold_writes(app: AppHandle) -> CmdResult<u64> {
    ops::hold_writes(&data_dir(&app)?)
}

#[tauri::command]
pub fn storage_release_writes(token: u64) -> CmdResult<()> {
    ops::release_writes(token)
}

/// Whether the command-line app has written a vault since this app last read it.
#[tauri::command]
pub fn storage_changed_elsewhere(app: AppHandle) -> CmdResult<bool> {
    ops::changed_elsewhere(&data_dir(&app)?)
}

pub(crate) fn data_dir(app: &AppHandle) -> CmdResult<PathBuf> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("no app data dir: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("create data dir: {e}"))?;
    ops::restrict_dir(&dir)?;
    Ok(dir)
}

#[tauri::command]
pub fn storage_has_vault(app: AppHandle, vault_id: Option<String>) -> CmdResult<bool> {
    ops::has_vault(&data_dir(&app)?, vault_id.as_deref())
}

#[tauri::command]
pub fn storage_read_vault(app: AppHandle, vault_id: Option<String>) -> CmdResult<Vec<u8>> {
    ops::read_vault(&data_dir(&app)?, vault_id.as_deref())
}

#[tauri::command]
pub fn storage_write_vault(
    app: AppHandle,
    blob: Vec<u8>,
    vault_id: Option<String>,
) -> CmdResult<()> {
    ops::write_vault(&data_dir(&app)?, &blob, vault_id.as_deref())
}

#[tauri::command]
pub fn storage_read_vault_backup(
    app: AppHandle,
    vault_id: Option<String>,
) -> CmdResult<Option<Vec<u8>>> {
    ops::read_vault_backup(&data_dir(&app)?, vault_id.as_deref())
}

#[tauri::command]
pub fn storage_read_quarantine(
    app: AppHandle,
    vault_id: Option<String>,
) -> CmdResult<Option<String>> {
    ops::read_quarantine(&data_dir(&app)?, vault_id.as_deref())
}

#[tauri::command]
pub fn storage_write_quarantine(
    app: AppHandle,
    json: String,
    vault_id: Option<String>,
) -> CmdResult<()> {
    ops::write_quarantine(&data_dir(&app)?, &json, vault_id.as_deref())
}

#[tauri::command]
pub fn storage_restore_vault_backup(app: AppHandle, vault_id: Option<String>) -> CmdResult<bool> {
    ops::restore_vault_backup(&data_dir(&app)?, vault_id.as_deref())
}

#[tauri::command]
pub fn storage_delete_vault(app: AppHandle, vault_id: String) -> CmdResult<()> {
    ops::delete_vault(&data_dir(&app)?, &vault_id)
}

#[tauri::command]
pub fn storage_get_meta(app: AppHandle, key: String) -> CmdResult<Option<Value>> {
    // The lock's own settings come from the copy it runs on, so Settings shows what is enforced.
    if let Some(value) = crate::autolock::pref_value(&key) {
        return Ok(Some(value));
    }
    ops::get_meta(&data_dir(&app)?, &key)
}

#[tauri::command]
pub fn storage_set_meta(app: AppHandle, key: String, value: Value) -> CmdResult<()> {
    let dir = data_dir(&app)?;
    let opened = key == crate::pairing::ACTIVE_VAULT_KEY;
    crate::autolock::pref_written(&key, Some(&value));
    ops::set_meta(&dir, key, value)?;
    // Browsers are linked per vault: opening another cuts off those it does not know.
    if opened {
        crate::socket::vault_opened(&dir);
    }
    Ok(())
}

#[tauri::command]
pub fn storage_remove_meta(app: AppHandle, key: String) -> CmdResult<()> {
    let dir = data_dir(&app)?;
    crate::autolock::pref_written(&key, None);
    ops::remove_meta(&dir, &key)?;
    if key == crate::pairing::ACTIVE_VAULT_KEY {
        crate::socket::vault_opened(&dir);
    }
    Ok(())
}

/// Ask where to save an export, in the native save dialog. Returns a grant to write that path
/// once, or None if the user cancels: the webview never names a path to write.
#[tauri::command]
pub async fn shell_choose_save(
    window: tauri::Window,
    suggested_name: String,
) -> CmdResult<Option<String>> {
    use crate::path_grants::{grant, Use};
    use tauri_plugin_dialog::DialogExt;
    if window.label() != crate::lifetime::MAIN {
        return Err("exports are saved from the main window only".into());
    }
    // Only a name: Windows' panel takes a path in its name box as the folder to save in.
    let name = crate::files::ops::file_name_for(&suggested_name);
    // Debug builds only: the desktop e2e saves into a folder of its own, as no one can answer
    // the panel.
    #[cfg(debug_assertions)]
    if let Ok(dir) = std::env::var("BRAMBLE_E2E_SAVE_DIR") {
        return grant(Use::Write, PathBuf::from(dir).join(name)).map(Some);
    }
    let app = window.app_handle().clone();
    // The blocking panel must not run on the main thread.
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_file_name(name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| format!("save dialog: {e}"))?;
    let Some(picked) = picked else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| format!("save path: {e}"))?;
    grant(Use::Write, path).map(Some)
}

/// Write an export (a vault export or backup) where the user chose in `shell_choose_save`.
/// Writing here instead of through the fs plugin keeps this crate free of a filesystem scope to
/// widen later.
#[tauri::command]
pub fn shell_export_bytes(window: tauri::Window, target: String, bytes: Vec<u8>) -> CmdResult<()> {
    if window.label() != crate::lifetime::MAIN {
        return Err("exports are saved from the main window only".into());
    }
    let path = crate::path_grants::take(crate::path_grants::Use::Write, &target)?;
    ops::export_bytes(&path, &bytes)
}
