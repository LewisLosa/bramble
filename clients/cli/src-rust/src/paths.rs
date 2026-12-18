//! Where this app keeps its files. With the desktop app installed it uses the desktop's vaults, so a
//! machine has one copy of each; otherwise a folder of its own. See docs/cli.md, "Sharing the
//! desktop app's vaults".

use std::{
    env,
    path::{Path, PathBuf},
};

/// Overrides everything, so tests and second installs keep separate vaults.
pub const HOME_ENV: &str = "BRAMBLE_CLI_HOME";
/// Where the agent keeps its socket, lock and log; `cli/` in the data dir by default. Two agents
/// on one data dir with different ones stand in for the desktop app and the CLI in tests.
pub const AGENT_DIR_ENV: &str = "BRAMBLE_CLI_AGENT_DIR";

/// The desktop app records this in its meta.json once it takes the shared write lock
/// (clients/desktop/src-tauri/src/storage.rs). An older desktop doesn't, and its folder is left alone.
pub const SHARED_WRITES_KEY: &str = "storage.sharedWrites";

fn env_dir(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn home() -> Result<PathBuf, String> {
    env_dir("HOME").ok_or_else(|| "HOME isn't set".to_string())
}

/// The folder the platform keeps an app's data in, by the app's name there.
fn app_dir(name_macos: &str, name_windows: &str, name_linux: &str) -> Result<PathBuf, String> {
    if cfg!(target_os = "macos") {
        return Ok(home()?.join("Library/Application Support").join(name_macos));
    }
    if cfg!(windows) {
        let appdata = env_dir("APPDATA").ok_or("APPDATA isn't set")?;
        return Ok(appdata.join(name_windows));
    }
    let data =
        env_dir("XDG_DATA_HOME").map_or_else(|| home().map(|h| h.join(".local/share")), Ok)?;
    Ok(data.join(name_linux))
}

/// This app's own folder.
pub fn own_dir() -> Result<PathBuf, String> {
    app_dir("app.bramble.cli", "Bramble CLI", "bramble-cli")
}

/// The desktop app's folder (Tauri's app data dir for its identifier, app.bramble.desktop).
pub fn desktop_dir() -> Result<PathBuf, String> {
    app_dir(
        "app.bramble.desktop",
        "app.bramble.desktop",
        "app.bramble.desktop",
    )
}

fn has_vaults(dir: &Path) -> bool {
    std::fs::read_dir(dir.join("vaults")).is_ok_and(|entries| {
        entries
            .filter_map(Result::ok)
            .any(|e| e.path().extension().is_some_and(|x| x == "vlt"))
    })
}

fn desktop_shares(dir: &Path) -> bool {
    matches!(
        vault_store::get_meta(dir, SHARED_WRITES_KEY),
        Ok(Some(v)) if v.as_u64().unwrap_or(0) >= 1
    )
}

/// The desktop's folder when it takes the shared lock, unless vaults were already made in this
/// app's own folder (then they stay where they are, rather than seeming to vanish).
pub fn choose(own: &Path, desktop: &Path) -> PathBuf {
    if desktop_shares(desktop) && !has_vaults(own) {
        desktop.to_path_buf()
    } else {
        own.to_path_buf()
    }
}

pub fn data_dir() -> Result<PathBuf, String> {
    if let Some(dir) = env_dir(HOME_ENV) {
        return Ok(dir);
    }
    Ok(choose(&own_dir()?, &desktop_dir()?))
}

/// Whether this data dir is the desktop app's: its usual place, or any folder it has marked as one
/// it writes in (`BRAMBLE_CLI_HOME` pointed at it, a copy, a test standing in for it).
pub fn is_desktop_dir(dir: &Path) -> bool {
    desktop_dir().is_ok_and(|d| d == dir) || desktop_shares(dir)
}

fn agent_dir(data_dir: &Path) -> PathBuf {
    env_dir(AGENT_DIR_ENV).unwrap_or_else(|| data_dir.join("cli"))
}

/// The agent's socket. The data dir is owner-only, and so is this folder in it.
pub fn socket_path(data_dir: &Path) -> PathBuf {
    agent_dir(data_dir).join("agent.sock")
}

/// Held by the running agent, so a second one can't start on the same data dir.
pub fn lock_path(data_dir: &Path) -> PathBuf {
    agent_dir(data_dir).join("agent.lock")
}

pub fn log_path(data_dir: &Path) -> PathBuf {
    agent_dir(data_dir).join("agent.log")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault_in(dir: &Path) {
        std::fs::create_dir_all(dir.join("vaults")).unwrap();
        std::fs::write(dir.join("vaults/v.vlt"), b"x").unwrap();
    }

    #[test]
    fn the_desktops_folder_is_used_only_once_it_shares_and_while_ours_is_empty() {
        let t = tempfile::tempdir().unwrap();
        let (own, desktop) = (t.path().join("cli"), t.path().join("desktop"));
        // No desktop app, or one from before the lock: our own folder.
        assert_eq!(choose(&own, &desktop), own);
        vault_in(&desktop);
        assert_eq!(
            choose(&own, &desktop),
            own,
            "an older desktop's folder is left alone"
        );
        vault_store::set_meta(&desktop, SHARED_WRITES_KEY.into(), serde_json::json!(1)).unwrap();
        assert_eq!(choose(&own, &desktop), desktop);
        // Vaults already made in our own folder stay where they are.
        vault_in(&own);
        assert_eq!(choose(&own, &desktop), own);
    }
}
