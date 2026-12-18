//! Where this app keeps its files: its own data dir, never the desktop app's. See docs/cli.md,
//! "Data".

use std::{env, path::PathBuf};

/// Overrides everything, so tests and second installs keep separate vaults.
pub const HOME_ENV: &str = "BRAMBLE_CLI_HOME";

pub fn data_dir() -> Result<PathBuf, String> {
    if let Some(dir) = env::var_os(HOME_ENV).filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(dir));
    }
    let home = || {
        env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or("HOME isn't set")
    };
    if cfg!(target_os = "macos") {
        return Ok(home()?.join("Library/Application Support/app.bramble.cli"));
    }
    if cfg!(windows) {
        let appdata = env::var_os("APPDATA").ok_or("APPDATA isn't set")?;
        return Ok(PathBuf::from(appdata).join("Bramble CLI"));
    }
    match env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
        Some(xdg) => Ok(PathBuf::from(xdg).join("bramble-cli")),
        None => Ok(home()?.join(".local/share/bramble-cli")),
    }
}

/// The agent's socket, beside the vaults: the data dir is owner-only, so the directory guards it.
pub fn socket_path(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("agent.sock")
}

/// Held by the running agent, so a second one can't start on the same data dir.
pub fn lock_path(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("agent.lock")
}

pub fn log_path(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("agent.log")
}
